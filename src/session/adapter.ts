/**
 * Cursor ACP 原生 DSH `LlmAdapter`。
 *
 * 核心特征：
 * - 按 `(accountId, revision, modelId)` 从 `AcpRuntimePool` 获取隔离的常驻 ACP 进程，
 *   支持同模型多对话复用与跨模型真并发，且与 `dsh-cursor-dev` / `~/.cursor/acp-config.json` 零冲突；
 * - 单一全局多作用域 `McpToolBridge`：每条对话独立 Bearer token 与工具目录，工具审批/执行完全留在 DSH；
 * - 默认启用 `ask` 会话模式 + 空隔离工作目录，关闭 Cursor 原生编辑/终端工具同时保留完整私有 MCP 桥能力；
 * - 支持多步工具循环续跑、取消宽限等待、以及跨进程 `session/load` 会话恢复（失败自动回落冷重放）。
 */
import { randomUUID } from 'node:crypto'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type {
  GenerateOptions,
  LlmModelInfo,
  LlmProviderInfo,
  LlmResolvedModelInfo,
  PreparedAdapterCall,
  RequestMessage,
  StreamChunk,
} from '@deepseek-ai/dsh-llm'
import type {
  McpServer as AcpMcpServer,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionConfigOption,
  SessionNotification,
} from '@agentclientprotocol/sdk'
import type { AgentLink, AgentLinkHandlers } from '../protocol/agent-link.js'
import { McpToolBridge } from '../bridge/mcp-bridge.js'
import type { BridgeToolResult } from '../bridge/mcp-bridge.js'
import type { ManagedRuntimeHandle } from '../runtime/acp-runtime.js'
import { cursorError, throwIfAborted, withAbort } from '../runtime/abort.js'
import { PROVIDER_ID } from '../shared/rpc-contract.js'
import { familyOfModelId, type CatalogStore } from './catalog-store.js'
import { SessionCoordinator } from './session-coordinator.js'
import type { LiveSession, TurnDeliveryOutcome } from './session-coordinator.js'
import {
  ContinuationState,
  ROUTE_FINGERPRINT_VERSION,
  incrementalMessages,
  reusableSessionKey,
  rotateContinuation,
  routeFingerprint,
  routeSystemFingerprint,
} from './session-reuse.js'
import type { SessionStore } from './session-store.js'
import {
  buildDeltaPrompt,
  buildFullPrompt,
  buildToolResultPayload,
} from './transcript.js'
import type { ImageReader } from './transcript.js'
import { CURSOR_TURN_ERROR, PromptTurn } from './turn-runner.js'

export const CURSOR_PROVIDER_ID = PROVIDER_ID

export interface AdapterLog {
  info(message: string): void
  warn(message: string, error?: unknown): void
}

export interface CursorAdapterOptions {
  catalog: CatalogStore
  acquireRuntime: (modelKey: string, handlers: AgentLinkHandlers, signal?: AbortSignal) => Promise<ManagedRuntimeHandle>
  recycleLink: (link: AgentLink) => Promise<void>
  resolveAccountId: () => string
  onLinkIdle?: (link: AgentLink) => void
  sessionStore?: SessionStore
  readSettings: () => {
    agentMode?: string
    resumeSessions?: boolean
    cancelGraceMs?: number
    promptTimeoutMs?: number
    bridgeParkSettleMs?: number
  }
  readImage?: ImageReader
  canReadImages?: () => boolean
  log?: AdapterLog
}

interface ActiveConversation {
  turn: PromptTurn
  link: AgentLink
  live: LiveSession
  continuation: ContinuationState
  unsubBridge: () => void
}

interface PendingCancel {
  readonly turn: PromptTurn
  readonly link: AgentLink
  readonly sessionId: string
  readonly promise: Promise<void>
  readonly timer: ReturnType<typeof setTimeout> | undefined
}

export class CursorAcpAdapter extends LlmAdapter {
  readonly #bridge: McpToolBridge
  readonly #catalog: CatalogStore
  readonly #coordinator: SessionCoordinator
  readonly #options: CursorAdapterOptions
  readonly #handlers: AgentLinkHandlers
  readonly #turnsBySession = new Map<string, ActiveConversation>()
  readonly #turnsByKey = new Map<string, ActiveConversation>()
  readonly #locks = new Map<string, Promise<void>>()
  readonly #pendingCancels = new Map<string, PendingCancel>()
  readonly #streamsByLink = new Map<AgentLink, number>()
  #disposed = false

