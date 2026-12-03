/**
 * 宿主自有 HTTP 面：设置面板与账号 / 模型 / 额度 API。
 * 每条路由都先过同源 fence，不依赖 remote RPC。
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AccountsManager } from '../accounts/manager.js'
import type { ResolvedCursorCli } from '../runtime/binary.js'
import { fetchCursorQuota, probeCursorVersion } from '../runtime/cursor-cli.js'
import type { CliRun } from '../runtime/cursor-cli.js'
import { redactSensitiveText } from '../runtime/redact.js'
import type { AcpRuntimePool } from '../runtime/acp-runtime.js'
import type { CursorAcpAdapter } from '../session/adapter.js'
import type { CatalogStore } from '../session/catalog-store.js'
import type { CursorAcpHostConfig } from '../settings.js'
import { canonicalHiddenModels, hiddenFamilies } from '../shared/model-groups.js'
import { PROVIDER_ID } from '../shared/rpc-contract.js'
import type { AccountsResult, QuotaSnapshot } from '../shared/rpc-contract.js'
import { createRouteFence } from './fence.js'
import { renderPanelHtml } from './panel.js'
import type { CursorAcpSettingsStore, CursorAcpStoredSettings } from './settings-store.js'

const PREFIX = '/plugins/dsh-cursor-acp'
const QUOTA_CACHE_MS = 120_000
const MAX_BODY_BYTES = 32 * 1024

export const CURSOR_ACP_ENDPOINTS = {
  status: `${PREFIX}/api/status`,
  usage: `${PREFIX}/api/usage`,
  models: `${PREFIX}/api/models`,
  accounts: `${PREFIX}/api/accounts`,
  settings: `${PREFIX}/api/settings`,
  modelsRefresh: `${PREFIX}/api/models/refresh`,
  accountsLogin: `${PREFIX}/api/accounts/login`,
  accountsCancel: `${PREFIX}/api/accounts/cancel`,
  accountsActivate: `${PREFIX}/api/accounts/activate`,
  accountsRemove: `${PREFIX}/api/accounts/remove`,
  usageRefresh: `${PREFIX}/api/usage/refresh`,
} as const

export interface CursorAcpRouteDeps {
  ctx: any
  config: CursorAcpHostConfig
  store: CursorAcpSettingsStore
  catalog: CatalogStore
  adapter: CursorAcpAdapter
  accounts: AccountsManager
  runtime: AcpRuntimePool
  findCli: () => ResolvedCursorCli | undefined
  fetchImpl: (input: string | URL, init?: RequestInit) => Promise<Response>
  cliRun: CliRun
  logger?: { info(message: string): void; warn(message: string, error?: unknown): void }
}

interface QuotaCacheEntry {
  quota?: QuotaSnapshot
  at?: number
  revision?: number
  inflight?: Promise<QuotaSnapshot>
  forced?: boolean
  seq: number
}

interface CliFacts {
  cliInstalled: boolean
  cliVersion?: string
  cliPath?: string
  buildStamp?: string
}

class HttpError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.name = 'HttpError'
    this.status = status
  }
}

type RouteHandler = (req: IncomingMessage, res: ServerResponse) => Promise<void> | void

export function registerCursorAcpRoutes(webCtx: any, deps: CursorAcpRouteDeps): () => void {
  const server = webCtx.get?.('webServer')
  if (server === undefined || typeof server.register !== 'function') return () => {}

  const fence = createRouteFence(deps.ctx)
  const quotaCache = new Map<string, QuotaCacheEntry>()
  let cachedCli: { command: string; facts: CliFacts } | undefined
  let cliProbe: { command: string; task: Promise<CliFacts> } | undefined
  const disposers: Array<() => void> = []

  const describeCli = async (): Promise<CliFacts> => {
    const cli = deps.findCli()
    if (!cli) return { cliInstalled: false }
    if (cachedCli?.command === cli.command) return cachedCli.facts
    if (cliProbe?.command === cli.command) return cliProbe.task
    const command = cli.command
    const stamp = cli.buildStamp
    const task = probeCursorVersion(deps.cliRun, cli)
      .catch(() => stamp)
      .then((version) => {
        const facts: CliFacts = {
          cliInstalled: true,
          ...(version ? { cliVersion: version } : {}),
          cliPath: command,
          ...(stamp ? { buildStamp: stamp } : {}),
        }
        if (deps.findCli()?.command === command) cachedCli = { command, facts }
        return facts
      })
      .finally(() => {
        if (cliProbe?.command === command) cliProbe = undefined
      })
    cliProbe = { command, task }
    return task
  }

  const effectiveSettings = (): CursorAcpStoredSettings => {
    const stored = deps.store.read()
    const config = deps.config
    return {
      hiddenModels: Array.isArray(stored.hiddenModels)
        ? [...stored.hiddenModels]
        : canonicalHiddenModels(config.hiddenModels),
      agentMode: stored.agentMode ?? config.agentMode ?? 'ask',
      attribution: stored.attribution ?? (config.attribution === 'on' || config.attribution === 'keep' ? config.attribution : 'off'),
      cliPath: stored.cliPath ?? config.cliPath ?? '',
      proxyUrl: stored.proxyUrl ?? config.proxyUrl ?? '',
      usageBaseUrl: stored.usageBaseUrl ?? config.usageBaseUrl ?? 'https://api2.cursor.sh',
      resumeSessions: stored.resumeSessions ?? config.resumeSessions ?? true,
      maxLiveRuntimes: stored.maxLiveRuntimes ?? config.maxLiveRuntimes ?? 4,
      idleRecycleMs: stored.idleRecycleMs ?? config.idleRecycleMs ?? 900_000,
      cancelGraceMs: stored.cancelGraceMs ?? config.cancelGraceMs ?? 15_000,
    }
  }

  const hiddenIds = (): string[] => canonicalHiddenModels(effectiveSettings().hiddenModels)

  const loadQuota = async (accountId: string | undefined, force: boolean): Promise<QuotaSnapshot> => {
    let account: ReturnType<AccountsManager['active']>
    try {
      account = (accountId ? deps.accounts.resolve(accountId) : undefined) ?? deps.accounts.active()
    } catch (error) {
      return quotaFailure(errorMessage(error))
    }
    const entry = quotaCache.get(account.id) ?? { seq: 0 }
    quotaCache.set(account.id, entry)
    const now = Date.now()
    if (
      !force
      && entry.quota
      && entry.revision === account.revision
      && typeof entry.at === 'number'
      && now - entry.at < QUOTA_CACHE_MS
    ) {
      return entry.quota
    }
    if (entry.inflight && (!force || entry.forced)) return entry.inflight

    entry.seq += 1
    const seq = entry.seq
    const slot: { run?: Promise<QuotaSnapshot> } = {}
    const run = (async (): Promise<QuotaSnapshot> => {
      try {
        const fresh = await fetchCursorQuota({
          fetchImpl: deps.fetchImpl,
          baseUrl: deps.config.usageBaseUrl,
          isolatedAccountDir: account.isolatedDir,
        })
        if (entry.seq === seq) {
          entry.quota = fresh
          entry.at = Date.now()
          entry.revision = account.revision
        }
        return fresh
      } catch (error) {
        const message = errorMessage(error)
        deps.logger?.warn?.(`cursor-acp: 额度查询异常（account=${account.id}）`, error)
        const failed = quotaFailure(message)
        if (entry.seq === seq) {
          entry.quota = failed
          entry.at = Date.now()
          entry.revision = account.revision
        }
        return failed
      } finally {
        if (entry.inflight === slot.run) {
          entry.inflight = undefined
          entry.forced = false
        }
      }
    })()
    slot.run = run
    entry.inflight = run
    entry.forced = force
    return run
  }

  const buildAccounts = async (message?: string): Promise<AccountsResult> => {
    const snap = deps.accounts.snapshot()
    const cli = await describeCli()
    return {
      accounts: snap.accounts,
      activeAccountId: snap.activeAccountId,
      auth: snap.auth,
      cliInstalled: cli.cliInstalled,
      ...(cli.cliVersion ? { cliVersion: cli.cliVersion } : {}),
      ...(cli.cliPath ? { cliPath: cli.cliPath } : {}),
      ...(message ? { message } : {}),
    }
  }

  const catalogCountOf = async (): Promise<number> => {
    try {
      return (await deps.catalog.listFamilies()).length
    } catch {
      return deps.catalog.size
    }
  }

  const activeFacts = (): { activeAccountId: string; ready: boolean } => {
    try {
      const active = deps.accounts.active()
      return { activeAccountId: active.id, ready: active.ready }
    } catch (error) {
      deps.logger?.warn?.('cursor-acp: 读取当前账号失败', error)
      return { activeAccountId: '', ready: false }
    }
  }

  const modelsPayload = async (): Promise<{
    status: 'ok'
    models: Array<{
      id: string
      name: string
      contextWindow?: number
      hidden: boolean
      /** 该家族在名册里真实存在的推理档位（可能只有 1 个）。 */
      efforts?: string[]
      fast?: boolean
    }>
    hiddenModels: string[]
    variantCount: number
  }> => {
    const families = await deps.catalog.listFamilies()
    const variantCount = deps.catalog.size
    const hiddenModels = hiddenIds()
    const hidden = hiddenFamilies(hiddenModels)
    return {
      status: 'ok',
      models: families.map((family) => {
        const parsed = [...new Set(
          family.variants
            .map((v) => /(?:^|[,[])\s*(?:reasoning_effort|reasoning|effort)\s*=\s*([A-Za-z][A-Za-z-]*)/i.exec(v.id)?.[1]?.toLowerCase())
            .filter((x): x is string => Boolean(x)),
        )]
        const efforts = family.efforts && family.efforts.length > 0 ? [...family.efforts] : parsed
        const familyHidden = hidden.has(family.id) || family.variants.some((v) => hidden.has(v.id))
        return {
          id: family.id,
          name: family.name,
          ...(family.contextWindow !== undefined ? { contextWindow: family.contextWindow } : {}),
          hidden: familyHidden,
          ...(efforts.length > 0 ? { efforts } : {}),
          ...(family.fast ? { fast: true } : {}),
        }
      }),
      hiddenModels,
      variantCount,
    }
  }

  const handlePage: RouteHandler = async (req, res) => {
    const url = requestUrl(req)
    const langParam = url.searchParams.get('lang')
    const embedded = url.searchParams.get('embed') === '1'
    const cli = deps.findCli()
    const active = activeFacts()
    const bootstrap = {
      lang: langParam === 'en' ? 'en' : ('zh' as const),
      embedded,
      endpoints: CURSOR_ACP_ENDPOINTS,
      providerId: PROVIDER_ID,
      settings: deps.store.read(),
      effective: effectiveSettings(),
      cliInstalled: cli !== undefined,
      activeAccountId: active.activeAccountId,
      ready: active.ready,
      agentMode: deps.config.agentMode ?? '',
      catalogCount: await catalogCountOf(),
    }
    sendHtml(res, renderPanelHtml(bootstrap))
  }

  const handleStatus: RouteHandler = async (_req, res) => {
    const cli = await describeCli()
    const active = activeFacts()
    sendJson(res, 200, {
      ok: true,
      providerId: PROVIDER_ID,
      cliInstalled: cli.cliInstalled,
      ...(cli.cliVersion ? { cliVersion: cli.cliVersion } : {}),
      ...(cli.cliPath ? { cliPath: cli.cliPath } : {}),
      ...(cli.buildStamp ? { buildStamp: cli.buildStamp } : {}),
      activeAccountId: active.activeAccountId,
      ready: active.ready,
      catalogCount: await catalogCountOf(),
      agentMode: deps.config.agentMode ?? '',
      settings: deps.store.read(),
      effective: effectiveSettings(),
    })
  }

  const handleUsage: RouteHandler = async (req, res) => {
    const url = requestUrl(req)
    const accountId = url.searchParams.get('accountId')?.trim() || undefined
    const force = url.searchParams.get('force') === '1'
    sendJson(res, 200, await loadQuota(accountId, force))
  }

  const handleModels: RouteHandler = async (_req, res) => {
    try {
      sendJson(res, 200, await modelsPayload())
    } catch (error) {
      sendJson(res, 200, {
        status: 'error',
        models: [],
        hiddenModels: hiddenIds(),
        message: errorMessage(error),
      })
    }
  }

  const handleAccounts: RouteHandler = async (_req, res) => {
    await deps.accounts.refreshStatus()
    sendJson(res, 200, await buildAccounts())
  }

  const handleSettings: RouteHandler = async (req, res) => {
    const body = await readBody(req)
    const settings = deps.store.write(body as Partial<CursorAcpStoredSettings>)
    if (hasOwn(body, 'hiddenModels')) {
      try { deps.ctx.emit('llm/models-updated', PROVIDER_ID) }
      catch (error) { deps.logger?.warn?.('cursor-acp: 通知模型目录变更失败', error) }
    }
    if (
      hasOwn(body, 'proxyUrl')
      || hasOwn(body, 'cliPath')
      || hasOwn(body, 'agentMode')
      || hasOwn(body, 'attribution')
      || hasOwn(body, 'maxLiveRuntimes')
    ) {
      void deps.runtime.retireAll('settings')
    }
    sendJson(res, 200, { ok: true, settings, effective: effectiveSettings() })
  }

  const handleModelsRefresh: RouteHandler = async (_req, res) => {
    try {
      await deps.adapter.discoverModels()
      sendJson(res, 200, await modelsPayload())
    } catch (error) {
      sendJson(res, 200, {
        status: 'error',
        models: [],
        hiddenModels: hiddenIds(),
        message: errorMessage(error),
      })
    }
  }

  const handleLogin: RouteHandler = async (req, res) => {
    const body = await readBody(req)
    const mode = body.mode
    if (mode !== 'add' && mode !== 'relogin') {
      sendJson(res, 400, { ok: false, error: 'mode must be add or relogin' })
      return
    }
    const id = typeof body.id === 'string' && body.id.trim() ? body.id.trim() : undefined
    const alias = typeof body.alias === 'string' ? body.alias.trim() : undefined
    try {
      await deps.accounts.startLogin({
        mode,
        ...(id ? { id } : {}),
        ...(alias ? { alias } : {}),
      })
    } catch (error) {
      sendJson(res, 400, { ok: false, error: errorMessage(error) })
      return
    }
    sendJson(res, 200, await buildAccounts())
  }

  const handleCancel: RouteHandler = async (_req, res) => {
    deps.accounts.cancelLogin()
    sendJson(res, 200, await buildAccounts())
  }

  const handleActivate: RouteHandler = async (req, res) => {
    const body = await readBody(req)
    const id = typeof body.id === 'string' ? body.id.trim() : ''
    if (!id) {
      sendJson(res, 400, { ok: false, error: 'id is required' })
      return
    }
    try { deps.accounts.activate(id) }
    catch (error) {
      sendJson(res, 400, { ok: false, error: errorMessage(error) })
      return
    }
    sendJson(res, 200, await buildAccounts())
  }

  const handleRemove: RouteHandler = async (req, res) => {
    const body = await readBody(req)
    const id = typeof body.id === 'string' ? body.id.trim() : ''
    if (!id) {
      sendJson(res, 400, { ok: false, error: 'id is required' })
      return
    }
    try { await deps.accounts.remove(id) }
    catch (error) {
      sendJson(res, 400, { ok: false, error: errorMessage(error) })
      return
    }
    quotaCache.delete(id)
    sendJson(res, 200, await buildAccounts())
  }

  const handleUsageRefresh: RouteHandler = async (req, res) => {
    const body = await readBody(req)
    const accountId = typeof body.accountId === 'string' ? body.accountId.trim() : undefined
    sendJson(res, 200, await loadQuota(accountId || undefined, true))
  }

  const mount = (method: 'GET' | 'POST', path: string, handler: RouteHandler): void => {
    try {
      const dispose = server.register({
        kind: 'exact',
        path,
        handler: (req: IncomingMessage, res: ServerResponse) => {
          if (fence(req, res) !== true) return undefined
          return (async () => {
            try {
              const actual = String(req.method ?? 'GET').toUpperCase()
              if (actual !== method) {
                sendJson(res, 405, { ok: false, error: `method ${actual} is not supported` })
                return
              }
              await handler(req, res)
            } catch (error) {
              const status = error instanceof HttpError ? error.status : 500
              deps.logger?.warn?.(`cursor-acp: ${path} failed`, error)
              try {
                if (res.headersSent) res.end()
                else sendJson(res, status, { ok: false, error: errorMessage(error) })
              } catch {
                // 连接已经断开。
              }
            }
          })()
        },
      })
      if (typeof dispose === 'function') disposers.push(dispose as () => void)
    } catch (error) {
      deps.logger?.warn?.(`cursor-acp: route ${path} unavailable`, error)
    }
  }

  mount('GET', `${PREFIX}/`, handlePage)
  mount('GET', PREFIX, handlePage)
  mount('GET', CURSOR_ACP_ENDPOINTS.status, handleStatus)
  mount('GET', CURSOR_ACP_ENDPOINTS.usage, handleUsage)
  mount('GET', CURSOR_ACP_ENDPOINTS.models, handleModels)
  mount('GET', CURSOR_ACP_ENDPOINTS.accounts, handleAccounts)
  mount('POST', CURSOR_ACP_ENDPOINTS.settings, handleSettings)
  mount('POST', CURSOR_ACP_ENDPOINTS.modelsRefresh, handleModelsRefresh)
  mount('POST', CURSOR_ACP_ENDPOINTS.accountsLogin, handleLogin)
  mount('POST', CURSOR_ACP_ENDPOINTS.accountsCancel, handleCancel)
  mount('POST', CURSOR_ACP_ENDPOINTS.accountsActivate, handleActivate)
  mount('POST', CURSOR_ACP_ENDPOINTS.accountsRemove, handleRemove)
  mount('POST', CURSOR_ACP_ENDPOINTS.usageRefresh, handleUsageRefresh)

  deps.logger?.info?.(`cursor-acp: serving ${disposers.length} HTTP route(s)`)

  let released = false
  return () => {
    if (released) return
    released = true
    for (const dispose of disposers) {
      try { dispose() }
      catch (error) { deps.logger?.warn?.('cursor-acp: releasing an HTTP route failed', error) }
    }
  }
}

