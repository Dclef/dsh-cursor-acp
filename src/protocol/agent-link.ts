/**
 * ACP v1 stdio JSON-RPC 客户端链接层（面向 Cursor CLI `agent acp`）。
 *
 * 关键特性：
 * - 基于 `@agentclientprotocol/sdk` 的 `ndJsonStream` 帧协议，自带 64 MiB 单帧上限；
 * - 支持同一进程内多对话并发请求多路复用；
 * - 支持 `session/load` 重放抑制（Cursor `session/load` 会在响应前重放整段历史通知）；
 * - 支持 `session/prompt` 的无活动续期计时器（`touch` 重置、`pause`/`resume` 在宿主执行工具期间暂停）；
 * - `clientCapabilities` 默认传 `{}`，声明不提供客户端 `fs` / `terminal` 能力。
 */
import { Readable, Writable } from 'node:stream'
import { PROTOCOL_VERSION, ndJsonStream } from '@agentclientprotocol/sdk'
import type {
  AnyMessage,
  AnyNotification,
  AnyRequest,
  AnyResponse,
  CancelNotification,
  ClientCapabilities,
  Implementation,
  InitializeRequest,
  InitializeResponse,
  JsonRpcId,
  LoadSessionRequest,
  LoadSessionResponse,
  NewSessionRequest,
  NewSessionResponse,
  PromptRequest,
  PromptResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionNotification,
  SetSessionConfigOptionRequest,
  SetSessionConfigOptionResponse,
  SetSessionModeRequest,
  SetSessionModeResponse,
  Stream,
} from '@agentclientprotocol/sdk'
import type { SubprocessHandle, SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { buildCursorArgv } from '../runtime/binary.js'
import type { ResolvedCursorCli } from '../runtime/binary.js'
import { buildCursorSubprocessEnv } from '../runtime/process-env.js'
import type { ProxySettings } from '../runtime/proxy.js'

export const CURSOR_LINK_ERROR = {
  LAUNCH_FAILED: 'CURSOR_LAUNCH_FAILED',
  HANDSHAKE_TIMEOUT: 'CURSOR_HANDSHAKE_TIMEOUT',
  REQUEST_TIMEOUT: 'CURSOR_REQUEST_TIMEOUT',
  LINK_CLOSED: 'CURSOR_LINK_CLOSED',
  PROTOCOL_VIOLATION: 'CURSOR_PROTOCOL_VIOLATION',
  AGENT_REFUSED: 'CURSOR_AGENT_REFUSED',
  NOT_INITIALIZED: 'CURSOR_NOT_INITIALIZED',
  INCOMPATIBLE_PROTOCOL: 'CURSOR_INCOMPATIBLE_PROTOCOL',
} as const

export const CURSOR_CLIENT_INFO: Implementation = {
  name: 'dsh-bundle-cursor-acp',
  version: '0.1.0',
}

/**
 * 不声明客户端 `fs` / `terminal`，工具留在 DSH 侧。
 * `_meta.parameterizedModelPicker` 让 Cursor 把推理档作为独立的 `thought_level`
 * 配置项交出来（否则名册把一个 family 折成唯一 variant，档位滑杆无法移动）。
 */
export const CURSOR_CLIENT_CAPABILITIES: ClientCapabilities = {
  _meta: { parameterizedModelPicker: true },
}

export const ACP_MAX_FRAME_BYTES = 64 * 1024 * 1024

export class AgentLinkError extends Error {
  public readonly code: string
  public readonly jsonRpc?: { code: number; message: string; data?: unknown }

  constructor(
    code: string,
    message: string,
    options?: { cause?: unknown; jsonRpc?: { code: number; message: string; data?: unknown } },
  ) {
    super(message, options)
    this.name = 'AgentLinkError'
    this.code = code
    this.jsonRpc = options?.jsonRpc
  }
}

export interface RequestTimerControl {
  touch(): void
  pause(): void
  resume(): void
}

export interface AgentLinkHandlers {
  onSessionUpdate?(notification: SessionNotification): void | Promise<void>
  onRequestPermission?(request: RequestPermissionRequest): Promise<RequestPermissionResponse> | RequestPermissionResponse
  onUnexpectedAgentRequest?(method: string, request: AnyRequest): void | Promise<void>
  onProtocolViolation?(detail: string): void
}

export interface AgentLinkOptions {
  stream: Stream
  clientInfo?: Implementation
  requestTimeoutMs?: number
  handshakeTimeoutMs?: number
  closeTimeoutMs?: number
  handlers?: AgentLinkHandlers
}

interface PendingRpc {
  method: string
  resolve: (value: unknown) => void
  reject: (error: unknown) => void
  timer: ReturnType<typeof setTimeout> | undefined
  timeoutMs: number
  paused: boolean
  abortCleanup?: () => void
}

export class AgentLink {
  readonly #stream: Stream
  readonly #clientInfo: Implementation
  readonly #requestTimeoutMs: number
  readonly #handshakeTimeoutMs: number
  readonly #closeTimeoutMs: number
  readonly #pending = new Map<JsonRpcId, PendingRpc>()
  /** 正在执行 `session/load` 的会话集合：期间收到的历史重放 `session/update` 一律静默吞掉。 */
  readonly #suppressingLoadSessions = new Set<string>()
  #handlers: AgentLinkHandlers
  #nextId = 1
  #reader: ReadableStreamDefaultReader<AnyMessage> | undefined
  #writer: WritableStreamDefaultWriter<AnyMessage> | undefined
  #writeChain: Promise<void> = Promise.resolve()
  #pumpPromise: Promise<void> | undefined
  #initialized = false
  #initResponse: InitializeResponse | undefined
  #closed = false
  #closePromise: Promise<void> | undefined

  constructor(options: AgentLinkOptions) {
    this.#stream = options.stream
    this.#clientInfo = options.clientInfo ?? CURSOR_CLIENT_INFO
    this.#requestTimeoutMs = options.requestTimeoutMs ?? 30_000
    this.#handshakeTimeoutMs = options.handshakeTimeoutMs ?? 120_000
    this.#closeTimeoutMs = options.closeTimeoutMs ?? 3_000
    this.#handlers = options.handlers ?? {}
  }

  get closed(): boolean { return this.#closed }
  get initialized(): boolean { return this.#initialized }
  get initResponse(): InitializeResponse | undefined { return this.#initResponse }

  setHandlers(handlers: AgentLinkHandlers): void {
    this.#handlers = handlers
  }

  start(): void {
    if (this.#pumpPromise) return
    this.#reader = this.#stream.readable.getReader()
    this.#writer = this.#stream.writable.getWriter()
    this.#pumpPromise = this.#pump()
  }

  async initialize(options: { clientCapabilities?: ClientCapabilities; signal?: AbortSignal } = {}): Promise<InitializeResponse> {
    if (!this.#pumpPromise) this.start()
    const params: InitializeRequest = {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: options.clientCapabilities ?? CURSOR_CLIENT_CAPABILITIES,
      clientInfo: this.#clientInfo,
    }
    const resp = await this.#request<InitializeResponse>('initialize', params, {
      timeoutMs: this.#handshakeTimeoutMs,
      timeoutCode: CURSOR_LINK_ERROR.HANDSHAKE_TIMEOUT,
      signal: options.signal,
    })
    if (typeof resp?.protocolVersion === 'number' && resp.protocolVersion !== PROTOCOL_VERSION) {
      throw new AgentLinkError(
        CURSOR_LINK_ERROR.INCOMPATIBLE_PROTOCOL,
        `ACP 协议版本不兼容（期望 ${PROTOCOL_VERSION}，实际 ${resp.protocolVersion}）`,
      )
    }
    this.#initialized = true
    this.#initResponse = resp
    return resp
  }

  async newSession(params: NewSessionRequest, options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<NewSessionResponse> {
    this.#assertInitialized()
    return this.#request<NewSessionResponse>('session/new', params, options)
  }

  /**
   * 通过 Cursor 官方 `session/load` 重载历史会话，并在加载完成前自动抑制历史重放通知。
   */
  async loadSession(params: LoadSessionRequest, options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<LoadSessionResponse> {
    this.#assertInitialized()
    this.#suppressingLoadSessions.add(params.sessionId)
    try {
      return await this.#request<LoadSessionResponse>('session/load', params, {
        timeoutMs: options?.timeoutMs ?? Math.max(this.#requestTimeoutMs, 60_000),
        signal: options?.signal,
      })
    } finally {
      this.#suppressingLoadSessions.delete(params.sessionId)
    }
  }

  async setConfigOption(
    params: SetSessionConfigOptionRequest,
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<SetSessionConfigOptionResponse> {
    this.#assertInitialized()
    return this.#request<SetSessionConfigOptionResponse>('session/set_config_option', params, options)
  }

  /** 调用 Cursor 扩展方法（例如 `cursor/list_available_models`）。 */
  async call<T>(method: string, params: unknown, options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<T> {
    this.#assertInitialized()
    return this.#request<T>(method, params, options)
  }

  async setMode(
    params: SetSessionModeRequest,
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<SetSessionModeResponse> {
    this.#assertInitialized()
    return this.#request<SetSessionModeResponse>('session/set_mode', params, options)
  }

  prompt(
    params: PromptRequest,
    options?: { signal?: AbortSignal; timeoutMs?: number; onTimerControl?: (ctrl: RequestTimerControl) => void },
  ): Promise<PromptResponse> {
    this.#assertInitialized()
    return this.#request<PromptResponse>('session/prompt', params, {
      timeoutMs: options?.timeoutMs ?? 1_800_000,
      signal: options?.signal,
      onTimerControl: options?.onTimerControl,
    })
  }

  async cancel(params: CancelNotification): Promise<void> {
    if (this.#closed) return
    await this.#send({
      jsonrpc: '2.0',
      method: 'session/cancel',
      params,
    })
  }

  async close(): Promise<void> {
    this.#closePromise ??= this.#closeBounded()
    return this.#closePromise
  }

  #assertInitialized(): void {
    if (this.#closed) {
      throw new AgentLinkError(CURSOR_LINK_ERROR.LINK_CLOSED, 'Cursor ACP 链路已关闭')
    }
    if (!this.#initialized) {
      throw new AgentLinkError(CURSOR_LINK_ERROR.NOT_INITIALIZED, 'Cursor ACP 链路尚未完成 initialize 握手')
    }
  }

  #request<T>(
    method: string,
    params: unknown,
    options?: {
      timeoutMs?: number
      timeoutCode?: string
      signal?: AbortSignal
      onTimerControl?: (ctrl: RequestTimerControl) => void
    },
  ): Promise<T> {
    if (this.#closed) {
      return Promise.reject(new AgentLinkError(CURSOR_LINK_ERROR.LINK_CLOSED, `ACP 链路已关闭，无法发送 ${method}`))
    }
    if (options?.signal?.aborted) {
      return Promise.reject(new AgentLinkError(CURSOR_LINK_ERROR.LINK_CLOSED, `请求 ${method} 在发送前已取消`))
    }
    const id = this.#nextId++
    const timeoutMs = options?.timeoutMs ?? this.#requestTimeoutMs
    const timeoutCode = options?.timeoutCode ?? CURSOR_LINK_ERROR.REQUEST_TIMEOUT

    return new Promise<T>((resolve, reject) => {
      const pending: PendingRpc = {
        method,
        resolve: resolve as (v: unknown) => void,
        reject,
        timer: undefined,
        timeoutMs,
        paused: false,
      }

      const armTimer = () => {
        if (pending.timer) clearTimeout(pending.timer)
        if (pending.paused || pending.timeoutMs <= 0) return
        pending.timer = setTimeout(() => {
          if (!this.#pending.delete(id)) return
          pending.abortCleanup?.()
          reject(new AgentLinkError(timeoutCode, `ACP 请求 ${method} 超时（${pending.timeoutMs}ms 无活动）`))
        }, pending.timeoutMs)
        pending.timer.unref?.()
      }

      const ctrl: RequestTimerControl = {
        touch: () => {
          if (this.#pending.has(id) && !pending.paused) armTimer()
        },
        pause: () => {
          pending.paused = true
          if (pending.timer) {
            clearTimeout(pending.timer)
            pending.timer = undefined
          }
        },
        resume: () => {
          if (!this.#pending.has(id)) return
          pending.paused = false
          armTimer()
        },
      }
      options?.onTimerControl?.(ctrl)

      if (options?.signal) {
        const onAbort = () => {
          if (!this.#pending.delete(id)) return
          if (pending.timer) clearTimeout(pending.timer)
          reject(new AgentLinkError(CURSOR_LINK_ERROR.LINK_CLOSED, `ACP 请求 ${method} 已取消`, { cause: options.signal?.reason }))
        }
        options.signal.addEventListener('abort', onAbort, { once: true })
        pending.abortCleanup = () => options.signal?.removeEventListener('abort', onAbort)
      }

      this.#pending.set(id, pending)
      armTimer()

      void this.#send({
        jsonrpc: '2.0',
        id,
        method,
        params,
      } as AnyMessage).catch((error) => {
        if (!this.#pending.delete(id)) return
        if (pending.timer) clearTimeout(pending.timer)
        pending.abortCleanup?.()
        reject(error)
      })
    })
  }

  #send(message: AnyMessage): Promise<void> {
    if (this.#closed || !this.#writer) {
      return Promise.reject(new AgentLinkError(CURSOR_LINK_ERROR.LINK_CLOSED, 'ACP 写入流已关闭'))
    }
    const writer = this.#writer
    const next = this.#writeChain.then(() => writer.write(message))
    this.#writeChain = next.catch(() => undefined)
    return next
  }

  async #pump(): Promise<void> {
    try {
      while (!this.#closed && this.#reader) {
        const { done, value } = await this.#reader.read()
        if (done) break
        if (!value || typeof value !== 'object') {
          this.#handlers.onProtocolViolation?.('收到非对象 JSON-RPC 帧')
          continue
        }
        this.#handleIncoming(value)
      }
    } catch (error) {
      if (!this.#closed) {
        this.#closed = true
        const linkErr = error instanceof AgentLinkError
          ? error
          : new AgentLinkError(CURSOR_LINK_ERROR.LINK_CLOSED, `ACP 读取流中断：${error instanceof Error ? error.message : String(error)}`, { cause: error })
        this.#rejectAllPending(linkErr)
      }
      return
    }
    if (!this.#closed) {
      this.#closed = true
      this.#rejectAllPending(new AgentLinkError(CURSOR_LINK_ERROR.LINK_CLOSED, 'Cursor ACP 子进程 stdout 已结束（EOF）'))
    }
  }

  #handleIncoming(msg: AnyMessage): void {
    const rec = msg as Record<string, unknown>
    const hasId = 'id' in rec && rec.id !== undefined && rec.id !== null
    const hasMethod = typeof rec.method === 'string'

    if (hasId && !hasMethod) {
      this.#handleResponse(msg as AnyResponse)
      return
    }
    if (hasId && hasMethod) {
      void this.#handleAgentRequest(msg as AnyRequest)
      return
    }
    if (!hasId && hasMethod) {
      this.#handleNotification(msg as AnyNotification)
      return
    }
    this.#handlers.onProtocolViolation?.('收到无法分类的 JSON-RPC 消息')
  }

  #handleResponse(resp: AnyResponse): void {
    const pending = this.#pending.get(resp.id)
    if (!pending) return
    this.#pending.delete(resp.id)
    if (pending.timer) clearTimeout(pending.timer)
    pending.abortCleanup?.()

    if ('error' in resp && resp.error) {
      pending.reject(new AgentLinkError(
        CURSOR_LINK_ERROR.AGENT_REFUSED,
        `ACP ${pending.method} 被拒绝 (${resp.error.code}): ${resp.error.message}`,
        { jsonRpc: { code: resp.error.code, message: resp.error.message, data: resp.error.data } },
      ))
      return
    }
    pending.resolve('result' in resp ? resp.result : undefined)
  }

  #handleNotification(notification: AnyNotification): void {
    if (notification.method === 'session/update') {
      const params = notification.params as SessionNotification | undefined
      if (!params || typeof params.sessionId !== 'string') return
      if (this.#suppressingLoadSessions.has(params.sessionId)) return
      try {
        void this.#handlers.onSessionUpdate?.(params)
      } catch {
        // 避免通知消费异常打断主读循环
      }
    }
  }

  async #handleAgentRequest(request: AnyRequest): Promise<void> {
    if (request.method === 'session/request_permission') {
      try {
        const params = request.params as RequestPermissionRequest
        const handler = this.#handlers.onRequestPermission
        if (!handler) {
          await this.#sendError(request.id, -32601, 'No permission handler registered')
          return
        }
        const result = await handler(params)
        await this.#send({ jsonrpc: '2.0', id: request.id, result } as AnyMessage)
      } catch (error) {
        await this.#sendError(request.id, -32000, error instanceof Error ? error.message : String(error)).catch(() => undefined)
      }
      return
    }

    try {
      await this.#handlers.onUnexpectedAgentRequest?.(request.method, request)
    } catch {
      // ignore
    }
    await this.#sendError(request.id, -32601, `Method not supported by DSH ACP client: ${request.method}`).catch(() => undefined)
  }

  #sendError(id: JsonRpcId, code: number, message: string): Promise<void> {
    return this.#send({
      jsonrpc: '2.0',
      id,
      error: { code, message },
    } as AnyMessage)
  }

  #rejectAllPending(error: Error): void {
    for (const [id, pending] of this.#pending) {
      this.#pending.delete(id)
      if (pending.timer) clearTimeout(pending.timer)
      pending.abortCleanup?.()
      pending.reject(error)
    }
  }

  async #closeBounded(): Promise<void> {
    this.#closed = true
    this.#rejectAllPending(new AgentLinkError(CURSOR_LINK_ERROR.LINK_CLOSED, 'Cursor ACP 链路已关闭'))
    const closing = Promise.allSettled([
      this.#reader?.cancel(),
      this.#writer ? this.#writer.close() : this.#stream.writable.close(),
      this.#pumpPromise,
    ])
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        closing,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, this.#closeTimeoutMs)
          timer.unref?.()
        }),
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }
}

