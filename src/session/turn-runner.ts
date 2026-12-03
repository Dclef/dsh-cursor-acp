/**
 * 单个 Cursor ACP `session/prompt` 回合状态机：
 * - `agent_message_chunk` → DSH `text-delta`
 * - `agent_thought_chunk` → DSH `reasoning-delta`
 * - 私有 MCP 桥挂起的 `tools/call` → 聚合后发出 DSH `tool-call` 块并以 `finish: tool-calls` 交还控制权；
 * - DSH 执行工具后经 `resumeWithToolResults()` 回填并开启下一段输出流，始终运行在同一个 `session/prompt` 内；
 * - 无活动超时（`promptTimeoutMs`）在每次收到 chunk / 权限 / 工具回填时续期，在等待 DSH 执行工具期间暂停计时。
 */
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, LlmFailure, StreamChunk, TokenUsage } from '@deepseek-ai/dsh-llm'
import type {
  ContentBlock as AcpContentBlock,
  PromptResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionConfigOption,
  SessionNotification,
  SessionUpdate,
} from '@agentclientprotocol/sdk'
import type { AgentLink, RequestTimerControl } from '../protocol/agent-link.js'
import type { BridgeParkedCall, BridgeToolResult, McpToolBridge } from '../bridge/mcp-bridge.js'
import { describePermissionDenied, parseCursorPermissionHandoff } from './permission.js'

export const CURSOR_TURN_ERROR = {
  ABORTED: 'CURSOR_ABORTED',
  REFUSED: 'CURSOR_AGENT_REFUSED',
  EMPTY_RESPONSE: 'CURSOR_EMPTY_RESPONSE',
  UNEXPECTED: 'CURSOR_UNEXPECTED',
  UNSUPPORTED_CONTENT: 'CURSOR_UNSUPPORTED_CONTENT',
  NATIVE_TOOL_REFUSED: 'CURSOR_NATIVE_TOOL_REFUSED',
} as const

type FinishChunk = Extract<StreamChunk, { type: 'finish' }>

interface OpenBlock {
  index: number
  blockType: 'text' | 'reasoning'
  parts: string[]
}

export interface PromptTurnOptions {
  link: AgentLink
  bridge: McpToolBridge
  bridgeOwner: string
  bridgeServerName: string
  promptTimeoutMs: number
  parkSettleMs: number
  onConfigOptions?(options: readonly SessionConfigOption[]): void
  onTerminate(reason: string, info?: { clean?: boolean; aborted?: boolean }): void
  onPromptSettled?(turn: PromptTurn, response?: PromptResponse): void
  onBlockEmitted?(block: ContentBlock): void
  onNativeRefusal?(detail: string): void
}

export class PromptTurn {
  readonly sessionId: string
  readonly bridgeOwner: string
  readonly #link: AgentLink
  readonly #bridge: McpToolBridge
  readonly #bridgeServerName: string
  readonly #promptTimeoutMs: number
  readonly #parkSettleMs: number
  readonly #options: PromptTurnOptions

  readonly #queue: StreamChunk[] = []
  #waiters: Array<() => void> = []
  readonly #parked: BridgeParkedCall[] = []
  #settledWaiters: Array<() => void> = []

  #nextIndex = 0
  #open: OpenBlock | undefined
  #producerDone = false
  #roundEnded = false
  #promptSettled = false
  #promptStarted = false
  #terminated = false
  #aborted = false
  #truncated = false
  #hasOutput = false
  #failure: LlmFailure | undefined
  #parkTimer: ReturnType<typeof setTimeout> | undefined
  #promptTimer: RequestTimerControl | undefined
  #abortCleanup: (() => void) | undefined
  #emittedBlocks: ContentBlock[] = []

  constructor(sessionId: string, options: PromptTurnOptions) {
    this.sessionId = sessionId
    this.bridgeOwner = options.bridgeOwner
    this.#link = options.link
    this.#bridge = options.bridge
    this.#bridgeServerName = options.bridgeServerName
    this.#promptTimeoutMs = options.promptTimeoutMs
    this.#parkSettleMs = options.parkSettleMs
    this.#options = options
  }

