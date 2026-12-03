/**
 * Cursor CLI 只读状态探针、凭据读取与官方 Dashboard 周期额度查询。
 *
 * - 登录态探测：`agent status`（只读、零模型消耗）；
 * - 额度读取：`POST https://api2.cursor.sh/aiserver.v1.DashboardService/GetCurrentPeriodUsage`
 *   （只读，复用本机 Cursor CLI 凭据：Windows DPAPI / auth.json、macOS Keychain / auth.json、Linux auth.json）；
 * - 凭据只在内存中使用，绝不写入日志、状态文件或返回给 Web Client。
 */
import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { homedir as osHomedir } from 'node:os'
import { join } from 'node:path'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import type { QuotaBucket, QuotaGroup, QuotaSnapshot } from '../shared/rpc-contract.js'
import { buildCursorArgv } from './binary.js'
import type { ResolvedCursorCli } from './binary.js'
import { buildCursorSubprocessEnv } from './process-env.js'
import type { ProxySettings } from './proxy.js'
import { redactSensitiveText } from './redact.js'

export const DEFAULT_USAGE_BASE_URL = 'https://api2.cursor.sh'
export const USAGE_RPC_PATH = '/aiserver.v1.DashboardService/GetCurrentPeriodUsage'
export const QUOTA_CACHE_MS = 120_000

const KEYCHAIN_ACCOUNT = 'cursor-user'
const KEYCHAIN_ACCESS_TOKEN_SERVICE = 'cursor-access-token'

const DPAPI_READ_COMMAND = Buffer.from(`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$blob = [Convert]::FromBase64String([Console]::In.ReadToEnd())
$plain = [Security.Cryptography.ProtectedData]::Unprotect($blob, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)
try {
    $auth = ConvertFrom-Json -InputObject ([Text.Encoding]::UTF8.GetString($plain))
    if ($auth.accessToken) { [Console]::Out.Write($auth.accessToken) }
} finally {
    [Array]::Clear($plain, 0, $plain.Length)
}
`, 'utf16le').toString('base64')

export type CliRun = (options: {
  argv: string[]
  cwd: string
  env: NodeJS.ProcessEnv
  timeoutMs: number
  signal?: AbortSignal
}) => Promise<{ exitCode: number | null; stdout: string; stderr: string }>

export function createSubprocessCliRun(subprocess: SubprocessRuntime): CliRun {
  return async ({ argv, cwd, env, timeoutMs, signal }) => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error(`CLI 命令超时（${timeoutMs}ms）`)), timeoutMs)
    const onParentAbort = () => controller.abort(signal?.reason ?? new Error('已取消'))
    if (signal) {
      if (signal.aborted) {
        clearTimeout(timer)
        throw new Error('CLI 命令已取消')
      }
      signal.addEventListener('abort', onParentAbort, { once: true })
    }
    try {
      const handle = subprocess.spawn({
        argv,
        cwd,
        env,
        stdio: { stdin: 'ignore', stdout: { maxBytes: 128 * 1024 }, stderr: { maxBytes: 64 * 1024 } },
        graceMs: 3_000,
        signal: controller.signal,
      })
      const outcome = await handle.done
      const stdout = handle.collected.stdout?.readFrom(0).text ?? ''
      const stderr = handle.collected.stderr?.readFrom(0).text ?? ''
      return { exitCode: outcome.exitCode, stdout, stderr }
    } finally {
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onParentAbort)
    }
  }
}

export interface CursorStatusInfo {
  loggedIn: boolean
  email?: string
  raw: string
}

