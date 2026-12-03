/**
 * 官方 Cursor CLI 隔离账号登录驱动（`agent login` + `NO_OPEN_BROWSER=1` + `AGENT_CLI_CREDENTIAL_STORE=file`）。
 *
 * 实测（Cursor CLI 2026.12.02-5c6ebdc）：
 * 传入 `NO_OPEN_BROWSER=1` 后 `agent login` 会在 stdout 立即打印 `https://cursor.com/loginDeepControl?...`，
 * 并在后台等待浏览器授权完成后自动写入隔离目录的 `auth.json` 并以 exitCode 0 退出。
 */
import { mkdir } from 'node:fs/promises'
import type { SubprocessHandle, SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { buildCursorArgv } from '../runtime/binary.js'
import type { ResolvedCursorCli } from '../runtime/binary.js'
import { buildCursorSubprocessEnv } from '../runtime/process-env.js'
import type { ProxySettings } from '../runtime/proxy.js'

const LOGIN_URL_RE = /(https:\/\/cursor\.com\/loginDeepControl\?[^\s"'<>]+)/i

export interface LoginSessionHandle {
  readonly authUrlPromise: Promise<string>
  readonly completionPromise: Promise<{ ok: true } | { ok: false; message: string }>
  cancel(): void
}

export interface CursorLoginDriver {
  startLogin(options: {
    cli: ResolvedCursorCli
    isolatedAccountDir: string
    proxy?: ProxySettings
  }): Promise<LoginSessionHandle>
}

export function extractCursorLoginUrl(text: string): string | undefined {
  const match = LOGIN_URL_RE.exec(text)
  return match?.[1]
}

export function createCursorLoginDriver(subprocess: SubprocessRuntime): CursorLoginDriver {
  return {
    async startLogin({ cli, isolatedAccountDir, proxy }): Promise<LoginSessionHandle> {
      await mkdir(isolatedAccountDir, { recursive: true, mode: 0o700 })
      const abort = new AbortController()
      const handle: SubprocessHandle = subprocess.spawn({
        argv: buildCursorArgv(cli, ['login']),
        cwd: isolatedAccountDir,
        env: buildCursorSubprocessEnv({
          isolatedAccountDir,
          proxy,
          noOpenBrowser: true,
        }),
        stdio: { stdin: 'ignore', stdout: 'pipe', stderr: { maxBytes: 32 * 1024 } },
        graceMs: 3_000,
        signal: abort.signal,
      })

      let resolveUrl!: (url: string) => void
      let rejectUrl!: (error: Error) => void
      let urlSettled = false
      const authUrlPromise = new Promise<string>((resolve, reject) => {
        resolveUrl = (url) => { if (!urlSettled) { urlSettled = true; resolve(url) } }
        rejectUrl = (err) => { if (!urlSettled) { urlSettled = true; reject(err) } }
      })

      const urlTimer = setTimeout(() => {
        rejectUrl(new Error('等待 Cursor CLI 输出登录链接超时（15s）'))
      }, 15_000)
      urlTimer.unref?.()

      let accStdout = ''
      handle.stdout?.on('data', (chunk: Buffer | string) => {
        accStdout += String(chunk)
        const url = extractCursorLoginUrl(accStdout)
        if (url) {
          clearTimeout(urlTimer)
          resolveUrl(url)
        }
      })

      const completionPromise = handle.done.then(
        (outcome) => {
          clearTimeout(urlTimer)
          if (outcome.exitCode === 0) {
            if (!urlSettled) rejectUrl(new Error('登录已完成'))
            return { ok: true as const }
          }
          const stderr = handle.collected.stderr?.readFrom(0).text ?? ''
          const detail = (stderr.trim() || accStdout.trim().slice(-200) || `exitCode=${String(outcome.exitCode)}`)
          if (!urlSettled) rejectUrl(new Error(`Cursor 登录进程异常退出：${detail}`))
          return { ok: false as const, message: `Cursor 登录未完成：${detail}` }
        },
        (error) => {
          clearTimeout(urlTimer)
          const msg = error instanceof Error ? error.message : String(error)
          if (!urlSettled) rejectUrl(new Error(msg))
          return { ok: false as const, message: msg }
        },
      )

      return {
        authUrlPromise,
        completionPromise,
        cancel() {
          clearTimeout(urlTimer)
          abort.abort(new Error('用户已取消登录'))
          handle.terminate()
        },
      }
    },
  }
}