  get promptSettled(): boolean { return this.#promptSettled }
  get promptStarted(): boolean { return this.#promptStarted }
  get terminated(): boolean { return this.#terminated }
  get parkedCalls(): readonly BridgeParkedCall[] { return this.#parked }
  get emittedBlocks(): readonly ContentBlock[] { return this.#emittedBlocks }
  get awaitingToolResults(): boolean {
    return !this.#terminated && this.#roundEnded && this.#parked.some((c) => this.#bridge.hasPending(c.callId))
  }

  /** 启动 `session/prompt`，流式输出通过 `nextChunk()` 异步消费。 */
  start(prompt: AcpContentBlock[], signal?: AbortSignal): void {
    if (this.#promptStarted) return
    this.#promptStarted = true
    this.#attachAbort(signal)

    void this.#link.prompt(
      { sessionId: this.sessionId, prompt },
      {
        timeoutMs: this.#promptTimeoutMs,
        onTimerControl: (ctrl) => { this.#promptTimer = ctrl },
      },
    ).then(
      (response) => this.#handlePromptSettled(response),
      (error) => this.#handlePromptError(error),
    )
  }

  /** 收到来自 `McpToolBridge` 的挂起工具调用：开启聚合窗口后结束当前段，把控制权交还 DSH。 */
  handleParkedCall(call: BridgeParkedCall): void {
    if (this.#terminated || this.#promptSettled) return
    this.#promptTimer?.touch()
    this.#parked.push(call)
    this.#emitToolCallBlock(call)

    if (this.#parkTimer) clearTimeout(this.#parkTimer)
    const settleMs = Math.max(0, this.#parkSettleMs)
    if (settleMs === 0) {
      this.#flushParkedRound()
      return
    }
    this.#parkTimer = setTimeout(() => {
      this.#parkTimer = undefined
      this.#flushParkedRound()
    }, settleMs)
    this.#parkTimer.unref?.()
  }

  /** DSH 执行完工具后调用：重置当前段队列、回填全部挂起工具结果并恢复无活动计时器。 */
  resumeWithToolResults(results: readonly BridgeToolResult[], signal?: AbortSignal): void {
    if (this.#terminated || this.#promptSettled) return
    this.#detachAbort()
    this.#attachAbort(signal)
    this.#producerDone = false
    this.#roundEnded = false
    this.#nextIndex = 0
    this.#open = undefined
    this.#emittedBlocks = []
    this.#parked.length = 0
    this.#promptTimer?.resume()
    this.#promptTimer?.touch()

    for (const result of results) {
      this.#bridge.settleCall(result)
    }
  }

  handleSessionUpdate(notification: SessionNotification): void {
    if (notification.sessionId !== this.sessionId || this.#terminated || this.#promptSettled) return
    this.#promptTimer?.touch()
    this.#applyUpdate(notification.update)
  }

  handlePermissionRequest(request: RequestPermissionRequest): RequestPermissionResponse {
    this.#promptTimer?.touch()
    const tools = this.#bridge.getScopeTools(this.bridgeOwner)
    const handoff = parseCursorPermissionHandoff(request, {
      sessionId: this.sessionId,
      serverName: this.#bridgeServerName,
      tools,
    })

    const options = request.options ?? []
    if (handoff) {
      const allow = options.find((o) => o.kind === 'allow_once')
        ?? options.find((o) => o.kind === 'allow_always')
        ?? options[0]
      if (allow) return { outcome: { outcome: 'selected', optionId: allow.optionId } }
      return { outcome: { outcome: 'cancelled' } }
    }

    // 拒绝一切非本会话私有 MCP 桥的权限请求（防止 Cursor 原生工具越权执行）
    this.#options.onNativeRefusal?.(describePermissionDenied(request))
    const reject = options.find((o) => o.kind === 'reject_once')
      ?? options.find((o) => o.kind === 'reject_always')
    if (reject) return { outcome: { outcome: 'selected', optionId: reject.optionId } }
    return { outcome: { outcome: 'cancelled' } }
  }

  abort(reason: string): void {
    if (this.#terminated) return
    this.#aborted = true
    this.#fail({ code: CURSOR_TURN_ERROR.ABORTED, message: reason }, { clean: true })
    void this.#link.cancel({ sessionId: this.sessionId }).catch(() => undefined)
  }

  waitSettled(): Promise<void> {
    if (this.#promptSettled) return Promise.resolve()
    return new Promise<void>((resolve) => {
      this.#settledWaiters.push(resolve)
    })
  }

  async nextChunk(): Promise<StreamChunk | undefined> {
    while (this.#queue.length === 0) {
      if (this.#producerDone) return undefined
      await new Promise<void>((resolve) => { this.#waiters.push(resolve) })
    }
    return this.#queue.shift()
  }

  #flushParkedRound(): void {
    if (this.#terminated || this.#promptSettled || this.#roundEnded) return
    this.#closeOpenBlock()
    this.#roundEnded = true
    this.#promptTimer?.pause()
    this.#push({ type: 'finish', reason: { kind: 'tool-calls' } })
    this.#producerDone = true
    this.#wake()
  }

  #handlePromptSettled(response: PromptResponse): void {
    this.#promptSettled = true
    this.#clearParkTimer()
    this.#detachAbort()

    if (!this.#terminated) {
      const stopReason = response?.stopReason
      if (stopReason === 'cancelled') {
        this.#aborted = true
        this.#failure ??= { code: CURSOR_TURN_ERROR.ABORTED, message: 'Cursor ACP 回合已取消' }
      } else if (stopReason === 'max_tokens') {
        this.#truncated = true
      } else if (stopReason === 'refusal') {
        this.#failure ??= { code: CURSOR_TURN_ERROR.REFUSED, message: 'Cursor ACP 拒绝了本次请求' }
      }

      const usage = extractTokenUsage(response)
      if (usage) this.#push({ type: 'usage', usage })

      this.#closeOpenBlock()
      if (!this.#failure && !this.#hasOutput && !this.#truncated) {
        this.#failure = { code: CURSOR_TURN_ERROR.EMPTY_RESPONSE, message: 'Cursor ACP 返回了空响应' }
      }

      if (!this.#roundEnded) {
        this.#push({ type: 'finish', reason: this.#resolveFinish() })
        this.#roundEnded = true
      }
      this.#producerDone = true
      this.#terminated = true
      this.#wake()
    }

    this.#options.onPromptSettled?.(this, response)
    this.#wakeSettled()
  }

  #handlePromptError(error: unknown): void {
    this.#promptSettled = true
    this.#clearParkTimer()
    this.#detachAbort()

    if (!this.#terminated) {
      const code = readErrorCode(error)
      const message = error instanceof Error ? error.message : String(error)
      this.#fail({ code, message })
    }

    this.#options.onPromptSettled?.(this)
    this.#wakeSettled()
  }

  #fail(failure: LlmFailure, opts?: { clean?: boolean }): void {
    if (this.#terminated) return
    this.#terminated = true
    this.#clearParkTimer()
    this.#detachAbort()
    this.#failure = failure
    this.#bridge.cancelPendingForOwner(this.bridgeOwner, failure.message)
    this.#closeOpenBlock()
    if (!this.#roundEnded) {
      this.#push({ type: 'finish', reason: this.#resolveFinish() })
      this.#roundEnded = true
    }
    this.#producerDone = true
    this.#wake()
    this.#options.onTerminate(failure.message, {
      ...(opts?.clean ? { clean: true } : {}),
      ...(this.#aborted ? { aborted: true } : {}),
    })
  }

  #resolveFinish(): FinishChunk['reason'] {
    if (this.#failure) {
      return this.#aborted
        ? { kind: 'aborted', failure: this.#failure }
        : { kind: 'error', failure: this.#failure }
    }
    if (this.#parked.some((c) => this.#bridge.hasPending(c.callId))) return { kind: 'tool-calls' }
    if (this.#truncated) return { kind: 'max-tokens' }
    return { kind: 'stop' }
  }

  #applyUpdate(update: SessionUpdate): void {
    switch (update.sessionUpdate) {
      case 'agent_message_chunk':
        this.#appendText('text', update.content)
        return
      case 'agent_thought_chunk':
        this.#appendText('reasoning', update.content)
        return
      case 'config_option_update':
        this.#options.onConfigOptions?.(update.configOptions)
        return
      default:
        return
    }
  }

  #appendText(blockType: 'text' | 'reasoning', content: unknown): void {
    if (content && typeof content === 'object' && 'type' in content && (content as { type: unknown }).type !== 'text') {
      this.#fail({ code: CURSOR_TURN_ERROR.UNSUPPORTED_CONTENT, message: 'Cursor ACP 返回了当前输出通道不支持的非文本块' })
      return
    }
    const text = renderContentText(content)
    if (text === undefined || text.length === 0) return
    if (blockType === 'text' && text.trim().length > 0) this.#hasOutput = true
    if (blockType === 'reasoning' && text.trim().length > 0) this.#hasOutput = true

    if (this.#open && this.#open.blockType !== blockType) {
      this.#closeOpenBlock()
    }
    if (!this.#open) {
      this.#open = { index: this.#nextIndex++, blockType, parts: [] }
      this.#push({ type: 'block-start', index: this.#open.index, blockType })
    }
    this.#open.parts.push(text)
    this.#push(
      blockType === 'text'
        ? { type: 'text-delta', index: this.#open.index, text }
        : { type: 'reasoning-delta', index: this.#open.index, text },
    )
  }

  #closeOpenBlock(): void {
    if (!this.#open) return
    const open = this.#open
    this.#open = undefined
    const block: ContentBlock = open.blockType === 'text'
      ? { type: 'text', text: open.parts.join('') }
      : { type: 'reasoning', text: open.parts.join('') }
    this.#emittedBlocks.push(block)
    this.#options.onBlockEmitted?.(block)
    this.#push({ type: 'block-end', index: open.index, block })
  }

  #emitToolCallBlock(call: BridgeParkedCall): void {
    this.#hasOutput = true
    this.#closeOpenBlock()
    const index = this.#nextIndex++
    const block: ContentBlock = {
      type: 'tool-call',
      id: ToolCallId(call.callId),
      name: call.name,
      arguments: call.arguments,
    }
    this.#emittedBlocks.push(block)
    this.#options.onBlockEmitted?.(block)
    this.#push({ type: 'block-start', index, blockType: 'tool-call' })
    this.#push({ type: 'block-end', index, block })
  }

  #clearParkTimer(): void {
    if (this.#parkTimer) {
      clearTimeout(this.#parkTimer)
      this.#parkTimer = undefined
    }
  }

  #push(chunk: StreamChunk): void {
    if (this.#producerDone) return
    this.#queue.push(chunk)
    this.#wake()
  }

  #wake(): void {
    const waiters = this.#waiters
    this.#waiters = []
    for (const resolve of waiters) resolve()
  }

  #wakeSettled(): void {
    const waiters = this.#settledWaiters
    this.#settledWaiters = []
    for (const resolve of waiters) resolve()
  }

  #attachAbort(signal?: AbortSignal): void {
    if (!signal) return
    if (signal.aborted) {
      this.abort(String(signal.reason ?? '请求已取消'))
      return
    }
    const onAbort = () => this.abort(String(signal.reason ?? '请求已取消'))
    signal.addEventListener('abort', onAbort, { once: true })
    this.#abortCleanup = () => signal.removeEventListener('abort', onAbort)
  }

  #detachAbort(): void {
    this.#abortCleanup?.()
    this.#abortCleanup = undefined
  }
}

function readErrorCode(error: unknown): string {
  if (error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string') {
    return (error as { code: string }).code
  }
  return CURSOR_TURN_ERROR.UNEXPECTED
}

function renderContentText(content: unknown): string | undefined {
  if (typeof content === 'string') return content
  if (content && typeof content === 'object' && 'type' in content) {
    const block = content as { type: string; text?: unknown }
    if (block.type === 'text' && typeof block.text === 'string') return block.text
  }
  return undefined
}

function extractTokenUsage(response: PromptResponse | undefined): TokenUsage | undefined {
  const raw = (response as { usage?: { inputTokens?: unknown; outputTokens?: unknown; cachedReadTokens?: unknown; cachedWriteTokens?: unknown; thoughtTokens?: unknown; totalTokens?: unknown } } | undefined)?.usage
  if (!raw || typeof raw !== 'object') return undefined
  const input = typeof raw.inputTokens === 'number' && Number.isFinite(raw.inputTokens) ? raw.inputTokens : undefined
  const output = typeof raw.outputTokens === 'number' && Number.isFinite(raw.outputTokens) ? raw.outputTokens : undefined
  if (input === undefined && output === undefined) return undefined
  return {
    inputTokens: input ?? 0,
    outputTokens: output ?? 0,
    ...(typeof raw.totalTokens === 'number' && Number.isFinite(raw.totalTokens) ? { totalTokens: raw.totalTokens } : {}),
    ...(typeof raw.cachedReadTokens === 'number' && Number.isFinite(raw.cachedReadTokens) ? { cacheReadTokens: raw.cachedReadTokens } : {}),
    ...(typeof raw.cachedWriteTokens === 'number' && Number.isFinite(raw.cachedWriteTokens) ? { cacheWriteTokens: raw.cachedWriteTokens } : {}),
    ...(typeof raw.thoughtTokens === 'number' && Number.isFinite(raw.thoughtTokens) ? { reasoningTokens: raw.thoughtTokens } : {}),
  }
}
