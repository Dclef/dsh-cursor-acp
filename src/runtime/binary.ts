/**
 * Cursor CLI 二进制解析与运行时隔离目录管理。
 *
 * 复用 Windows 实测经验：`ctx.subprocess.spawn` 不走 shell，Windows 下必须解包
 * `agent.cmd` / 安装根目录到内嵌的 `node.exe` + `index.js`（绝不能直接 spawn `.cmd`）。
 */
import { createHash } from 'node:crypto'
import { existsSync, readdirSync } from 'node:fs'
import type { Dirent } from 'node:fs'
import { mkdir, rm } from 'node:fs/promises'
import { homedir as osHomedir, tmpdir } from 'node:os'
import { basename, delimiter, dirname, join, resolve } from 'node:path'

export const CACHE_SUBPATH = ['cache', 'cursor-acp'] as const

export const CURSOR_BINARY_ERROR = {
  BINARY_MISSING: 'CURSOR_BINARY_MISSING',
} as const

export class CursorBinaryError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options)
    this.name = 'CursorBinaryError'
  }
}

export interface ResolvedCursorCli {
  /** 可直接传给 subprocess.spawn 的可执行文件（Windows 下为内嵌 `node.exe` 或 `.exe`）。 */
  command: string
  /** Windows 官方捆绑版需要作为 argv[1] 传入的 `index.js`。 */
  entry?: string
  /** 解析来源。 */
  source: 'config' | 'path' | 'path-cmd' | 'localappdata' | 'home-local'
  /** 从 `versions/<stamp>` 提取的构建号（若存在）。 */
  buildStamp?: string
}

const VERSION_DIR_RE = /^\d{4}\.\d{1,2}\.\d{1,2}(-\d{2}-\d{2}-\d{2})?-[a-f0-9]+$/

export function isSpawnableTarget(candidate: string, platform: NodeJS.Platform = process.platform): boolean {
  if (!existsSync(candidate)) return false
  if (platform === 'win32') return candidate.toLowerCase().endsWith('.exe')
  return true
}

export function versionSortKey(name: string): number {
  const datePart = name.split('-')[0] ?? ''
  const parts = datePart.split('.')
  if (parts.length !== 3) return 0
  const year = parts[0] ?? ''
  const month = (parts[1] ?? '').padStart(2, '0')
  const day = (parts[2] ?? '').padStart(2, '0')
  const value = Number(`${year}${month}${day}`)
  return Number.isFinite(value) ? value : 0
}

export function buildStampOf(command: string): string | undefined {
  if (!command) return undefined
  const parent = dirname(command)
  const grandparent = dirname(parent)
  if (basename(grandparent) !== 'versions') return undefined
  const stamp = basename(parent)
  return VERSION_DIR_RE.test(stamp) ? stamp : undefined
}

export function resolveNodeAgentBundle(
  root: string,
  platform: NodeJS.Platform = process.platform,
): { command: string; entry: string } | undefined {
  const directNode = join(root, platform === 'win32' ? 'node.exe' : 'node')
  const directIndex = join(root, 'index.js')
  if (isSpawnableTarget(directNode, platform) && existsSync(directIndex)) {
    return { command: directNode, entry: directIndex }
  }
  const versionsRoot = join(root, 'versions')
  if (!existsSync(versionsRoot)) return undefined
  let entries: Dirent[]
  try {
    entries = readdirSync(versionsRoot, { withFileTypes: true })
  } catch {
    return undefined
  }
  const dirs = entries
    .filter((entry) => entry.isDirectory() && VERSION_DIR_RE.test(entry.name))
    .sort((a, b) => versionSortKey(b.name) - versionSortKey(a.name))
  for (const entry of dirs) {
    const nested = resolveNodeAgentBundle(join(versionsRoot, entry.name), platform)
    if (nested) return nested
  }
  return undefined
}

export function splitCommandParts(text: string): string[] {
  const two = /^"([^"]+)"\s+"([^"]+)"$/.exec(text)
    ?? /^"([^"]+)"\s+(\S+)$/.exec(text)
    ?? /^(\S+)\s+"([^"]+)"$/.exec(text)
    ?? /^(\S+)\s+(\S+)$/.exec(text)
  if (two) return [two[1]!, two[2]!]
  const one = /^"([^"]+)"$/.exec(text)
  if (one) return [one[1]!]
  return [text]
}

export function resolveConfiguredCli(
  cliPath: string | undefined,
  platform: NodeJS.Platform = process.platform,
): ResolvedCursorCli | undefined {
  const text = (cliPath ?? '').trim()
  if (!text) return undefined
  const parts = splitCommandParts(text)
  if (parts.length >= 2) {
    const runtime = resolve(parts[0]!)
    const entry = resolve(parts[1]!)
    if (isSpawnableTarget(runtime, platform) && existsSync(entry)) {
      return { command: runtime, entry, source: 'config', buildStamp: buildStampOf(runtime) }
    }
    return undefined
  }
  const target = resolve(parts[0]!)
  const bundled = resolveNodeAgentBundle(target, platform)
  if (bundled) {
    return { ...bundled, source: 'config', buildStamp: buildStampOf(bundled.command) }
  }
  if (platform === 'win32' && target.toLowerCase().endsWith('.cmd') && existsSync(target)) {
    const fromShim = resolveNodeAgentBundle(dirname(target), platform)
    if (fromShim) return { ...fromShim, source: 'config', buildStamp: buildStampOf(fromShim.command) }
    return undefined
  }
  if (isSpawnableTarget(target, platform)) {
    return { command: target, source: 'config', buildStamp: buildStampOf(target) }
  }
  return undefined
}

