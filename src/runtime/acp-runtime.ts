/**
 * 按 `(accountId, revision, modelKey)` 隔离 `CURSOR_CONFIG_DIR` 的共享常驻 ACP 进程池。
 *
 * 设计亮点（基于真机探针结论）：
 * - Cursor ACP 的模型选择写入 `CURSOR_CONFIG_DIR/acp-config.json`（全局作用域）；
 * - 通过为每个 `(accountId, modelKey)` 分配独立 `CURSOR_CONFIG_DIR`：
 *   1. 完全不碰用户的 `~/.cursor/acp-config.json`，与 `dsh-cursor-dev` 零冲突；
 *   2. 同一模型的多条对话共享一条常驻 ACP 进程（按 `sessionId` 多路复用）；
 *   3. 不同模型的并发对话（如主对话 + 标题生成 + 子智能体）各用独立配置目录真正并发，互不踩模型；
 *   4. 进程上限按 `maxLiveRuntimes`（默认 4）LRU 驱逐空闲进程；切账号/改代理/换 CLI 时在途回合平滑排空。
 */
import { mkdir } from 'node:fs/promises'
import type { SubprocessHandle, SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import type { CursorAcpHostConfig } from '../settings.js'
import {
  AgentLink,
  CURSOR_CLIENT_CAPABILITIES,
  CURSOR_CLIENT_INFO,
  CURSOR_LINK_ERROR,
  agentStreamFromSubprocess,
  launchCursorAcpAgent,
} from '../protocol/agent-link.js'
import type { AgentLinkHandlers } from '../protocol/agent-link.js'
import { cursorError, withAbort } from './abort.js'
import {
  createRuntimeScratchDir,
  ensureCursorCli,
  releaseRuntimeScratchDir,
  resolveAcpSubArgs,
  resolveIsolatedConfigDir,
} from './binary.js'
import type { RuntimeScratchDir } from './binary.js'
import { applyAttribution } from './attribution.js'
import { ProxyConfigError, resolveProxy } from './proxy.js'
import { redactSensitiveText } from './redact.js'

export interface RuntimeAccountRef {
  id: string
  revision: number
  isolatedDir?: string
  ready: boolean
  alias: string
}

export interface AcpRuntimeLog {
  info(message: string): void
  warn(message: string, error?: unknown): void
}

export interface ManagedRuntimeHandle {
  readonly runtimeKey: string
  readonly modelKey: string
  readonly accountId: string
  readonly accountRevision: number
  readonly workspaceCwd: string
  readonly link: AgentLink
}

interface InternalRuntime extends ManagedRuntimeHandle {
  readonly handle: SubprocessHandle
  readonly scratch: RuntimeScratchDir
  readonly proxyKey: string
  readonly cliKey: string
  lastUsedAt: number
}

interface InflightLaunch {
  readonly key: string
  readonly abort: AbortController
  readonly promise: Promise<InternalRuntime>
  waiters: number
}

export interface AcpRuntimePoolOptions {
  subprocess: SubprocessRuntime
  cacheDir: string
  readConfig: () => CursorAcpHostConfig
  resolveAccount: () => RuntimeAccountRef
  isLinkBusy?: (link: AgentLink) => boolean
  onLinkEvicted?: (link: AgentLink) => void
  log?: AcpRuntimeLog
}

export class AcpRuntimePool {
  readonly #active = new Map<string, InternalRuntime>()
  readonly #retired = new Map<AgentLink, InternalRuntime>()
  readonly #inflights = new Map<string, InflightLaunch>()
  readonly #options: AcpRuntimePoolOptions
  #idleTimer: ReturnType<typeof setInterval> | undefined
  #disposed = false

  constructor(options: AcpRuntimePoolOptions) {
    this.#options = options
    this.#startIdleSweep()
  }

  get activeCount(): number { return this.#active.size }
  get retiredCount(): number { return this.#retired.size }

  /** 获取指定模型键对应的常驻 ACP 链路（同账号同模型并发复用，首轮并发去重）。 */
  async acquire(
    modelKey: string,
    handlers: AgentLinkHandlers,
    signal?: AbortSignal,
  ): Promise<ManagedRuntimeHandle> {
    if (this.#disposed) throw cursorError(CURSOR_LINK_ERROR.LINK_CLOSED, 'Cursor ACP 插件已卸载')
    signal?.throwIfAborted()

    const account = this.#options.resolveAccount()
    const config = this.#options.readConfig()
    const proxyKey = (config.proxyUrl ?? '').trim()
    const cliKey = (config.cliPath ?? '').trim()
    const runtimeKey = `${account.id}@${account.revision}::${modelKey || '__default__'}`

    // 1. 命中存活的同 `(account, revision, modelKey)` 链路且代理/CLI 配置未变
    const existing = this.#active.get(runtimeKey)
    if (existing) {
      if (!existing.link.closed && existing.proxyKey === proxyKey && existing.cliKey === cliKey) {
        existing.lastUsedAt = Date.now()
        existing.link.setHandlers(handlers)
        return existing
      }
      this.#retireRuntime(runtimeKey, existing)
    }

    // 2. 命中同键在途启动：共享等待，单方取消不误伤同行者
    const inflight = this.#inflights.get(runtimeKey)
    if (inflight) {
      const managed = await this.#awaitInflight(inflight, signal)
      managed.lastUsedAt = Date.now()
      managed.link.setHandlers(handlers)
      return managed
    }

    // 3. 启动前检查容量上限，尽量驱逐最久未用的空闲进程
    this.#evictIdleIfOverCapacity(Math.max(1, config.maxLiveRuntimes ?? 4) - 1)

    const launchAbort = new AbortController()
    const promise = this.#launch(runtimeKey, modelKey, account, proxyKey, cliKey, handlers, launchAbort.signal)
    const entry: InflightLaunch = { key: runtimeKey, abort: launchAbort, promise, waiters: 0 }
    this.#inflights.set(runtimeKey, entry)

    promise.then(
      (managed) => {
        if (this.#inflights.get(runtimeKey) === entry) this.#inflights.delete(runtimeKey)
        if (this.#disposed) {
          void this.#destroyRuntime(managed)
          return
        }
        this.#active.set(runtimeKey, managed)
      },
      () => {
        if (this.#inflights.get(runtimeKey) === entry) this.#inflights.delete(runtimeKey)
      },
    )

    const managed = await this.#awaitInflight(entry, signal)
    managed.lastUsedAt = Date.now()
    managed.link.setHandlers(handlers)
    return managed
  }

  /** 主动回收某条异常或被取消超时的链路。 */
  async recycleLink(link: AgentLink): Promise<void> {
    for (const [key, rt] of this.#active) {
      if (rt.link === link) {
        this.#active.delete(key)
        this.#options.onLinkEvicted?.(link)
        await this.#destroyRuntime(rt)
        return
      }
    }
    const retired = this.#retired.get(link)
    if (retired) {
      this.#retired.delete(link)
      this.#options.onLinkEvicted?.(link)
      await this.#destroyRuntime(retired)
    }
  }

  /** 账号切换、代理变更或 CLI 路径变更时平滑退役旧链路（在途回合完成后自动回收）。 */
  async retireAll(reason?: string): Promise<void> {
    if (reason) this.#options.log?.info(`cursor-acp: 退役现有 ACP 进程（${reason}）`)
    for (const [key, rt] of [...this.#active]) {
      this.#retireRuntime(key, rt)
    }
    await this.drainRetired()
  }

  /** 排空已退役且不再繁忙的旧进程。 */
  async drainRetired(): Promise<void> {
    const ready: InternalRuntime[] = []
    for (const [link, rt] of this.#retired) {
      if (link.closed || !this.#options.isLinkBusy?.(link)) {
        this.#retired.delete(link)
        ready.push(rt)
      }
    }
    if (ready.length > 0) {
      await Promise.allSettled(ready.map((rt) => this.#destroyRuntime(rt)))
    }
  }

  /** 按空闲超时立即扫描可回收进程。 */
  async sweepIdle(): Promise<void> {
    const idleMs = this.#options.readConfig().idleRecycleMs ?? 900_000
    if (idleMs <= 0) return
    const now = Date.now()
    for (const [key, rt] of [...this.#active]) {
      if (rt.link.closed || (!this.#options.isLinkBusy?.(rt.link) && now - rt.lastUsedAt >= idleMs)) {
        this.#active.delete(key)
        this.#options.onLinkEvicted?.(rt.link)
        await this.#destroyRuntime(rt)
      }
    }
    await this.drainRetired()
  }

  async dispose(): Promise<void> {
    this.#disposed = true
    if (this.#idleTimer) {
      clearInterval(this.#idleTimer)
      this.#idleTimer = undefined
    }
    for (const inflight of this.#inflights.values()) {
      inflight.abort.abort(new Error('Cursor ACP 插件正在卸载'))
    }
    this.#inflights.clear()
    const targets: InternalRuntime[] = [...this.#active.values(), ...this.#retired.values()]
    this.#active.clear()
    this.#retired.clear()
    await Promise.allSettled(targets.map((rt) => this.#destroyRuntime(rt)))
  }

  #startIdleSweep(): void {
    this.#idleTimer = setInterval(() => {
      void this.sweepIdle().catch(() => undefined)
    }, 30_000)
    this.#idleTimer.unref?.()
  }

  #retireRuntime(key: string, rt: InternalRuntime): void {
    if (this.#active.get(key) === rt) this.#active.delete(key)
    this.#options.onLinkEvicted?.(rt.link)
    if (rt.link.closed || !this.#options.isLinkBusy?.(rt.link)) {
      void this.#destroyRuntime(rt).catch(() => undefined)
      return
    }
    this.#retired.set(rt.link, rt)
  }

  #evictIdleIfOverCapacity(maxKeep: number): void {
    if (this.#active.size <= maxKeep) return
    const idleCandidates = [...this.#active.entries()]
      .filter(([, rt]) => rt.link.closed || !this.#options.isLinkBusy?.(rt.link))
      .sort(([, a], [, b]) => a.lastUsedAt - b.lastUsedAt)
    for (const [key, rt] of idleCandidates) {
      if (this.#active.size <= maxKeep) break
      this.#active.delete(key)
      this.#options.onLinkEvicted?.(rt.link)
      void this.#destroyRuntime(rt).catch(() => undefined)
    }
  }

  async #awaitInflight(inflight: InflightLaunch, signal?: AbortSignal): Promise<InternalRuntime> {
    inflight.waiters += 1
    try {
      return await withAbort(inflight.promise, signal, '等待 Cursor ACP 启动时已取消')
    } finally {
      inflight.waiters -= 1
      if (inflight.waiters === 0 && signal?.aborted) {
        inflight.abort.abort(signal.reason ?? new Error('所有等待方已取消'))
      }
    }
  }

  async #launch(
    runtimeKey: string,
    modelKey: string,
    account: RuntimeAccountRef,
    proxyKey: string,
    cliKey: string,
    handlers: AgentLinkHandlers,
    launchSignal: AbortSignal,
  ): Promise<InternalRuntime> {
    const config = this.#options.readConfig()
    let scratch: RuntimeScratchDir | undefined
    let handle: SubprocessHandle | undefined
    let link: AgentLink | undefined

    try {
      let proxy
      try {
        proxy = resolveProxy(config.proxyUrl ? { url: config.proxyUrl } : undefined)
      } catch (error) {
        if (error instanceof ProxyConfigError) throw cursorError('CURSOR_PROXY_INVALID', error.message)
        throw error
      }

      const cli = ensureCursorCli({ cliPath: config.cliPath })
      if (account.isolatedDir && !account.ready) {
        throw cursorError(
          CURSOR_LINK_ERROR.LAUNCH_FAILED,
          `隔离账号「${account.alias}」尚未登录，请先在设置页完成 Cursor 登录`,
        )
      }

      launchSignal.throwIfAborted()
      const cursorConfigDir = resolveIsolatedConfigDir(this.#options.cacheDir, account.id, modelKey)
      await mkdir(cursorConfigDir, { recursive: true, mode: 0o700 })
      applyAttribution(cursorConfigDir, config.attribution ?? 'off')
      scratch = await createRuntimeScratchDir()

      handle = launchCursorAcpAgent(this.#options.subprocess, {
        cli,
        subArgs: resolveAcpSubArgs(config.extraArgs),
        cwd: scratch.workspaceDir,
        cursorConfigDir,
        ...(account.isolatedDir ? { isolatedAccountDir: account.isolatedDir } : {}),
        tmpDir: scratch.tmpDir,
        proxy,
        signal: launchSignal,
      })

      link = new AgentLink({
        stream: agentStreamFromSubprocess(handle),
        clientInfo: CURSOR_CLIENT_INFO,
        requestTimeoutMs: config.requestTimeoutMs ?? 30_000,
        handshakeTimeoutMs: config.handshakeTimeoutMs ?? 120_000,
        handlers,
      })
      link.start()

      await link.initialize({ clientCapabilities: CURSOR_CLIENT_CAPABILITIES, signal: launchSignal })
      if (this.#disposed) throw cursorError(CURSOR_LINK_ERROR.LINK_CLOSED, 'Cursor ACP 插件已卸载')

      this.#options.log?.info(
        `cursor-acp: ACP 进程就绪（account=${account.id}, modelKey=${modelKey || 'default'}, cli=${cli.source}）`,
      )
      return {
        runtimeKey,
        modelKey,
        accountId: account.id,
        accountRevision: account.revision,
        workspaceCwd: scratch.workspaceDir,
        link,
        handle,
        scratch,
        proxyKey,
        cliKey,
        lastUsedAt: Date.now(),
      }
    } catch (error) {
      handle?.terminate()
      await link?.close().catch(() => undefined)
      if (scratch) {
        if (!handle || await handle.waitForExit(AbortSignal.timeout(5_000)).catch(() => false)) {
          await releaseRuntimeScratchDir(scratch).catch(() => undefined)
        }
      }
      if (error instanceof Error && error.name === 'LlmError') throw error
      const stderr = handle?.collected.stderr?.readFrom(0).text ?? ''
      const detail = redactSensitiveText(error instanceof Error ? error.message : String(error))
      const tail = stderr.trim() ? `（stderr: ${redactSensitiveText(stderr.trim().slice(-240))}）` : ''
      throw cursorError(CURSOR_LINK_ERROR.LAUNCH_FAILED, `启动 Cursor ACP 失败：${detail}${tail}`, error)
    }
  }

  async #destroyRuntime(rt: InternalRuntime): Promise<void> {
    rt.handle.terminate()
    await rt.link.close().catch(() => undefined)
    await rt.handle.waitForExit(AbortSignal.timeout(8_000)).catch(() => undefined)
    await releaseRuntimeScratchDir(rt.scratch).catch(() => undefined)
  }
}