export function boundedFrameStream(
  source: ReadableStream<Uint8Array>,
  limitBytes: number = ACP_MAX_FRAME_BYTES,
): ReadableStream<Uint8Array> {
  let pending = 0
  return source.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      let frameStart = 0
      for (let index = 0; index < chunk.byteLength; index += 1) {
        if (chunk[index] !== 0x0a) continue
        if (pending + (index - frameStart) > limitBytes) {
          controller.error(new AgentLinkError(
            CURSOR_LINK_ERROR.PROTOCOL_VIOLATION,
            `ACP 单帧超过上限（>${String(limitBytes)} 字节），判定协议违规并关闭链路`,
          ))
          return
        }
        frameStart = index + 1
        pending = 0
      }
      pending += chunk.byteLength - frameStart
      if (pending > limitBytes) {
        controller.error(new AgentLinkError(
          CURSOR_LINK_ERROR.PROTOCOL_VIOLATION,
          `ACP 单帧超过上限（>${String(limitBytes)} 字节），判定协议违规并关闭链路`,
        ))
        return
      }
      controller.enqueue(chunk)
    },
  }))
}

export function agentStreamFromSubprocess(handle: SubprocessHandle): Stream {
  if (!handle.stdin || !handle.stdout) {
    throw new AgentLinkError(CURSOR_LINK_ERROR.LAUNCH_FAILED, '子进程 stdio 不完整（需要 stdin/stdout 均为 pipe），无法建立 ACP 链路')
  }
  const stdinWeb = Writable.toWeb(handle.stdin) as WritableStream<Uint8Array>
  const stdoutWeb = boundedFrameStream(Readable.toWeb(handle.stdout) as ReadableStream<Uint8Array>)
  return ndJsonStream(stdinWeb, stdoutWeb)
}

export function launchCursorAcpAgent(
  subprocess: SubprocessRuntime,
  options: {
    cli: ResolvedCursorCli
    subArgs: readonly string[]
    cwd: string
    cursorConfigDir: string
    isolatedAccountDir?: string
    tmpDir: string
    proxy?: ProxySettings | undefined
    signal?: AbortSignal
  },
): SubprocessHandle {
  return subprocess.spawn({
    argv: buildCursorArgv(options.cli, options.subArgs),
    cwd: options.cwd,
    env: buildCursorSubprocessEnv({
      cursorConfigDir: options.cursorConfigDir,
      isolatedAccountDir: options.isolatedAccountDir,
      tmpDir: options.tmpDir,
      proxy: options.proxy,
    }),
    stdio: { stdin: 'pipe', stdout: 'pipe', stderr: { maxBytes: 64 * 1024 } },
    graceMs: 5_000,
    signal: options.signal,
  })
}