export function parseCursorStatusOutput(stdout: string, stderr: string): CursorStatusInfo {
  const combined = `${stdout}\n${stderr}`.trim()
  if (/not\s+logged\s+in|not\s+authenticated|unauthenticated/i.test(combined)) {
    return { loggedIn: false, raw: combined }
  }
  const emailMatch = /\b([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/.exec(combined)
  const loggedIn = /logged\s+in|authenticated/i.test(combined) || emailMatch !== null
  return {
    loggedIn,
    ...(emailMatch ? { email: emailMatch[1] } : {}),
    raw: combined,
  }
}

export async function probeCursorStatus(
  cliRun: CliRun,
  cli: ResolvedCursorCli,
  options: { isolatedAccountDir?: string; proxy?: ProxySettings; signal?: AbortSignal } = {},
): Promise<CursorStatusInfo> {
  const env = buildCursorSubprocessEnv({
    isolatedAccountDir: options.isolatedAccountDir,
    proxy: options.proxy,
  })
  const res = await cliRun({
    argv: buildCursorArgv(cli, ['status']),
    cwd: options.isolatedAccountDir ?? process.cwd(),
    env,
    timeoutMs: 12_000,
    signal: options.signal,
  })
  return parseCursorStatusOutput(res.stdout, res.stderr)
}

export async function probeCursorVersion(
  cliRun: CliRun,
  cli: ResolvedCursorCli,
  signal?: AbortSignal,
): Promise<string | undefined> {
  try {
    const res = await cliRun({
      argv: buildCursorArgv(cli, ['--version']),
      cwd: process.cwd(),
      env: buildCursorSubprocessEnv({}),
      timeoutMs: 8_000,
      signal,
    })
    const line = `${res.stdout}\n${res.stderr}`.trim().split(/\r?\n/)[0]?.trim()
    return line || cli.buildStamp
  } catch {
    return cli.buildStamp
  }
}

export function authFileCandidates(env: Readonly<Record<string, string | undefined>> = process.env): string[] {
  const paths: string[] = []
  const add = (value: string) => {
    if (value && !paths.includes(value)) paths.push(value)
  }
  const appData = env.APPDATA?.trim() ?? ''
  if (appData) add(join(appData, 'Cursor', 'auth.json'))
  const xdg = env.XDG_CONFIG_HOME?.trim() ?? ''
  if (xdg) add(join(xdg, 'cursor', 'auth.json'))
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || osHomedir()
  add(join(home, '.cursor', 'auth.json'))
  add(join(home, '.config', 'cursor', 'auth.json'))
  add(join(home, '.config', 'Cursor', 'auth.json'))
  return paths
}

function readDpapiToken(dpapiPath: string, timeoutMs = 5_000): Promise<string | undefined> {
  return readFile(dpapiPath, 'utf8').then((raw) => new Promise<string | undefined>((resolve) => {
    // `auth.dpapi` 是 `{"version":1,"dpapi":"<base64 blob>"}`，
    // 只能把内层 blob 交给 PowerShell 解密，不能把整段 JSON 当 base64。
    let blob: string | undefined
    try {
      const parsed = JSON.parse(raw.replace(/^\uFEFF/, '')) as { dpapi?: unknown }
      if (typeof parsed.dpapi === 'string') blob = parsed.dpapi
    } catch {
      // 兼容极旧版本：文件本身就是裸 base64 文本
      blob = raw.trim() || undefined
    }
    if (!blob || !/^[A-Za-z0-9+/]+={0,2}$/.test(blob) || blob.length % 4 !== 0) {
      resolve(undefined)
      return
    }
    const child = execFile(
      'powershell.exe',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', DPAPI_READ_COMMAND],
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 64 * 1024 },
      (error, stdout) => {
        if (error) { resolve(undefined); return }
        const token = String(stdout).trim()
        resolve(token || undefined)
      },
    )
    child.stdin?.on('error', () => undefined)
    child.stdin?.end(blob, 'utf8')
  })).catch(() => undefined)
}

function readKeychainToken(timeoutMs = 5_000): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(
      '/usr/bin/security',
      ['find-generic-password', '-a', KEYCHAIN_ACCOUNT, '-s', KEYCHAIN_ACCESS_TOKEN_SERVICE, '-g'],
      { timeout: timeoutMs, windowsHide: true },
      (error, stdout, stderr) => {
        if (error) { resolve(undefined); return }
        const text = `${stdout ?? ''}\n${stderr ?? ''}`
        const hex = /^password: 0x([0-9a-fA-F]+)$/m.exec(text)
        if (hex) {
          resolve(Buffer.from(hex[1]!, 'hex').toString('utf8') || undefined)
          return
        }
        const quoted = /^password: "(.*)"$/m.exec(text)
        if (quoted) {
          resolve(quoted[1]!.replace(/\\"/g, '"') || undefined)
          return
        }
        resolve(undefined)
      },
    )
  })
}

