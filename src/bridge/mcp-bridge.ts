/**
 * 私有 loopback StreamableHTTP MCP 桥（多对话并发隔离版）。
 *
 * - 每个 DSH 对话作用域（`owner`）独立拥有 Bearer token、工具目录、HTTP MCP 会话表、
 *   挂起调用队列（`pending`）与监听器；
 * - Cursor ACP 调用 `tools/call` 时，Promise 在此挂起（park），桥发出事件交给 `PromptTurn`
 *   输出 DSH `tool-call` chunk；等 DSH 审批执行完毕再调用 `settleCall()` 回填结果，
 *   同一个 `session/prompt` 内无缝继续生成。
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js'
import type { McpServer as AcpMcpServer } from '@agentclientprotocol/sdk'
import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import {
  BRIDGE_ROUTER_TOOL_NAME,
  inspectToolArguments,
  planExposedTools,
  renderToolSignature,
  safeKeyNames,
} from '../session/tool-args.js'
import type { ExposedToolsPlan } from '../session/tool-args.js'

export const CURSOR_BRIDGE_ERROR = {
  NOT_LISTENING: 'CURSOR_BRIDGE_NOT_LISTENING',
  UNAUTHORIZED: 'CURSOR_BRIDGE_UNAUTHORIZED',
  UNKNOWN_TOOL: 'CURSOR_BRIDGE_UNKNOWN_TOOL',
  CLOSED: 'CURSOR_BRIDGE_CLOSED',
  UNKNOWN_SESSION: 'CURSOR_BRIDGE_UNKNOWN_SESSION',
  INVALID_ARGUMENTS: 'CURSOR_BRIDGE_INVALID_ARGUMENTS',
} as const

export const BRIDGE_MCP_SERVER_NAME = 'dsh-tools'
export const BRIDGE_AUTH_HEADER = 'authorization'
export const BRIDGE_SESSION_HEADER = 'mcp-session-id'

const MAX_SCOPES = 128

export function matchesBridgeToken(header: string | string[] | undefined, token: string): boolean {
  if (typeof header !== 'string') return false
  const expected = Buffer.from(`Bearer ${token}`, 'utf8')
  const actual = Buffer.from(header, 'utf8')
  if (actual.length !== expected.length) return false
  return timingSafeEqual(actual, expected)
}

export interface BridgeParkedCall {
  callId: string
  name: string
  arguments: string
}

export interface BridgeToolResult {
  callId: string
  text: string
  content?: CallToolResult['content']
  isError: boolean
}

type ToolListNotifier = (notification: { method: 'notifications/tools/list_changed' }) => Promise<void>

interface PendingEntry {
  owner: string
  call: BridgeParkedCall
  settle: (result: CallToolResult) => void
  sendNotification?: ToolListNotifier
}

interface HttpChannel {
  owner: string
  server: McpServer
  transport: StreamableHTTPServerTransport
}

interface BridgeScope {
  readonly owner: string
  readonly serverName: string
  token: string
  generation: number
  valid: boolean
  tools: readonly ToolSchema[]
  exposedPlan: ExposedToolsPlan
  toolsFingerprint: string
  toolsVersion: number
  lastListedVersion: number | undefined
  lastNotifiedVersion: number | undefined
  readonly sessions: Map<string, HttpChannel>
  readonly pending: Map<string, PendingEntry>
  readonly listeners: Set<(call: BridgeParkedCall) => void>
}

export interface ToolsListedDiagnostic {
  readonly owner: string
  readonly totalTools: number
  readonly exposedTools: number
  readonly routedTools: number
  readonly rawBytes: number
  readonly exposedBytes: number
  readonly compacted: boolean
}

const EMPTY_PLAN: ExposedToolsPlan = {
  exposed: [],
  routedNames: [],
  rawBytes: 0,
  exposedBytes: 0,
  compacted: false,
}

const ROUTER_PREFIX_RE = new RegExp(`^(?:mcp_)?${BRIDGE_MCP_SERVER_NAME}(?:_[0-9a-f]{8})?[_-]`, 'i')

function fingerprintTools(tools: readonly ToolSchema[]): string {
  if (tools.length === 0) return ''
  return createHash('sha256').update(JSON.stringify(tools)).digest('hex')
}

function scopedServerNameFor(owner: string): string {
  const hash = createHash('sha256').update(owner).digest('hex').slice(0, 8)
  return `${BRIDGE_MCP_SERVER_NAME}_${hash}`
}

export interface McpToolBridgeOptions {
  port?: number
  onToolsListed?: (diag: ToolsListedDiagnostic) => void
}

export class McpToolBridge {
  readonly #requestedPort: number
  readonly #onToolsListed: ((diag: ToolsListedDiagnostic) => void) | undefined
  readonly #scopes = new Map<string, BridgeScope>()
  readonly #tokenToScope = new Map<string, BridgeScope>()
  readonly #callOwners = new Map<string, string>()
  #http: Server | undefined
  #starting: Promise<void> | undefined
  #closed = false
  #address: string | undefined
  #callSeq = 0

  constructor(options: McpToolBridgeOptions = {}) {
    this.#requestedPort = options.port ?? 0
    this.#onToolsListed = options.onToolsListed
  }

  get address(): string | undefined { return this.#address }

  async ensureStarted(): Promise<string> {
    if (this.#closed) throw new Error(`${CURSOR_BRIDGE_ERROR.CLOSED}: MCP 桥已关闭`)
    if (this.#address) return this.#address
    if (!this.#starting) {
      this.#starting = new Promise<void>((resolve, reject) => {
        const srv = createServer((req, res) => { void this.#handleHttp(req, res) })
        srv.once('error', reject)
        srv.listen(this.#requestedPort, '127.0.0.1', () => {
          srv.off('error', reject)
          const addr = srv.address() as AddressInfo | null
          if (!addr) {
            reject(new Error(`${CURSOR_BRIDGE_ERROR.NOT_LISTENING}: 无法获取 loopback 端口`))
            return
          }
          this.#http = srv
          this.#address = `http://127.0.0.1:${addr.port}/mcp`
          resolve()
        })
      }).catch((error) => {
        this.#starting = undefined
        throw error
      })
    }
    await this.#starting
    return this.#address!
  }

  /** 为指定对话作用域配置当前工具列表，返回需传给 ACP `session/new` / `session/load` 的 `mcpServers` 项。 */
  async prepareScope(owner: string, tools: readonly ToolSchema[]): Promise<{ server: AcpMcpServer; serverName: string }> {
    const url = await this.ensureStarted()
    const scope = this.#getOrCreateScope(owner)
    const fp = fingerprintTools(tools)
    if (fp !== scope.toolsFingerprint) {
      scope.tools = [...tools]
      scope.exposedPlan = planExposedTools(tools)
      scope.toolsFingerprint = fp
      scope.toolsVersion += 1
    }
    return {
      serverName: scope.serverName,
      server: {
        type: 'http',
        name: scope.serverName,
        url,
        headers: [{ name: 'Authorization', value: `Bearer ${scope.token}` }],
      },
    }
  }

  getScopeServerName(owner: string): string {
    return this.#scopes.get(owner)?.serverName ?? scopedServerNameFor(owner)
  }

  getScopeTools(owner: string): readonly ToolSchema[] {
    return this.#scopes.get(owner)?.tools ?? []
  }

  subscribe(owner: string, listener: (call: BridgeParkedCall) => void): () => void {
    const scope = this.#getOrCreateScope(owner)
    scope.listeners.add(listener)
    return () => { scope.listeners.delete(listener) }
  }

  hasPending(callId: string): boolean {
    const owner = this.#callOwners.get(callId)
    if (!owner) return false
    return this.#scopes.get(owner)?.pending.has(callId) ?? false
  }

  settleCall(result: BridgeToolResult): boolean {
    const owner = this.#callOwners.get(result.callId)
    if (!owner) return false
    const scope = this.#scopes.get(owner)
    const entry = scope?.pending.get(result.callId)
    if (!scope || !entry) return false

    scope.pending.delete(result.callId)
    this.#callOwners.delete(result.callId)

    // 工具目录在等待期间发生变更时，通过当前活跃调用通道内联通知 list_changed
    if (
      entry.sendNotification
      && scope.lastListedVersion !== undefined
      && scope.toolsVersion > scope.lastListedVersion
      && scope.lastNotifiedVersion !== scope.toolsVersion
    ) {
      scope.lastNotifiedVersion = scope.toolsVersion
      void entry.sendNotification({ method: 'notifications/tools/list_changed' }).catch(() => undefined)
    }

    const content: CallToolResult['content'] = result.content && result.content.length > 0
      ? result.content
      : [{ type: 'text', text: result.text }]
    entry.settle({ content, isError: result.isError })
    return true
  }

  cancelPendingForOwner(owner: string, reason = 'DSH 对话已取消'): void {
    const scope = this.#scopes.get(owner)
    if (!scope) return
    for (const [callId, entry] of [...scope.pending]) {
      scope.pending.delete(callId)
      this.#callOwners.delete(callId)
      entry.settle({
        content: [{ type: 'text', text: `${CURSOR_BRIDGE_ERROR.CLOSED}: ${reason}` }],
        isError: true,
      })
    }
  }

  releaseScope(owner: string): void {
    const scope = this.#scopes.get(owner)
    if (!scope) return
    scope.valid = false
    scope.generation += 1
    this.cancelPendingForOwner(owner, 'MCP 作用域已释放')
    scope.listeners.clear()
    this.#tokenToScope.delete(scope.token)
    this.#scopes.delete(owner)
    for (const channel of scope.sessions.values()) {
      void channel.transport.close().catch(() => undefined)
      void channel.server.close().catch(() => undefined)
    }
    scope.sessions.clear()
  }

  async close(): Promise<void> {
    if (this.#closed) return
    this.#closed = true
    for (const owner of [...this.#scopes.keys()]) {
      this.releaseScope(owner)
    }
    const srv = this.#http
    this.#http = undefined
    this.#address = undefined
    if (srv) {
      await new Promise<void>((resolve) => srv.close(() => resolve()))
    }
  }

  #getOrCreateScope(owner: string): BridgeScope {
    const existing = this.#scopes.get(owner)
    if (existing) return existing
    if (this.#scopes.size >= MAX_SCOPES) {
      const oldest = [...this.#scopes.values()].find((s) => s.pending.size === 0 && s.listeners.size === 0)
      if (oldest) this.releaseScope(oldest.owner)
    }
    const token = randomBytes(24).toString('hex')
    const scope: BridgeScope = {
      owner,
      serverName: scopedServerNameFor(owner),
      token,
      generation: 1,
      valid: true,
      tools: [],
      exposedPlan: EMPTY_PLAN,
      toolsFingerprint: '',
      toolsVersion: 0,
      lastListedVersion: undefined,
      lastNotifiedVersion: undefined,
      sessions: new Map(),
      pending: new Map(),
      listeners: new Set(),
    }
    this.#scopes.set(owner, scope)
    this.#tokenToScope.set(token, scope)
    return scope
  }

  #authenticate(req: IncomingMessage): BridgeScope | undefined {
    const auth = req.headers[BRIDGE_AUTH_HEADER]
    if (typeof auth !== 'string' || !auth.startsWith('Bearer ')) return undefined
    const candidate = auth.slice(7)
    const scope = this.#tokenToScope.get(candidate)
    if (!scope || !scope.valid) return undefined
    return matchesBridgeToken(auth, scope.token) ? scope : undefined
  }

  async #handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const urlPath = (req.url ?? '/').split('?')[0]
      if (urlPath !== '/mcp') {
        res.statusCode = 404
        res.end('Not Found')
        return
      }
      const scope = this.#authenticate(req)
      if (!scope) {
        res.statusCode = 401
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ error: CURSOR_BRIDGE_ERROR.UNAUTHORIZED }))
        return
      }

      const rawSid = req.headers[BRIDGE_SESSION_HEADER]
      const sessionId = typeof rawSid === 'string' && rawSid.trim() ? rawSid.trim() : undefined

      if (sessionId) {
        const existing = scope.sessions.get(sessionId)
        if (!existing) {
          res.statusCode = 404
          res.setHeader('Content-Type', 'application/json')
          res.end(JSON.stringify({
            jsonrpc: '2.0',
            error: { code: -32000, message: `${CURSOR_BRIDGE_ERROR.UNKNOWN_SESSION}: ${sessionId}` },
            id: null,
          }))
          return
        }
        await existing.transport.handleRequest(req, res)
        return
      }

      if (req.method !== 'POST') {
        res.statusCode = 400
        res.end('Missing mcp-session-id')
        return
      }

      const newSessionId = randomUUID()
      const generation = scope.generation
      const server = this.#createMcpServer(scope, generation)
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => newSessionId,
        onsessioninitialized: (sid) => {
          scope.sessions.set(sid, { owner: scope.owner, server, transport })
        },
        onsessionclosed: (sid) => {
          scope.sessions.delete(sid)
        },
      })
      transport.onclose = () => {
        scope.sessions.delete(newSessionId)
      }
      await server.connect(transport)
      await transport.handleRequest(req, res)
    } catch (error) {
      if (!res.headersSent) {
        res.statusCode = 500
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
      }
    }
  }

  #createMcpServer(scope: BridgeScope, generation: number): McpServer {
    const server = new McpServer(
      { name: scope.serverName, version: '0.1.0' },
      { capabilities: { tools: { listChanged: true } } },
    )
    server.server.setRequestHandler(ListToolsRequestSchema, async () => {
      scope.lastListedVersion = scope.toolsVersion
      return { tools: this.#mcpTools(scope) }
    })
    server.server.setRequestHandler(CallToolRequestSchema, async (request, extra) =>
      this.#parkCall(
        scope,
        request.params.name,
        request.params.arguments as Record<string, unknown> | undefined,
        generation,
        typeof extra?.sendNotification === 'function'
          ? (notification) => extra.sendNotification(notification)
          : undefined,
      ),
    )
    return server
  }

  #mcpTools(scope: BridgeScope): Tool[] {
    const plan = scope.exposedPlan
    this.#onToolsListed?.({
      owner: scope.owner,
      totalTools: scope.tools.length,
      exposedTools: plan.exposed.length,
      routedTools: plan.routedNames.length,
      rawBytes: plan.rawBytes,
      exposedBytes: plan.exposedBytes,
      compacted: plan.compacted,
    })
    return plan.exposed.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.parameters as Tool['inputSchema'],
    }))
  }

  #unwrapRouterCall(
    scope: BridgeScope,
    rawArgs: Record<string, unknown> | undefined,
  ): { ok: true; name: string; args: Record<string, unknown> } | { ok: false; message: string } {
    const rawName = typeof rawArgs?.name === 'string' ? rawArgs.name.trim() : ''
    if (!rawName) {
      return {
        ok: false,
        message: `${CURSOR_BRIDGE_ERROR.INVALID_ARGUMENTS}: ${BRIDGE_ROUTER_TOOL_NAME} 缺少必填参数 name。`,
      }
    }
    const targetName = rawName.replace(ROUTER_PREFIX_RE, '')
    if (!scope.tools.some((tool) => tool.name === targetName)) {
      return {
        ok: false,
        message: `${CURSOR_BRIDGE_ERROR.UNKNOWN_TOOL}: ${targetName}（请对照 <dsh-tool-signatures> 中的准确工具短名）`,
      }
    }
    const supplied = rawArgs?.arguments
    if (supplied === undefined || supplied === null) return { ok: true, name: targetName, args: {} }
    if (typeof supplied === 'string') {
      const trimmed = supplied.trim()
      if (!trimmed) return { ok: true, name: targetName, args: {} }
      try {
        const parsed: unknown = JSON.parse(trimmed)
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return { ok: true, name: targetName, args: parsed as Record<string, unknown> }
        }
      } catch {
        // fall through
      }
      return { ok: false, message: `${CURSOR_BRIDGE_ERROR.INVALID_ARGUMENTS}: ${BRIDGE_ROUTER_TOOL_NAME}.arguments 必须是合法 JSON 对象。` }
    }
    if (typeof supplied === 'object' && !Array.isArray(supplied)) {
      return { ok: true, name: targetName, args: supplied as Record<string, unknown> }
    }
    return { ok: false, message: `${CURSOR_BRIDGE_ERROR.INVALID_ARGUMENTS}: ${BRIDGE_ROUTER_TOOL_NAME}.arguments 必须是 JSON 对象。` }
  }

  #parkCall(
    scope: BridgeScope,
    name: string,
    args: Record<string, unknown> | undefined,
    generation: number,
    sendNotification?: ToolListNotifier,
  ): Promise<CallToolResult> {
    if (this.#closed || !scope.valid || generation !== scope.generation) {
      return Promise.resolve({
        content: [{ type: 'text', text: `${this.#closed ? CURSOR_BRIDGE_ERROR.CLOSED : CURSOR_BRIDGE_ERROR.UNKNOWN_TOOL}: ${name}` }],
        isError: true,
      })
    }

    let resolvedName = name
    let resolvedArgs: Record<string, unknown> = args ?? {}
    const isSyntheticRouter = name === BRIDGE_ROUTER_TOOL_NAME
      && !scope.tools.some((tool) => tool.name === BRIDGE_ROUTER_TOOL_NAME)
    if (isSyntheticRouter) {
      const unwrapped = this.#unwrapRouterCall(scope, args)
      if (!unwrapped.ok) {
        return Promise.resolve({ content: [{ type: 'text', text: unwrapped.message }], isError: true })
      }
      resolvedName = unwrapped.name
      resolvedArgs = unwrapped.args
    }

    const tool = scope.tools.find((item) => item.name === resolvedName)
    if (!tool) {
      return Promise.resolve({
        content: [{ type: 'text', text: `${CURSOR_BRIDGE_ERROR.UNKNOWN_TOOL}: ${resolvedName}` }],
        isError: true,
      })
    }
    const { missing } = inspectToolArguments(tool, resolvedArgs)
    if (missing.length > 0) {
      return Promise.resolve({
        content: [{
          type: 'text',
          text: `${CURSOR_BRIDGE_ERROR.INVALID_ARGUMENTS}: ${resolvedName} 缺少必填参数 ${safeKeyNames(missing).join(', ')}。正确签名：${renderToolSignature(tool)}。`,
        }],
        isError: true,
      })
    }

    const callId = `${BRIDGE_MCP_SERVER_NAME}-${++this.#callSeq}`
    const call: BridgeParkedCall = { callId, name: resolvedName, arguments: JSON.stringify(resolvedArgs) }
    return new Promise<CallToolResult>((resolve) => {
      scope.pending.set(callId, {
        owner: scope.owner,
        call,
        settle: resolve,
        ...(sendNotification ? { sendNotification } : {}),
      })
      this.#callOwners.set(callId, scope.owner)
      for (const listener of scope.listeners) listener(call)
    })
  }
}