  constructor(options: CursorAdapterOptions) {
    super()
    this.#options = options
    this.#catalog = options.catalog
    this.#bridge = new McpToolBridge({
      onToolsListed: (diag) => {
        if (diag.compacted || diag.routedTools > 0) {
          this.#options.log?.info(
            `cursor-acp: MCP tools/list total=${diag.totalTools} exposed=${diag.exposedTools}`
            + ` routed=${diag.routedTools} bytes=${diag.rawBytes}→${diag.exposedBytes}B`,
          )
        }
      },
    })
    this.#coordinator = new SessionCoordinator(options.sessionStore)
    this.#handlers = {
      onSessionUpdate: (notification) => this.#dispatchUpdate(notification),
      onRequestPermission: (request) => this.#dispatchPermission(request),
      onUnexpectedAgentRequest: (method) => {
        this.#options.log?.warn(`cursor-acp: 拒绝 Cursor 原生客户端请求 ${method}`)
      },
    }
  }

  isLinkBusy(link: AgentLink): boolean {
    if ((this.#streamsByLink.get(link) ?? 0) > 0) return true
    for (const active of this.#turnsBySession.values()) {
      if (active.link === link) return true
    }
    for (const pending of this.#pendingCancels.values()) {
      if (pending.link === link) return true
    }
    return false
  }

  evictLink(link: AgentLink): void {
    this.#coordinator.evictForLink(link)
  }

  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: 'Cursor (ACP)' }
  }

  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    return this.#catalog.listVisibleModels(provider)
  }

  override async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return this.#catalog.resolveModel(provider, model)
  }

  override async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall> {
    const resolved = await this.resolveModel(provider, model)
    return {
      model: resolved,
      stream: (options: GenerateOptions) => this.stream(options),
    }
  }

  /** 显式探测 Cursor ACP 模型目录（只建一次轻量 session，不发送任何 prompt，零额度消耗）。 */
  async discoverModels(signal?: AbortSignal): Promise<readonly LlmModelInfo[]> {
    if (this.#disposed) throw cursorError('CURSOR_LINK_CLOSED', 'Cursor ACP adapter 已卸载')
    const runtime = await this.#options.acquireRuntime('__catalog__', this.#handlers, signal)
    this.#observeInit(runtime.link)
    this.#retainLinkStream(runtime.link)
    throwIfAborted(signal)
    try {
      const session = await runtime.link.newSession({
        cwd: runtime.workspaceCwd,
        mcpServers: [],
      }, { signal })
      this.#catalog.observeSessionResponse(session)
      try {
        const listed = await runtime.link.call<unknown>('cursor/list_available_models', {}, { signal })
        this.#catalog.observeEffortListing(listed)
      } catch (error) {
        this.#options.log?.warn('cursor-acp: cursor/list_available_models 失败，档位滑杆保持名册里的单一档', error)
      }
      return await this.#catalog.listVisibleModels(CURSOR_PROVIDER_ID)
    } finally {
      this.#releaseLinkStream(runtime.link)
    }
  }

  /** 宿主卸载会话时释放内存态与 MCP 作用域（保留磁盘映射便于后续 `session/load`）。 */
  releaseConversation(dshSessionId: string, options?: { deletePersisted?: boolean }): void {
    const key = `${dshSessionId}::chat`
    const active = this.#turnsByKey.get(key)
    if (active) {
      active.turn.abort('宿主会话已释放')
      this.#cleanupActive(key, active)
    }
    this.#coordinator.drop(key, options?.deletePersisted === true)
    this.#bridge.releaseScope(key)
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    if (options.temperature !== undefined || options.stop !== undefined) {
      this.#options.log?.warn('cursor-acp: ACP v1 不支持 temperature/stop，已忽略')
    }
    if (options.signal?.aborted) {
      yield {
        type: 'finish',
        reason: { kind: 'aborted', failure: { code: CURSOR_TURN_ERROR.ABORTED, message: 'Cursor ACP 请求在发起前已取消' } },
      }
      return
    }

    const lockKey = reusableSessionKey(options) ?? `ephemeral:${randomUUID()}`
    const releaseLock = await this.#acquireConversationLock(lockKey, options.signal)

    let handedOff = false
    try {
      for await (const chunk of this.#streamSerialized(lockKey, options)) {
        if (chunk.type === 'finish') handedOff = true
        yield chunk
      }
    } finally {
      if (!handedOff) {
        const active = this.#turnsByKey.get(lockKey)
        if (active && !active.turn.terminated && !active.turn.promptSettled) {
          active.turn.abort('消费者提前关闭流，取消未完成回合')
        }
      }
      releaseLock()
    }
  }

  async dispose(): Promise<void> {
    this.#disposed = true
    for (const [key, active] of [...this.#turnsByKey]) {
      active.turn.abort('Cursor ACP 插件正在卸载')
      this.#cleanupActive(key, active)
    }
    for (const pending of this.#pendingCancels.values()) {
      if (pending.timer) clearTimeout(pending.timer)
    }
    this.#pendingCancels.clear()
    await this.#bridge.close()
  }

  async *#streamSerialized(lockKey: string, requested: GenerateOptions): AsyncGenerator<StreamChunk> {
    const settings = this.#options.readSettings()
    const isEphemeral = reusableSessionKey(requested) === undefined

    // DSH 传进来的 `model` 是 family 基名，`reasoningEffort` 是档位。
    // 参数化名册用 family 名 + thought_level 配置项切档（进程按 family::档隔离）。
    // 没有参数化档位时仍回落到名册里真实存在的 variant id，绝不拼造 id。
    const family = familyOfModelId(requested.model)
    const effortText = requested.reasoningEffort !== undefined ? String(requested.reasoningEffort) : undefined
    const effortChoice = await this.#catalog.resolveEffort(family, effortText)
    const parameterized = await this.#catalog.hasEffortSpec(family)
    const sessionModel = parameterized
      ? family
      : await this.#catalog.resolveVariant(requested.model, effortText)
    const runtimeModelKey = parameterized
      ? (effortChoice ? `${family}::${effortChoice.value}` : family)
      : sessionModel
    const options: GenerateOptions = { ...requested, model: sessionModel }

    // 1. 优先检查是否为当前在途回合的 MCP 工具结果续轮
    const active = this.#turnsByKey.get(lockKey)
    if (active) {
      const toolTail = trailingToolResults(options.messages, active.continuation)
      if (
        active.turn.awaitingToolResults
        && toolTail.length > 0
        && matchesParkedCalls(active.turn, toolTail, this.#bridge)
        && active.continuation.accepts(options, toolTail.length)
      ) {
        // 工具目录有更新时顺便同步给 MCP 桥
        if (options.tools) {
          await this.#bridge.prepareScope(lockKey, options.tools)
        }
        rotateContinuation(active, options)
        const payloads: BridgeToolResult[] = []
        for (const msg of toolTail) {
          const toolMsg = msg as Extract<RequestMessage, { role: 'tool' }>
          const built = await buildToolResultPayload(toolMsg, this.#imageOptions(options.signal))
          payloads.push({ callId: toolMsg.toolCallId, ...built })
        }
        this.#retainLinkStream(active.link)
        try {
          active.turn.resumeWithToolResults(payloads, options.signal)
          let finishKind: Extract<StreamChunk, { type: 'finish' }>['reason']['kind'] | undefined
          for await (const chunk of drainTurn(active.turn)) {
            if (chunk.type === 'finish') finishKind = chunk.reason.kind
            yield chunk
          }
          this.#finalizeSegment(lockKey, active, options, finishKind, isEphemeral)
        } finally {
          this.#releaseLinkStream(active.link)
        }
        return
      }

      // 不是有效续轮：中止旧在途回合并清理
      await this.#cancelAndAwait(lockKey, active, settings.cancelGraceMs ?? 15_000, options.signal)
    }

    // 2. 等待上一次取消宽限期结束
    const existingLive = this.#coordinator.getLive(lockKey)
    if (existingLive) {
      const pendingCancel = this.#pendingCancels.get(existingLive.sessionId)
      if (pendingCancel) {
        await withAbort(pendingCancel.promise, options.signal, '等待上一轮取消确认时已取消')
      }
    }

    // 3. 准备 MCP 桥作用域与目标模型对应的隔离 ACP 进程
    const tools = options.tools ?? []
    const mcpServers: AcpMcpServer[] = []
    let bridgeServerName = this.#bridge.getScopeServerName(lockKey)
    if (tools.length > 0) {
      const prepared = await this.#bridge.prepareScope(lockKey, tools)
      bridgeServerName = prepared.serverName
      mcpServers.push(prepared.server)
    }

    const accountId = this.#options.resolveAccountId()
    // `options.model` 已是名册里的 variant id；每个 variant 有自己的
    // CURSOR_CONFIG_DIR 与 set_config_option 目标，避免相互抢占。
    const runtime = await this.#options.acquireRuntime(runtimeModelKey, this.#handlers, options.signal)
    this.#observeInit(runtime.link)
    this.#retainLinkStream(runtime.link)

    try {
      const decision = isEphemeral
        ? ({ kind: 'reset-fresh', reason: '一次性请求' } as const)
        : await this.#coordinator.decide(lockKey, options, accountId, settings.resumeSessions !== false)

      let live: LiveSession
      let promptBlocks

      if (decision.kind === 'reuse' && decision.live.link === runtime.link) {
        live = decision.live
        const delta = incrementalMessages(options.messages, live.sentCount, { skipToolResults: true })
        promptBlocks = await buildDeltaPrompt({ messages: delta, imageOptions: this.#imageOptions(options.signal) })
      } else if (decision.kind === 'load') {
        const loaded = await this.#tryLoadSession(runtime, decision.entry.sessionId, mcpServers, sessionModel, effortChoice, settings.agentMode, options.signal)
        if (loaded) {
          live = {
            key: lockKey,
            sessionId: decision.entry.sessionId,
            link: runtime.link,
            modelId: sessionModel,
            accountId,
            sentCount: decision.entry.sentCount,
            sentHash: decision.entry.sentHash,
            outputHash: decision.entry.outputHash,
            route: decision.entry.route,
            routeSystem: decision.entry.routeSystem,
            routeVersion: decision.entry.routeVersion,
            usesTools: tools.length > 0,
            cancelled: decision.entry.cancelled,
            consecutiveErrors: 0,
          }
          const delta = incrementalMessages(options.messages, live.sentCount, { skipToolResults: true })
          promptBlocks = await buildDeltaPrompt({ messages: delta, imageOptions: this.#imageOptions(options.signal) })
        } else {
          live = await this.#openFreshSession(lockKey, runtime, mcpServers, options, accountId, effortChoice, settings.agentMode)
          promptBlocks = await buildFullPrompt({
            messages: options.messages,
            system: options.system,
            tools,
            serverName: bridgeServerName,
            imageOptions: this.#imageOptions(options.signal),
          })
        }
      } else {
        live = await this.#openFreshSession(lockKey, runtime, mcpServers, options, accountId, effortChoice, settings.agentMode)
        promptBlocks = await buildFullPrompt({
          messages: options.messages,
          system: options.system,
          tools,
          serverName: bridgeServerName,
          imageOptions: this.#imageOptions(options.signal),
        })
      }

      if (!isEphemeral) {
        this.#coordinator.markInFlight(lockKey, live)
      }

      const continuation = new ContinuationState(options)
      const timeoutMs = purposeTimeoutMs(options.purpose, settings.promptTimeoutMs ?? 1_800_000)

      const turn = new PromptTurn(live.sessionId, {
        link: runtime.link,
        bridge: this.#bridge,
        bridgeOwner: lockKey,
        bridgeServerName,
        promptTimeoutMs: timeoutMs,
        parkSettleMs: settings.bridgeParkSettleMs ?? 50,
        onConfigOptions: (configOptions) => {
          this.#catalog.observeSessionResponse({ configOptions })
        },
        onBlockEmitted: (block) => {
          activeConv.continuation.emitted(block)
        },
        onNativeRefusal: (detail) => {
          this.#options.log?.warn(`cursor-acp: 拦截并拒绝非桥权限请求 (${detail})`)
        },
        onTerminate: (_reason, info) => {
          if (info?.aborted) {
            this.#trackPendingCancel(live.sessionId, turn, runtime.link, settings.cancelGraceMs ?? 15_000)
          }
        },
        onPromptSettled: () => {
          const current = this.#turnsBySession.get(live.sessionId)
          if (current?.turn === turn) {
            this.#cleanupActive(lockKey, current)
          }
        },
      })

      const unsubBridge = this.#bridge.subscribe(lockKey, (call) => turn.handleParkedCall(call))
      const activeConv: ActiveConversation = {
        turn,
        link: runtime.link,
        live,
        continuation,
        unsubBridge,
      }
      this.#turnsBySession.set(live.sessionId, activeConv)
      this.#turnsByKey.set(lockKey, activeConv)

      turn.start(promptBlocks, options.signal)

      let finishKind: Extract<StreamChunk, { type: 'finish' }>['reason']['kind'] | undefined
      for await (const chunk of drainTurn(turn)) {
        if (chunk.type === 'finish') finishKind = chunk.reason.kind
        yield chunk
      }

      this.#finalizeSegment(lockKey, activeConv, options, finishKind, isEphemeral)
    } finally {
      this.#releaseLinkStream(runtime.link)
    }
  }

  #finalizeSegment(
    lockKey: string,
    active: ActiveConversation,
    options: GenerateOptions,
    finishKind: Extract<StreamChunk, { type: 'finish' }>['reason']['kind'] | undefined,
    isEphemeral: boolean,
  ): void {
    // 挂起工具调用等待 DSH 执行：保留 activeConv 供下一轮续接
    if (finishKind === 'tool-calls' && active.turn.awaitingToolResults) {
      return
    }

    this.#cleanupActive(lockKey, active)
    if (isEphemeral) {
      this.#bridge.releaseScope(lockKey)
      return
    }

    const outcome = classifyTurnOutcome(finishKind ?? 'error', active.turn.promptSettled, active.live.consecutiveErrors)
    this.#coordinator.commitTurn(lockKey, active.live, options, active.turn.emittedBlocks, outcome)
  }

  async #openFreshSession(
    lockKey: string,
    runtime: ManagedRuntimeHandle,
    mcpServers: AcpMcpServer[],
    options: GenerateOptions,
    accountId: string,
    effortChoice: { configId: string; value: string } | undefined,
    agentMode: string | undefined,
  ): Promise<LiveSession> {
    const resp = await runtime.link.newSession({
      cwd: runtime.workspaceCwd,
      mcpServers,
    }, { signal: options.signal })

    this.#catalog.observeSessionResponse(resp)
    await this.#applyModelAndMode(runtime.link, resp.sessionId, resp.configOptions, resp.modes, options.model, effortChoice, agentMode, options.signal)

    return {
      key: lockKey,
      sessionId: resp.sessionId,
      link: runtime.link,
      modelId: options.model,
      accountId,
      sentCount: 0,
      sentHash: '',
      route: routeFingerprint(options),
      routeSystem: routeSystemFingerprint(options),
      routeVersion: ROUTE_FINGERPRINT_VERSION,
      usesTools: mcpServers.length > 0,
      consecutiveErrors: 0,
    }
  }

  async #tryLoadSession(
    runtime: ManagedRuntimeHandle,
    sessionId: string,
    mcpServers: AcpMcpServer[],
    model: string,
    effortChoice: { configId: string; value: string } | undefined,
    agentMode: string | undefined,
    signal?: AbortSignal,
  ): Promise<boolean> {
    try {
      const loaded = await runtime.link.loadSession({
        sessionId,
        cwd: runtime.workspaceCwd,
        mcpServers,
      }, { signal })
      this.#catalog.observeSessionResponse(loaded)
      await this.#applyModelAndMode(runtime.link, sessionId, loaded.configOptions, loaded.modes, model, effortChoice, agentMode, signal)
      this.#options.log?.info(`cursor-acp: 通过 session/load 成功恢复会话 ${sessionId}`)
      return true
    } catch (error) {
      this.#options.log?.warn(`cursor-acp: session/load 恢复失败（${sessionId}），将自动降级为冷重放`, error)
      return false
    }
  }

  async #applyModelAndMode(
    link: AgentLink,
    sessionId: string,
    configOptions: readonly SessionConfigOption[] | null | undefined,
    modes: { currentModeId?: string; availableModes?: readonly { id: string }[] } | null | undefined,
    model: string,
    effortChoice: { configId: string; value: string } | undefined,
    agentMode: string | undefined,
    signal?: AbortSignal,
  ): Promise<void> {
    // 1. 确保当前隔离 ACP 进程切到目标模型。
    // 参数化名册的 model 取值是 family 基名（grok-4.7），不是 bracket variant。
    const modelOpt = configOptions?.find((o) => o.type === 'select' && (o.category === 'model' || o.id === 'model'))
    const parameterized = modelOpt?.type === 'select'
      && modelOpt.options.length > 0
      && flattenOptionValues(modelOpt.options).every((value) => !value.includes('['))
    const targetModel = parameterized ? familyOfModelId(model) : model
    let latest = configOptions
    if (targetModel && (!modelOpt || modelOpt.currentValue !== targetModel)) {
      const resp = await link.setConfigOption(
        { sessionId, configId: modelOpt?.id ?? 'model', value: targetModel },
        { signal },
      )
      if (resp.configOptions?.length) {
        latest = resp.configOptions
        this.#catalog.observeSessionResponse({ configOptions: resp.configOptions })
      }
    }

    // 2. 推理档走 thought_level 配置项，不改写 variant id（改写会让 CLI 挂死）。
    if (effortChoice) {
      const effortOpt = latest?.find((option) =>
        option.type === 'select' && (option.id === effortChoice.configId || option.category === 'thought_level'),
      )
      if (effortOpt && effortOpt.type === 'select' && effortOpt.currentValue !== effortChoice.value) {
        const allowed = flattenOptionValues(effortOpt.options)
        if (allowed.includes(effortChoice.value)) {
          const resp = await link.setConfigOption(
            { sessionId, configId: effortOpt.id, value: effortChoice.value },
            { signal },
          )
          if (resp.configOptions?.length) {
            this.#catalog.observeSessionResponse({ configOptions: resp.configOptions })
          }
        } else {
          this.#options.log?.warn(`cursor-acp: 模型 ${targetModel} 没有档位 ${effortChoice.value}，保持 ${effortOpt.currentValue || '默认'}`)
        }
      }
    }

    // 2. 设置会话模式（默认 `ask` 关闭 Cursor 内置编辑/终端工具，同时保持 MCP 桥可用）
    const targetMode = (agentMode?.trim() || 'ask').toLowerCase()
    const declared = modes?.availableModes?.some((m) => m.id === targetMode) ?? false
    if (declared && modes?.currentModeId !== targetMode) {
      try {
        await link.setMode({ sessionId, modeId: targetMode }, { signal })
      } catch (error) {
        this.#options.log?.warn(`cursor-acp: session/set_mode(${targetMode}) 失败，沿用默认模式`, error)
      }
    }
  }

  #observeInit(link: AgentLink): void {
    const caps = link.initResponse?.agentCapabilities
    const imageSupported = caps?.promptCapabilities?.image === true && (this.#options.canReadImages?.() ?? false)
    this.#catalog.setImageSupported(imageSupported)
  }

  #imageOptions(signal?: AbortSignal) {
    return {
      readImage: this.#options.readImage,
      supported: this.#catalog.imageSupported === true && (this.#options.canReadImages?.() ?? false),
      signal,
    }
  }

  #dispatchUpdate(notification: SessionNotification): void {
    const active = this.#turnsBySession.get(notification.sessionId)
    active?.turn.handleSessionUpdate(notification)
  }

  #dispatchPermission(request: RequestPermissionRequest): RequestPermissionResponse {
    const active = this.#turnsBySession.get(request.sessionId)
    if (active) return active.turn.handlePermissionRequest(request)
    const reject = request.options?.find((o) => o.kind === 'reject_once') ?? request.options?.find((o) => o.kind === 'reject_always')
    return reject ? { outcome: { outcome: 'selected', optionId: reject.optionId } } : { outcome: { outcome: 'cancelled' } }
  }

  async #cancelAndAwait(lockKey: string, active: ActiveConversation, graceMs: number, signal?: AbortSignal): Promise<void> {
    active.turn.abort('新请求覆盖未完成回合')
    this.#cleanupActive(lockKey, active)
    const pending = this.#trackPendingCancel(active.turn.sessionId, active.turn, active.link, graceMs)
    await withAbort(pending.promise, signal, '等待旧回合取消时已取消')
  }

  #trackPendingCancel(sessionId: string, turn: PromptTurn, link: AgentLink, graceMs: number): PendingCancel {
    const existing = this.#pendingCancels.get(sessionId)
    if (existing) return existing

    let timer: ReturnType<typeof setTimeout> | undefined
    const promise = (async () => {
      if (turn.promptSettled) return
      if (graceMs <= 0) {
        await this.#options.recycleLink(link).catch(() => undefined)
        return
      }
      const settled = await Promise.race([
        turn.waitSettled().then(() => true),
        new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), graceMs)
          timer.unref?.()
        }),
      ])
      if (!settled && !link.closed) {
        this.#options.log?.warn(`cursor-acp: 会话 ${sessionId} 取消超时（${graceMs}ms），回收对应进程`)
        await this.#options.recycleLink(link).catch(() => undefined)
      }
    })().finally(() => {
      if (timer) clearTimeout(timer)
      if (this.#pendingCancels.get(sessionId)?.promise === promise) {
        this.#pendingCancels.delete(sessionId)
      }
      this.#notifyIdleIfUnused(link)
    })

    const record: PendingCancel = { turn, link, sessionId, promise, timer }
    this.#pendingCancels.set(sessionId, record)
    return record
  }

  #cleanupActive(lockKey: string, active: ActiveConversation): void {
    active.unsubBridge()
    if (this.#turnsBySession.get(active.turn.sessionId) === active) {
      this.#turnsBySession.delete(active.turn.sessionId)
    }
    if (this.#turnsByKey.get(lockKey) === active) {
      this.#turnsByKey.delete(lockKey)
    }
    this.#notifyIdleIfUnused(active.link)
  }

  #retainLinkStream(link: AgentLink): void {
    this.#streamsByLink.set(link, (this.#streamsByLink.get(link) ?? 0) + 1)
  }

  #releaseLinkStream(link: AgentLink): void {
    const next = (this.#streamsByLink.get(link) ?? 0) - 1
    if (next <= 0) this.#streamsByLink.delete(link)
    else this.#streamsByLink.set(link, next)
    this.#notifyIdleIfUnused(link)
  }

  #notifyIdleIfUnused(link: AgentLink): void {
    if (!this.isLinkBusy(link)) this.#options.onLinkIdle?.(link)
  }

  async #acquireConversationLock(key: string, signal?: AbortSignal): Promise<() => void> {
    const previous = this.#locks.get(key) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((resolve) => { release = resolve })
    const tail = previous.then(() => current)
    this.#locks.set(key, tail)
    try {
      await withAbort(previous, signal, '等待同对话锁时已取消')
    } catch (error) {
      release()
      if (this.#locks.get(key) === tail) this.#locks.delete(key)
      throw error
    }
    return () => {
      release()
      if (this.#locks.get(key) === tail) this.#locks.delete(key)
    }
  }
}