export async function readCursorAccessToken(options: {
  isolatedAccountDir?: string
  env?: Readonly<Record<string, string | undefined>>
  platform?: NodeJS.Platform
} = {}): Promise<{ ok: true; token: string } | { ok: false; message: string }> {
  const platform = options.platform ?? process.platform
  const env = options.isolatedAccountDir
    ? buildCursorSubprocessEnv({ isolatedAccountDir: options.isolatedAccountDir, parent: options.env })
    : (options.env ?? process.env)

  if (!options.isolatedAccountDir) {
    const explicit = env.CURSOR_AUTH_TOKEN?.trim()
    if (explicit) return { ok: true, token: explicit }
  }

  const store = (env.AGENT_CLI_CREDENTIAL_STORE ?? '').trim().toLowerCase()
  if (store === 'memory') {
    return { ok: false, message: '当前 Cursor CLI 配置为内存凭据模式（AGENT_CLI_CREDENTIAL_STORE=memory），无法读取额度令牌' }
  }

  if (platform === 'darwin' && !options.isolatedAccountDir && store !== 'file') {
    const fromKeychain = await readKeychainToken()
    if (fromKeychain) return { ok: true, token: fromKeychain }
  }

  if (platform === 'win32' && !options.isolatedAccountDir && env.APPDATA?.trim()) {
    const dpapiPath = join(env.APPDATA.trim(), 'Cursor', 'auth.dpapi')
    const fromDpapi = await readDpapiToken(dpapiPath)
    if (fromDpapi) return { ok: true, token: fromDpapi }
  }

  for (const filePath of authFileCandidates(env)) {
    try {
      const raw = await readFile(filePath, 'utf8')
      const parsed = JSON.parse(raw) as { accessToken?: unknown }
      if (typeof parsed.accessToken === 'string' && parsed.accessToken.trim().length > 0) {
        return { ok: true, token: parsed.accessToken.trim() }
      }
    } catch {
      continue
    }
  }

  return {
    ok: false,
    message: options.isolatedAccountDir
      ? '该隔离账号尚未完成登录（未找到 auth.json），请点击「重新登录」完成授权'
      : '未找到本机 Cursor 登录凭据，请先执行 agent login 或在设置页新增隔离账号',
  }
}

function finiteNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

function formatDollars(cents: number | undefined): string | undefined {
  if (cents === undefined) return undefined
  return `$${(cents / 100).toFixed(2)}`
}

function parseCycleResetIso(raw: unknown): string | undefined {
  const num = finiteNumber(raw)
  if (num !== undefined && num > 0) {
    const ms = num > 1e12 ? num : num * 1000
    const date = new Date(ms)
    if (Number.isFinite(date.getTime())) return date.toISOString()
  }
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const ts = Date.parse(raw)
    if (Number.isFinite(ts)) return new Date(ts).toISOString()
  }
  return undefined
}

/** 将 Cursor `GetCurrentPeriodUsage` 响应归一化为统一的 `QuotaSnapshot`。 */
export function normalizeCursorUsageToQuota(raw: unknown, now = new Date()): QuotaSnapshot {
  const updatedAt = now.toISOString()
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      status: 'error',
      updatedAt,
      groups: [],
      error: { code: 'bad-response', message: 'Cursor 额度接口返回了非 JSON 对象结构' },
    }
  }
  const obj = raw as Record<string, unknown>
  const plan = (obj.planUsage && typeof obj.planUsage === 'object' ? obj.planUsage : {}) as Record<string, unknown>
  const spendLimit = (obj.spendLimitUsage && typeof obj.spendLimitUsage === 'object' ? obj.spendLimitUsage : {}) as Record<string, unknown>
  const billingCycleEnd = parseCycleResetIso(obj.billingCycleEnd)
  const autoModels = Array.isArray(obj.autoBucketModels)
    ? obj.autoBucketModels.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : []

  const groups: QuotaGroup[] = []

  const makeBucket = (
    name: string,
    usedPctRaw: unknown,
    spendCentsRaw: unknown,
    limitCentsRaw: unknown,
  ): QuotaBucket | undefined => {
    const spendCents = finiteNumber(spendCentsRaw)
    const limitCents = finiteNumber(limitCentsRaw)
    let usedPct = finiteNumber(usedPctRaw)
    if (usedPct === undefined && spendCents !== undefined && limitCents !== undefined && limitCents > 0) {
      usedPct = (spendCents / limitCents) * 100
    }
    if (usedPct === undefined && spendCents === undefined && limitCents === undefined) return undefined
    const clampedUsed = usedPct === undefined ? undefined : Math.max(0, Math.min(100, usedPct))
    const remainingPct = clampedUsed === undefined ? undefined : Math.max(0, Math.min(100, 100 - clampedUsed))
    const spendText = formatDollars(spendCents)
    const limitText = formatDollars(limitCents)
    const description = spendText && limitText
      ? `${spendText} / ${limitText}`
      : spendText
        ? `已用 ${spendText}`
        : undefined
    return {
      name,
      window: 'cycle',
      ...(description ? { description } : {}),
      ...(clampedUsed !== undefined ? { usedPct: clampedUsed } : {}),
      ...(remainingPct !== undefined ? { remainingPct, remainingFraction: remainingPct / 100 } : {}),
      ...(billingCycleEnd ? { resetTime: billingCycleEnd } : {}),
      disabled: false,
    }
  }

  const totalBucket = makeBucket('套餐总额度', plan.totalPercentUsed, plan.totalSpend, plan.limit)
  if (totalBucket) {
    groups.push({
      id: 'total',
      name: '套餐总额度',
      buckets: [totalBucket],
    })
  }

  const apiBucket = makeBucket('Named / API 池', plan.apiPercentUsed, plan.apiSpend, plan.apiLimit)
  if (apiBucket) {
    groups.push({
      id: 'api',
      name: 'Named / API 模型池',
      buckets: [apiBucket],
    })
  }

  const autoBucket = makeBucket('Auto 池', plan.autoPercentUsed, plan.autoSpend, plan.autoLimit)
  if (autoBucket) {
    groups.push({
      id: 'auto',
      name: 'Auto 模型池',
      ...(autoModels.length > 0 ? { models: ['default', 'auto', ...autoModels] } : { models: ['default', 'auto'] }),
      buckets: [autoBucket],
    })
  }

  const onDemandBucket = makeBucket(
    '按量上限',
    undefined,
    spendLimit.individualUsed ?? spendLimit.overallUsed,
    spendLimit.individualLimit ?? spendLimit.overallLimit,
  )
  if (onDemandBucket) {
    groups.push({
      id: 'spend-limit',
      name: '按量支出上限',
      buckets: [onDemandBucket],
    })
  }

  const displayMessage = typeof obj.displayMessage === 'string' && obj.displayMessage.trim()
    ? obj.displayMessage.trim()
    : undefined

  // 本期消费构成：totalSpend / includedSpend（套餐内）/ bonusSpend（赠送）/ limit
  const totalSpendCents = finiteNumber(plan.totalSpend)
  const includedSpendCents = finiteNumber(plan.includedSpend)
  const bonusSpendCents = finiteNumber(plan.bonusSpend)
  const planLimitCents = finiteNumber(plan.limit)
  const hasSpend = totalSpendCents !== undefined || includedSpendCents !== undefined || bonusSpendCents !== undefined
  const spend = hasSpend
    ? {
        ...(totalSpendCents !== undefined ? { totalCents: Math.round(totalSpendCents) } : {}),
        ...(includedSpendCents !== undefined ? { includedCents: Math.round(includedSpendCents) } : {}),
        ...(bonusSpendCents !== undefined ? { bonusCents: Math.round(bonusSpendCents) } : {}),
        ...(planLimitCents !== undefined ? { limitCents: Math.round(planLimitCents) } : {}),
      }
    : undefined

  return {
    status: 'ok',
    updatedAt,
    plan: obj.enabled === true ? 'Cursor Plan' : undefined,
    ...(billingCycleEnd ? { billingCycleEnd } : {}),
    ...(displayMessage ? { displayMessage } : {}),
    ...(spend ? { spend } : {}),
    groups,
  }
}

