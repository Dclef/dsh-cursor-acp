/**
 * 出网代理发现与受管 undici fetch 构造。
 *
 * 优先级：显式配置 `proxyUrl` → 环境变量（HTTPS_PROXY / HTTP_PROXY / ALL_PROXY）→
 * Windows 注册表 Internet Settings（仅按需读取一次并缓存）。
 * 明确要求 `127.0.0.1` / `localhost` / `::1` 始终直连，避免私有 loopback MCP 桥误走代理。
 */
import { execFile } from 'node:child_process'
import { Agent, ProxyAgent, fetch as undiciFetch } from 'undici'

export class ProxyConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ProxyConfigError'
  }
}

export interface ProxySettings {
  url: string
  noProxy: string
}

const PROXY_ENV_KEYS = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy'] as const
const NO_PROXY_ENV_KEYS = ['NO_PROXY', 'no_proxy'] as const
const LOOPBACK_BYPASS = ['127.0.0.1', 'localhost', '::1'] as const
const REGISTRY_PATH = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'

let cachedRegistryProxy: string | null | undefined

export function mergeNoProxy(existing?: string): string {
  const parts = new Set<string>(LOOPBACK_BYPASS)
  if (existing) {
    for (const raw of existing.split(/[,;]/)) {
      const trimmed = raw.trim()
      if (trimmed) parts.add(trimmed)
    }
  }
  return [...parts].join(',')
}

export function normalizeProxyUrl(raw: string): string {
  let text = raw.trim()
  if (!text) return ''
  if (text.includes('=') && !text.includes('://')) {
    const entries = new Map<string, string>()
    for (const part of text.split(';')) {
      const idx = part.indexOf('=')
      if (idx === -1) continue
      entries.set(part.slice(0, idx).trim().toLowerCase(), part.slice(idx + 1).trim())
    }
    text = entries.get('https') ?? entries.get('http') ?? [...entries.values()][0] ?? ''
    if (!text) return ''
  }
  if (!text.includes('://')) text = `http://${text}`
  let parsed: URL
  try {
    parsed = new URL(text)
  } catch {
    throw new ProxyConfigError(`无效的代理地址：${raw}`)
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new ProxyConfigError(`仅支持 http:// 或 https:// 代理协议（收到 ${parsed.protocol}）`)
  }
  if (!parsed.hostname) {
    throw new ProxyConfigError(`代理地址缺少主机名：${raw}`)
  }
  return parsed.toString()
}

export function resolveEnvProxy(env: Readonly<Record<string, string | undefined>> = process.env): ProxySettings | undefined {
  const noProxyRaw = NO_PROXY_ENV_KEYS.map((key) => env[key]).find((v) => typeof v === 'string' && v.trim().length > 0)
  for (const key of PROXY_ENV_KEYS) {
    const raw = env[key]?.trim()
    if (!raw) continue
    try {
      const url = normalizeProxyUrl(raw)
      if (url) return { url, noProxy: mergeNoProxy(noProxyRaw) }
    } catch {
      continue
    }
  }
  return undefined
}

function queryWinRegistry(timeoutMs = 3000): Promise<string | undefined> {
  return new Promise((resolve) => {
    try {
      execFile('reg.exe', ['query', REGISTRY_PATH], { timeout: timeoutMs, windowsHide: true }, (error, stdout) => {
        resolve(error ? undefined : String(stdout))
      })
    } catch {
      resolve(undefined)
    }
  })
}

export async function readSystemProxyUrl(
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform,
): Promise<string | undefined> {
  const fromEnv = resolveEnvProxy(env)
  if (fromEnv) return fromEnv.url
  if (platform !== 'win32') return undefined
  if (cachedRegistryProxy !== undefined) return cachedRegistryProxy ?? undefined
  const text = await queryWinRegistry()
  if (!text) {
    cachedRegistryProxy = null
    return undefined
  }
  const enabledMatch = /^\s*ProxyEnable\s+REG_\w+\s+(.*)$/im.exec(text)
  const enabledVal = enabledMatch?.[1]?.trim()
  if (enabledVal !== '0x1' && enabledVal !== '1') {
    cachedRegistryProxy = null
    return undefined
  }
  const serverMatch = /^\s*ProxyServer\s+REG_\w+\s+(.*)$/im.exec(text)
  const serverVal = serverMatch?.[1]?.trim()
  if (!serverVal) {
    cachedRegistryProxy = null
    return undefined
  }
  try {
    const normalized = normalizeProxyUrl(serverVal)
    cachedRegistryProxy = normalized || null
    return normalized || undefined
  } catch {
    cachedRegistryProxy = null
    return undefined
  }
}

export function resolveProxy(
  explicit?: { url?: string },
  env: Readonly<Record<string, string | undefined>> = process.env,
): ProxySettings | undefined {
  const noProxyRaw = NO_PROXY_ENV_KEYS.map((key) => env[key]).find((v) => typeof v === 'string' && v.trim().length > 0)
  const explicitUrl = explicit?.url?.trim() ?? ''
  if (explicitUrl) {
    if (explicitUrl.toLowerCase() === 'direct' || explicitUrl.toLowerCase() === 'none') return undefined
    return { url: normalizeProxyUrl(explicitUrl), noProxy: mergeNoProxy(noProxyRaw) }
  }
  return resolveEnvProxy(env)
}

export interface LiveProxiedFetch {
  (input: string | URL, init?: RequestInit): Promise<Response>
  close(): Promise<void>
}

export function createLiveProxiedFetch(readProxyUrl: () => string | undefined): LiveProxiedFetch {
  let currentKey = ''
  let dispatcher: Agent | ProxyAgent | undefined
  const retired: Array<Agent | ProxyAgent> = []

  const getDispatcher = async (): Promise<Agent | ProxyAgent> => {
    const explicit = readProxyUrl()?.trim() ?? ''
    let proxyUrl: string | undefined
    if (explicit) {
      if (explicit.toLowerCase() !== 'direct' && explicit.toLowerCase() !== 'none') {
        proxyUrl = normalizeProxyUrl(explicit)
      }
    } else {
      proxyUrl = await readSystemProxyUrl()
    }
    const nextKey = proxyUrl ?? '__direct__'
    if (!dispatcher || nextKey !== currentKey) {
      if (dispatcher) retired.push(dispatcher)
      dispatcher = proxyUrl ? new ProxyAgent(proxyUrl) : new Agent()
      currentKey = nextKey
    }
    return dispatcher
  }

  const fn = (async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const active = await getDispatcher()
    const res = await undiciFetch(input, {
      ...(init as Record<string, unknown>),
      dispatcher: active,
    } as Parameters<typeof undiciFetch>[1])
    return res as unknown as Response
  }) as LiveProxiedFetch

  fn.close = async () => {
    const targets = [...retired, ...(dispatcher ? [dispatcher] : [])]
    retired.length = 0
    dispatcher = undefined
    currentKey = ''
    await Promise.allSettled(targets.map((d) => d.close()))
  }

  return fn
}