async function* drainTurn(turn: PromptTurn): AsyncGenerator<StreamChunk> {
  for (;;) {
    const chunk = await turn.nextChunk()
    if (chunk === undefined) return
    yield chunk
  }
}

export function classifyTurnOutcome(
  kind: Extract<StreamChunk, { type: 'finish' }>['reason']['kind'],
  promptSettled: boolean,
  consecutiveErrors: number,
): TurnDeliveryOutcome {
  if (kind === 'aborted') return 'cancelled'
  if (kind === 'error') {
    if (!promptSettled || consecutiveErrors >= 1) return 'failed'
    return 'cancelled'
  }
  return 'delivered'
}

function purposeTimeoutMs(purpose: string | undefined, fallback: number): number {
  if (purpose === 'session-title') return Math.min(fallback, 90_000)
  if (purpose === 'compaction') return Math.min(fallback, 600_000)
  return fallback
}

function trailingToolResults(messages: readonly RequestMessage[], state: ContinuationState): RequestMessage[] {
  const trimmed = state.trimTrailingHostContext(messages)
  const tail: RequestMessage[] = []
  for (let i = trimmed.length - 1; i >= 0; i -= 1) {
    const msg = trimmed[i]
    if (!msg || msg.role !== 'tool') break
    tail.unshift(msg)
  }
  return tail
}

function flattenOptionValues(options: readonly { value?: string; options?: readonly { value?: string }[] }[]): string[] {
  const out: string[] = []
  for (const item of options) {
    if (typeof item.value === 'string' && item.value) out.push(item.value)
    for (const child of item.options ?? []) {
      if (typeof child.value === 'string' && child.value) out.push(child.value)
    }
  }
  return out
}

function matchesParkedCalls(turn: PromptTurn, tail: readonly RequestMessage[], bridge: McpToolBridge): boolean {
  if (tail.length === 0) return false
  const parked = turn.parkedCalls.filter((call) => bridge.hasPending(call.callId))
  if (parked.length !== tail.length) return false
  const remaining = new Set(parked.map((call) => call.callId))
  return tail.every((msg) => msg.role === 'tool' && remaining.delete(msg.toolCallId))
}
