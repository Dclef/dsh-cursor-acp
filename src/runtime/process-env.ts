/**
 * 受管 Cursor CLI 子进程环境构造：
 * - 剥离 DSH 敏感环境变量，保留系统基础 PATH / 区域设置；
 * - 始终通过 `CURSOR_CONFIG_DIR` 隔离 `acp-config.json` 与 `acp-sessions/`；
 * - 隔离账号模式下同时覆写 `HOME` / `USERPROFILE` / `APPDATA` / `XDG_CONFIG_HOME` 与
 *   `AGENT_CLI_CREDENTIAL_STORE=file`，确保多账号凭据严格隔离；
 * - 始终把 `127.0.0.1,localhost,::1` 写进 `NO_PROXY`，确保本地 loopback MCP 桥永不经过代理。
 */
import { join } from 'node:path'
import { mergeNoProxy } from './proxy.js'
import type { ProxySettings } from './proxy.js'

const STRIP_KEY_RE = /^(?:DSH_|DEEPSEEK_|OPENAI_|ANTHROPIC_|GEMINI_|GOOGLE_API_KEY|AZURE_OPENAI_)/i

export interface CursorSubprocessEnvOptions {
  /** 隔离的 Cursor 配置目录（承载 acp-config.json 与 acp-sessions/）。 */
  cursorConfigDir?: string
  /** 隔离账号根目录（系统主账号留空以沿用本机真实登录态）。 */
  isolatedAccountDir?: string
  /** 临时目录。 */
  tmpDir?: string
  /** 代理设置。 */
  proxy?: ProxySettings | undefined
  /** 是否阻止自动打开浏览器（用于隔离账号登录取 URL）。 */
  noOpenBrowser?: boolean
  /** 父环境（测试可注入）。 */
  parent?: Readonly<Record<string, string | undefined>>
}

export function buildCursorSubprocessEnv(options: CursorSubprocessEnvOptions): NodeJS.ProcessEnv {
  const parent = options.parent ?? process.env
  const env: NodeJS.ProcessEnv = {}

  for (const [key, value] of Object.entries(parent)) {
    if (value === undefined) continue
    if (STRIP_KEY_RE.test(key)) continue
    env[key] = value
  }

  if (options.tmpDir) {
    env.TMPDIR = options.tmpDir
    env.TEMP = options.tmpDir
    env.TMP = options.tmpDir
  }

  if (options.isolatedAccountDir) {
    const dir = options.isolatedAccountDir
    env.HOME = dir
    env.USERPROFILE = dir
    env.APPDATA = join(dir, 'AppData', 'Roaming')
    env.LOCALAPPDATA = join(dir, 'AppData', 'Local')
    env.XDG_CONFIG_HOME = join(dir, '.config')
    env.AGENT_CLI_CREDENTIAL_STORE = 'file'
    // 清除可能从父环境泄漏的 CURSOR_AUTH_TOKEN / CURSOR_API_KEY，确保隔离账号不串用系统凭据
    delete env.CURSOR_AUTH_TOKEN
    delete env.CURSOR_API_KEY
  }

  if (options.cursorConfigDir) {
    env.CURSOR_CONFIG_DIR = options.cursorConfigDir
  }

  if (options.noOpenBrowser) {
    env.NO_OPEN_BROWSER = '1'
  }

  if (options.proxy?.url) {
    env.HTTPS_PROXY = options.proxy.url
    env.https_proxy = options.proxy.url
    env.HTTP_PROXY = options.proxy.url
    env.http_proxy = options.proxy.url
    env.NO_PROXY = options.proxy.noProxy
    env.no_proxy = options.proxy.noProxy
  } else {
    const existingNoProxy = env.NO_PROXY ?? env.no_proxy
    const merged = mergeNoProxy(existingNoProxy)
    env.NO_PROXY = merged
    env.no_proxy = merged
  }

  return env
}
