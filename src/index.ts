/**
 * Cordis 插件入口（纯装配根）。
 *
 * 装配闭环：
 * - `AcpRuntimePool`（按 `(accountId, revision, modelKey)` 隔离 `CURSOR_CONFIG_DIR` 的共享常驻 ACP 进程池）
 * - `CatalogStore`（Cursor ACP 模型目录 + 上下文窗口解析 + 隐藏模型过滤）
 * - `CursorAcpAdapter`（原生 DSH `LlmAdapter` + 并发多作用域 loopback MCP 桥 + `session/load` 恢复）
 * - `AccountsManager` + 宿主自有 HTTP 路由与自包含设置面板
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-subprocess'
import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import { createCursorLoginDriver } from './accounts/login-driver.js'
import { AccountsManager } from './accounts/manager.js'
import { resolveAccountsDir } from './accounts/paths.js'
import { registerCursorAcpRoutes } from './host/routes.js'
import type { CursorAcpRouteDeps } from './host/routes.js'
import { createCursorAcpSettingsStore } from './host/settings-store.js'
import { AcpRuntimePool } from './runtime/acp-runtime.js'
import { resolveCacheDir, resolveCursorCli } from './runtime/binary.js'
import { createSubprocessCliRun } from './runtime/cursor-cli.js'
import { createLiveProxiedFetch, resolveProxy } from './runtime/proxy.js'
import { cursorError } from './runtime/abort.js'
import { CURSOR_PROVIDER_ID, CursorAcpAdapter } from './session/adapter.js'
import { CatalogStore } from './session/catalog-store.js'
import { createFileSessionStore } from './session/session-store.js'
import { Config, liveHostConfig, overlayStoredConfig } from './settings.js'
import type { CursorAcpPluginConfig } from './settings.js'

export const name = 'dsh-bundle-cursor-acp'
export const inject = ['llm', 'subprocess'] as const
export { Config }

export function apply(ctx: Context, rawConfig: CursorAcpPluginConfig): void {
  const log = {
    info: (message: string) => ctx.logger?.info?.(message),
    warn: (message: string, error?: unknown) => ctx.logger?.warn?.(message, error),
  }

  const cacheDir = resolveCacheDir()
  const store = createCursorAcpSettingsStore(cacheDir)
  const config = overlayStoredConfig(liveHostConfig(rawConfig), () => store.read())
  const accountsRoot = resolveAccountsDir()
  const pluginFetch = createLiveProxiedFetch(() => config.proxyUrl)
  const cliRun = createSubprocessCliRun(ctx.subprocess)
  const loginDriver = createCursorLoginDriver(ctx.subprocess)

  const findCli = () => resolveCursorCli({ cliPath: config.cliPath })
  const currentProxy = () => {
    try { return resolveProxy(config.proxyUrl ? { url: config.proxyUrl } : undefined) }
    catch { return undefined }
  }

  let adapterRef: CursorAcpAdapter | undefined
  let runtimeRef: AcpRuntimePool | undefined
  let attachmentStore: AttachmentStore | undefined

  const notifyCatalogChanged = (): void => {
    try {
      ctx.emit('llm/models-updated', CURSOR_PROVIDER_ID)
    } catch {
      // ignore
    }
  }

  const catalog = new CatalogStore({
    cacheDir,
    readHiddenModels: () => config.hiddenModels,
    onCatalogChanged: notifyCatalogChanged,
  })

  const accounts = new AccountsManager({
    accountsRoot,
    resolveCli: findCli,
    resolveProxy: currentProxy,
    cliRun,
    loginDriver,
    onAccountChanged: (reason) => {
      void runtimeRef?.retireAll(`account:${reason}`).catch(() => undefined)
      notifyCatalogChanged()
    },
    log,
  })

  const runtime = new AcpRuntimePool({
    subprocess: ctx.subprocess,
    cacheDir,
    readConfig: () => config,
    resolveAccount: () => {
      const active = accounts.active()
      return {
        id: active.id,
        revision: active.revision,
        isolatedDir: active.isolatedDir,
        ready: active.ready,
        alias: active.alias,
      }
    },
    isLinkBusy: (link) => adapterRef?.isLinkBusy(link) ?? false,
    onLinkEvicted: (link) => adapterRef?.evictLink(link),
    log,
  })
  runtimeRef = runtime

  const sessionStore = createFileSessionStore(cacheDir)

  const adapter = new CursorAcpAdapter({
    catalog,
    acquireRuntime: (modelKey, handlers, signal) => runtime.acquire(modelKey, handlers, signal),
    recycleLink: (link) => runtime.recycleLink(link),
    resolveAccountId: () => accounts.active().id,
    onLinkIdle: () => {
      void runtime.drainRetired().catch(() => undefined)
    },
    sessionStore,
    readSettings: () => ({
      agentMode: config.agentMode,
      resumeSessions: config.resumeSessions,
      cancelGraceMs: config.cancelGraceMs,
      promptTimeoutMs: config.promptTimeoutMs,
      bridgeParkSettleMs: config.bridgeParkSettleMs,
    }),
    canReadImages: () => attachmentStore !== undefined,
    readImage: (ref, signal) => {
      if (!attachmentStore) throw cursorError('CURSOR_IMAGE_UNAVAILABLE', '宿主附件服务不可用，无法读取图片')
      return attachmentStore.readImage(ref, signal)
    },
    log,
  })
  adapterRef = adapter

  // 弱依赖附件服务：动态感知图像输入能力
  ctx.inject(['attachments'], (scope) => {
    const storeRef = scope.attachments
    attachmentStore = storeRef
    notifyCatalogChanged()
    scope.effect(() => () => {
      if (attachmentStore === storeRef) {
        attachmentStore = undefined
        notifyCatalogChanged()
      }
    })
  })

  // 响应热更新设置变更
  const volatileEvents = ctx as unknown as {
    on(event: 'loader/volatile-update', listener: (paths: readonly (readonly string[])[]) => void): void
  }
  volatileEvents.on('loader/volatile-update', (paths) => {
    if (paths.some((path) => path[0] === 'hiddenModels')) {
      notifyCatalogChanged()
    }
    if (paths.some((path) => path[0] === 'proxyUrl' || path[0] === 'cliPath')) {
      void runtime.retireAll('settings-updated').catch(() => undefined)
    }
    if (paths.some((path) => path[0] === 'idleRecycleMs')) {
      void runtime.sweepIdle().catch(() => undefined)
    }
  })

  // 宿主卸载内存活会话时释放内存句柄与 MCP 作用域（保留 sessions.json 映射便于重启后 session/load）
  const sessionEvents = ctx as unknown as {
    on(event: 'session/disposed', listener: (session: { id: string }) => void): void
  }
  sessionEvents.on('session/disposed', (session) => {
    try { adapter.releaseConversation(String(session.id)) }
    catch (error) { log.warn('cursor-acp: 释放已卸载会话失败', error) }
  })

  const unregisterAdapter = ctx.llm.registerAdapter([CURSOR_PROVIDER_ID], adapter)

  // 抑制宿主自动生成配置表单，设置页由本插件的 HTTP 面板接管
  ctx.inject(['settings'], (settingsCtx) => {
    const settings = settingsCtx.get('settings') as {
      configure: (opts: { auto: boolean }, fiber: unknown) => () => void
    }
    settingsCtx.effect(() => settings.configure({ auto: false }, ctx.fiber), 'cursor-acp: custom settings card')
  })

  // 启动后异步预热一次模型目录（缓存为空，或缓存里还没有档位信息时补拉）
  if (findCli()) {
    void catalog.listAllModels(CURSOR_PROVIDER_ID).then(async (cached) => {
      const hasEfforts = await catalog.hasAnyEffortSpec()
      const hasFast = await catalog.hasFastScan()
      if (cached.length === 0 || !hasEfforts || !hasFast) {
        return adapter.discoverModels().catch((err) => {
          log.warn('cursor-acp: 首次模型目录预热失败（不影响后续按需拉取）', err)
        })
      }
      return undefined
    })
  }

  // 卸载清理闭环（逆序释放）
  ctx.effect(function* () {
    yield () => unregisterAdapter()
    yield async () => {
      try { await adapter.dispose() }
      finally {
        try { await runtime.dispose() }
        finally {
          try { await accounts.dispose() }
          finally {
            try { await sessionStore.close() }
            finally {
              try { await catalog.flush() }
              finally { await pluginFetch.close() }
            }
          }
        }
      }
    }
  }, 'cursor-acp: lifecycle teardown')

  mountHttpSurfaces(ctx, {
    ctx,
    config,
    store,
    catalog,
    adapter,
    accounts,
    runtime,
    findCli,
    fetchImpl: pluginFetch,
    cliRun,
    logger: log,
  })
}

function mountHttpSurfaces(ctx: Context, deps: CursorAcpRouteDeps): void {
  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(() => {
      const release = registerCursorAcpRoutes(webCtx, deps)
      return () => {
        try { release?.() }
        catch (error) { deps.logger?.warn?.('cursor-acp: releasing HTTP surfaces failed', error) }
      }
    })
  })
}