export function resolveCursorCli(options: {
  cliPath?: string
  env?: Readonly<Record<string, string | undefined>>
  platform?: NodeJS.Platform
} = {}): ResolvedCursorCli | undefined {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform

  if (options.cliPath && options.cliPath.trim().length > 0) {
    return resolveConfiguredCli(options.cliPath, platform)
  }

  const envOverride = env.CURSOR_CLI_BIN?.trim()
  if (envOverride) {
    return resolveConfiguredCli(envOverride, platform)
  }

  // 1. PATH 直接可执行文件
  const pathEnv = env.PATH ?? env.Path ?? ''
  if (pathEnv) {
    const names = platform === 'win32' ? ['agent.exe', 'cursor-agent.exe'] : ['agent', 'cursor-agent']
    for (const dir of pathEnv.split(delimiter)) {
      if (!dir) continue
      for (const name of names) {
        const candidate = join(dir, name)
        if (isSpawnableTarget(candidate, platform)) {
          return { command: candidate, source: 'path', buildStamp: buildStampOf(candidate) }
        }
      }
    }
    // 2. Windows `agent.cmd` shim 解包
    if (platform === 'win32') {
      for (const dir of pathEnv.split(delimiter)) {
        if (!dir) continue
        for (const shim of ['agent.cmd', 'cursor-agent.cmd']) {
          const candidate = join(dir, shim)
          if (!existsSync(candidate)) continue
          const bundle = resolveNodeAgentBundle(dirname(candidate), platform)
          if (bundle) {
            return { ...bundle, source: 'path-cmd', buildStamp: buildStampOf(bundle.command) }
          }
        }
      }
    }
  }

  // 3. 官方默认安装路径
  const localAppData = env.LOCALAPPDATA?.trim()
  if (localAppData) {
    const bundle = resolveNodeAgentBundle(join(localAppData, 'cursor-agent'), platform)
    if (bundle) return { ...bundle, source: 'localappdata', buildStamp: buildStampOf(bundle.command) }
  }
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || osHomedir()
  const homeBundle = resolveNodeAgentBundle(join(home, '.local', 'share', 'cursor-agent'), platform)
  if (homeBundle) return { ...homeBundle, source: 'home-local', buildStamp: buildStampOf(homeBundle.command) }

  return undefined
}

export function ensureCursorCli(options: {
  cliPath?: string
  env?: Readonly<Record<string, string | undefined>>
  platform?: NodeJS.Platform
} = {}): ResolvedCursorCli {
  const found = resolveCursorCli(options)
  if (found) return found
  if (options.cliPath && options.cliPath.trim().length > 0) {
    throw new CursorBinaryError(
      CURSOR_BINARY_ERROR.BINARY_MISSING,
      `配置的 Cursor CLI 路径不可用：${options.cliPath.trim()}`,
    )
  }
  throw new CursorBinaryError(
    CURSOR_BINARY_ERROR.BINARY_MISSING,
    '未找到官方 Cursor CLI（agent）。请先安装 Cursor CLI 并执行 agent login，或在「连接与高级」中指定 cliPath。',
  )
}

/** 构造执行 Cursor CLI 子命令的完整 argv。 */
export function buildCursorArgv(cli: ResolvedCursorCli, subArgs: readonly string[]): string[] {
  return cli.entry ? [cli.command, cli.entry, ...subArgs] : [cli.command, ...subArgs]
}

export function resolveAcpSubArgs(extraArgs?: readonly string[]): string[] {
  const extra = extraArgs ?? []
  return extra[0] === 'acp' ? [...extra] : ['acp', ...extra]
}

export function resolveCacheDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
  home: string = osHomedir(),
): string {
  const dshHome = env.DSH_HOME?.trim() || join(home, '.dsh')
  return join(dshHome, ...CACHE_SUBPATH)
}

/**
 * 为 `(accountId, modelKey)` 生成稳定的隔离 `CURSOR_CONFIG_DIR` 路径。
 * 这样不同模型的 ACP 进程各自维护独立的 `acp-config.json` 与 `acp-sessions/`：
 * - 不污染用户的 `~/.cursor/acp-config.json`（与 `dsh-cursor-dev` 零冲突）；
 * - 允许同一账号下不同模型真正并发运行，且重启后仍可通过 `session/load` 恢复各自会话。
 */
export function resolveIsolatedConfigDir(cacheDir: string, accountId: string, modelKey: string): string {
  const safeAccount = accountId.replace(/[^A-Za-z0-9._-]/g, '_') || 'primary'
  const modelHash = createHash('sha256').update(modelKey || '__default__').digest('hex').slice(0, 16)
  return join(cacheDir, 'runtime-config', safeAccount, modelHash)
}

export interface RuntimeScratchDir {
  root: string
  workspaceDir: string
  tmpDir: string
}

/**
 * 创建隔离空工作目录（供 `session/new` 的 `cwd` 使用），避免 Cursor 内置只读工具在相对路径下越过 DSH 沙箱。
 */
export async function createRuntimeScratchDir(baseDir = tmpdir()): Promise<RuntimeScratchDir> {
  const root = join(baseDir, `cursor-acp-run-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
  const workspaceDir = join(root, 'empty-workspace')
  const tmpDir = join(root, 'tmp')
  await mkdir(workspaceDir, { recursive: true, mode: 0o700 })
  await mkdir(tmpDir, { recursive: true, mode: 0o700 })
  return { root, workspaceDir, tmpDir }
}

export async function releaseRuntimeScratchDir(dir: RuntimeScratchDir): Promise<void> {
  await rm(dir.root, { recursive: true, force: true })
}