function quotaFailure(message: string): QuotaSnapshot {
  return {
    status: 'error',
    updatedAt: new Date().toISOString(),
    groups: [],
    error: { code: 'request-failed', message },
  }
}

function errorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error)
  return redactSensitiveText(raw)
}

function hasOwn(body: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(body, key)
}

function requestUrl(req: IncomingMessage): URL {
  const raw = typeof req.url === 'string' && req.url.length > 0 ? req.url : '/'
  try { return new URL(raw, 'http://localhost') }
  catch { return new URL('http://localhost/') }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function toBuffer(chunk: unknown): Buffer {
  if (Buffer.isBuffer(chunk)) return chunk
  if (typeof chunk === 'string') return Buffer.from(chunk)
  if (chunk instanceof Uint8Array) return Buffer.from(chunk)
  return Buffer.from(String(chunk))
}

function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    let settled = false
    const fail = (error: Error): void => {
      if (settled) return
      settled = true
      reject(error)
    }
    const done = (value: Record<string, unknown>): void => {
      if (settled) return
      settled = true
      resolve(value)
    }
    req.on('data', (chunk: unknown) => {
      const buf = toBuffer(chunk)
      size += buf.length
      if (size > MAX_BODY_BYTES) {
        fail(new HttpError(413, 'request body exceeds 32KB'))
        req.destroy()
        return
      }
      chunks.push(buf)
    })
    req.on('error', (error: Error) => fail(error))
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim()
      if (!text) {
        done({})
        return
      }
      try {
        const parsed: unknown = JSON.parse(text)
        if (!isRecord(parsed)) {
          fail(new HttpError(400, 'JSON body must be an object'))
          return
        }
        done(parsed)
      } catch {
        fail(new HttpError(400, 'body is not JSON'))
      }
    })
  })
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload, null, 2)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(body)
}

function sendHtml(res: ServerResponse, html: string): void {
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(html)
}