export async function fetchCursorQuota(options: {
  fetchImpl: (input: string | URL, init?: RequestInit) => Promise<Response>
  baseUrl?: string
  isolatedAccountDir?: string
  env?: Readonly<Record<string, string | undefined>>
  signal?: AbortSignal
}): Promise<QuotaSnapshot> {
  const updatedAt = new Date().toISOString()
  const auth = await readCursorAccessToken({
    isolatedAccountDir: options.isolatedAccountDir,
    env: options.env,
  })
  if (!auth.ok) {
    return {
      status: 'error',
      updatedAt,
      groups: [],
      error: { code: 'token-missing', message: auth.message },
    }
  }

  const baseUrl = (options.baseUrl?.trim() || DEFAULT_USAGE_BASE_URL).replace(/\/+$/, '')
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('查询 Cursor 额度超时（15s）')), 15_000)
  const onParentAbort = () => controller.abort(options.signal?.reason)
  options.signal?.addEventListener('abort', onParentAbort, { once: true })

  try {
    const response = await options.fetchImpl(`${baseUrl}${USAGE_RPC_PATH}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${auth.token}`,
        'content-type': 'application/json',
        'connect-protocol-version': '1',
        accept: 'application/json',
      },
      body: '{}',
      signal: controller.signal,
    })
    const text = await response.text()
    if (!response.ok) {
      return {
        status: 'error',
        updatedAt: new Date().toISOString(),
        groups: [],
        error: {
          code: 'request-failed',
          message: `Cursor 额度接口返回 HTTP ${response.status}：${redactSensitiveText(text.slice(0, 200))}`,
        },
      }
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      return {
        status: 'error',
        updatedAt: new Date().toISOString(),
        groups: [],
        error: { code: 'bad-response', message: 'Cursor 额度接口返回了无法解析的 JSON' },
      }
    }
    return normalizeCursorUsageToQuota(parsed)
  } catch (error) {
    return {
      status: 'error',
      updatedAt: new Date().toISOString(),
      groups: [],
      error: {
        code: 'request-failed',
        message: redactSensitiveText(error instanceof Error ? error.message : String(error)),
      },
    }
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', onParentAbort)
  }
}
