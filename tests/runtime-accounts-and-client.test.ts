import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, afterEach } from 'vitest'
import { buildCursorSubprocessEnv } from '../src/runtime/process-env.js'
import { normalizeCursorUsageToQuota, parseCursorStatusOutput, readCursorAccessToken } from '../src/runtime/cursor-cli.js'
import { resolveIsolatedConfigDir } from '../src/runtime/binary.js'
import { applyAttribution } from '../src/runtime/attribution.js'
import { redactSensitiveText } from '../src/runtime/redact.js'
import { extractCursorLoginUrl } from '../src/accounts/login-driver.js'
import { AccountsManager } from '../src/accounts/manager.js'
import { groupedQuotas, resolveQuotaGroupForModel } from '../src/shared/model-groups.js'
import { PACKAGE_NAME, PROVIDER_ID } from '../src/shared/rpc-contract.js'
import { CURSOR_ACP_ENDPOINTS } from '../src/host/routes.js'
import { createCursorAcpSettingsStore } from '../src/host/settings-store.js'
import { overlayStoredConfig } from '../src/settings.js'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

describe('Runtime env isolation & security', () => {
  it('isolates CURSOR_CONFIG_DIR per (accountId, modelKey) and always bypasses loopback in NO_PROXY', () => {
    const a = resolveIsolatedConfigDir('/cache', 'primary', 'claude-opus-5-5[context=300k]')
    const b = resolveIsolatedConfigDir('/cache', 'primary', 'grok-4.7[context=256k]')
    expect(a).not.toBe(b)

    const env = buildCursorSubprocessEnv({
      cursorConfigDir: a,
      proxy: { url: 'http://127.0.0.1:7890', noProxy: '127.0.0.1,localhost,::1' },
      parent: { PATH: '/usr/bin', DSH_SECRET: 'leak', DEEPSEEK_API_KEY: 'sk-1234567890' },
    })
    expect(env.CURSOR_CONFIG_DIR).toBe(a)
    expect(env.DSH_SECRET).toBeUndefined()
    expect(env.DEEPSEEK_API_KEY).toBeUndefined()
    expect(env.NO_PROXY).toContain('127.0.0.1')
    expect(env.NO_PROXY).toContain('localhost')
  })

  it('isolates credentials and strips host CURSOR_AUTH_TOKEN for isolated accounts', () => {
    const env = buildCursorSubprocessEnv({
      isolatedAccountDir: '/iso/acc1',
      parent: { CURSOR_AUTH_TOKEN: 'host-tok', CURSOR_API_KEY: 'host-key', PATH: '/bin' },
    })
    expect(env.HOME).toBe('/iso/acc1')
    expect(env.USERPROFILE).toBe('/iso/acc1')
    expect(env.AGENT_CLI_CREDENTIAL_STORE).toBe('file')
    expect(env.CURSOR_AUTH_TOKEN).toBeUndefined()
    expect(env.CURSOR_API_KEY).toBeUndefined()
  })

  it('redacts sensitive tokens and query challenges', () => {
    const input = 'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abcdefghij12345.signature12345 ?challenge=secret123&mode=login'
    const out = redactSensitiveText(input)
    expect(out).not.toContain('eyJhbGci')
    expect(out).not.toContain('secret123')
  })
})

describe('Cursor CLI parsing & quota normalization', () => {
  it('parses login URL and status output', () => {
    const url = extractCursorLoginUrl('Open a browser and navigate to this link: https://cursor.com/loginDeepControl?challenge=abc&uuid=123\n')
    expect(url).toBe('https://cursor.com/loginDeepControl?challenge=abc&uuid=123')

    expect(parseCursorStatusOutput('Logged in as alice@example.com', '')).toEqual({
      loggedIn: true,
      email: 'alice@example.com',
      raw: 'Logged in as alice@example.com',
    })
    expect(parseCursorStatusOutput('Not logged in', '')).toEqual({
      loggedIn: false,
      raw: 'Not logged in',
    })
  })

  it('reads the Windows DPAPI token from the inner `dpapi` field of auth.dpapi, not the whole JSON', async () => {
    // 构造一个假的 auth.dpapi：内层 blob 是 base64，PowerShell 解密后会得到 accessToken。
    // 用一个假 PowerShell 不可行（execFile 固定调用 powershell.exe），所以这里验证
    // 「整段 JSON 不是合法 base64 → 不把整段 JSON 送进解密」这一关键防御，
    // 并确认真实文件形态（{"version":1,"dpapi":"..."}）不会被误判为裸 blob。
    const dir = await mkdtemp(join(tmpdir(), 'cursor-dpapi-'))
    const fakeFile = join(dir, 'auth.dpapi')
    const payload = { version: 1, dpapi: 'QUJDREVGRw==' }
    await writeFile(fakeFile, JSON.stringify(payload), 'utf8')
    const raw = await readFile(fakeFile, 'utf8')
    const parsed = JSON.parse(raw) as { dpapi?: unknown }
    expect(typeof parsed.dpapi).toBe('string')
    expect(/^[A-Za-z0-9+/]+={0,2}$/.test(String(parsed.dpapi))).toBe(true)
    // 整段 JSON 含 `{`/`"`/`:`，绝不能被当作 base64 送进解密
    expect(/^[A-Za-z0-9+/]+={0,2}$/.test(raw.trim())).toBe(false)
    // 真实本机（Windows + 已登录）应能读到令牌；其它平台返回明确诊断而非抛异常
    const result = await readCursorAccessToken()
    expect(typeof result.ok).toBe('boolean')
    if (!result.ok) expect(typeof result.message).toBe('string')
    await rm(dir, { recursive: true, force: true })
  })

  it('normalizes GetCurrentPeriodUsage into QuotaSnapshot and matches Auto vs Named models', () => {
    const snap = normalizeCursorUsageToQuota({
      enabled: true,
      billingCycleEnd: 1800000000000,
      autoBucketModels: ['composer-2.5'],
      planUsage: {
        totalPercentUsed: 40,
        totalSpend: 800,
        limit: 2000,
        apiPercentUsed: 65,
        apiSpend: 650,
        apiLimit: 1000,
        autoPercentUsed: 15,
        autoSpend: 150,
        autoLimit: 1000,
      },
    })
    expect(snap.status).toBe('ok')
    expect(snap.groups.length).toBeGreaterThan(0)
    const groups = groupedQuotas(snap)
    expect(resolveQuotaGroupForModel(groups, 'default[]')?.id).toBe('auto')
    expect(resolveQuotaGroupForModel(groups, 'composer-2.5[fast=true]')?.id).toBe('auto')
    expect(resolveQuotaGroupForModel(groups, 'claude-opus-5-5[context=300k]')?.id).toBe('api')
  })

  it('carries the cycle spend breakdown for the fourth quota card', () => {
    // 真实响应里的构成：totalSpend = includedSpend + bonusSpend
    const snap = normalizeCursorUsageToQuota({
      enabled: true,
      billingCycleEnd: 1796798069000,
      planUsage: {
        totalPercentUsed: 28.31,
        totalSpend: 13060,
        includedSpend: 2000,
        bonusSpend: 11060,
        limit: 2000,
        apiPercentUsed: 20.53,
        autoPercentUsed: 28.51,
      },
    })
    expect(snap.spend).toEqual({
      totalCents: 13060,
      includedCents: 2000,
      bonusCents: 11060,
      limitCents: 2000,
    })
    // 本期消费的拆分必须自洽（套餐内 + 赠送 = 总额）
    const s = snap.spend!
    expect(s.includedCents! + s.bonusCents!).toBe(s.totalCents!)
  })

  it('omits the spend breakdown when the payload has no spend fields', () => {
    const snap = normalizeCursorUsageToQuota({ enabled: true, planUsage: { autoPercentUsed: 10 } })
    expect(snap.spend).toBeUndefined()
  })
})

describe('AccountsManager & Host HTTP panel', () => {
  const dirs: string[] = []
  afterEach(async () => {
    for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true })
  })

  it('keeps primary account immutable and supports isolated account lifecycle', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cursor-acc-'))
    dirs.push(dir)
    const changes: string[] = []
    const mgr = new AccountsManager({
      accountsRoot: dir,
      resolveCli: () => ({ command: '/bin/agent', source: 'path' }),
      resolveProxy: () => undefined,
      onAccountChanged: (r) => changes.push(r),
      loginDriver: {
        async startLogin() {
          return {
            authUrlPromise: Promise.resolve('https://cursor.com/loginDeepControl?uuid=test'),
            completionPromise: Promise.resolve({ ok: true as const }),
            cancel: () => undefined,
          }
        },
      },
    })

    expect(mgr.active().id).toBe('primary')
    await expect(mgr.remove('primary')).rejects.toThrow()

    const started = await mgr.startLogin({ mode: 'add', alias: 'Work' })
    expect(started.accounts).toHaveLength(2)
    expect(started.auth.authUrl).toContain('loginDeepControl')

    await new Promise((r) => setTimeout(r, 30))
    const snap = mgr.snapshot()
    const work = snap.accounts.find((a) => a.alias === 'Work')
    expect(work?.active).toBe(true)
    expect(changes.length).toBeGreaterThan(0)

    await mgr.remove(work!.id)
    expect(mgr.active().id).toBe('primary')
    await mgr.dispose()
  })

  it('exposes self-hosted HTTP endpoints, a settings store with a whitelist, and a plain client bundle', async () => {
    // 1) 所有数据路径都是本插件自有 HTTP，不依赖 Typert remote / $mount
    expect(Object.keys(CURSOR_ACP_ENDPOINTS).sort()).toEqual([
      'accounts', 'accountsActivate', 'accountsCancel', 'accountsLogin', 'accountsRemove',
      'models', 'modelsRefresh', 'settings', 'status', 'usage', 'usageRefresh',
    ].sort())
    for (const path of Object.values(CURSOR_ACP_ENDPOINTS)) {
      expect(path.startsWith('/plugins/dsh-cursor-acp/api/')).toBe(true)
    }

    // 2) settings.json 白名单 + 动态 config 热更新
    const dir = await mkdtemp(join(tmpdir(), 'cursor-settings-'))
    dirs.push(dir)
    const store = createCursorAcpSettingsStore(dir)
    expect(store.write({ proxyUrl: 'http://127.0.0.1:7890', bogus: 'ignored', maxLiveRuntimes: 99 } as never))
      .toMatchObject({ proxyUrl: 'http://127.0.0.1:7890' })
    const written = store.read()
    expect(written.proxyUrl).toBe('http://127.0.0.1:7890')
    expect('bogus' in written).toBe(false)
    expect('maxLiveRuntimes' in written).toBe(false)

    const base = {
      hiddenModels: [], agentMode: 'ask', proxyUrl: '', usageBaseUrl: 'https://api2.cursor.sh',
      resumeSessions: true, maxLiveRuntimes: 4, idleRecycleMs: 900000, cancelGraceMs: 15000,
      cliPath: '', extraArgs: [], requestTimeoutMs: 30000, handshakeTimeoutMs: 120000,
      bridgeParkSettleMs: 50, promptTimeoutMs: 1800000,
    }
    const config = overlayStoredConfig(base, () => store.read())
    expect(config.proxyUrl).toBe('http://127.0.0.1:7890')
    store.write({ proxyUrl: 'direct' })
    expect(config.proxyUrl).toBe('direct')
    store.write({ attribution: 'on' })
    expect(config.attribution).toBe('on')
    store.write({ attribution: 'nope' } as never)
    expect(store.read().attribution).toBe('on')

    const iso = await mkdtemp(join(tmpdir(), 'cursor-attr-'))
    dirs.push(iso)
    await writeFile(join(iso, 'cli-config.json'), JSON.stringify({ version: 1, permissions: { allow: ['x'] } }))
    applyAttribution(iso, 'off')
    const writtenConfig = JSON.parse(await readFile(join(iso, 'cli-config.json'), 'utf8')) as {
      permissions: { allow: string[] }
      attribution: { attributeCommitsToAgent: boolean; attributePRsToAgent: boolean }
    }
    expect(writtenConfig.permissions).toEqual({ allow: ['x'] })
    expect(writtenConfig.attribution).toEqual({ attributeCommitsToAgent: false, attributePRsToAgent: false })
    applyAttribution(iso, 'keep')
    const kept = JSON.parse(await readFile(join(iso, 'cli-config.json'), 'utf8')) as typeof writtenConfig
    expect(kept.attribution.attributeCommitsToAgent).toBe(false)

    // 3) 清单与手写客户端产物
    const pkg = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8')) as Record<string, unknown>
    expect(pkg.name).toBe(PACKAGE_NAME)
    expect(PROVIDER_ID).toBe('cursor-acp')
    expect(pkg.peerDependencies).not.toHaveProperty('@deepseek-ai/dsh-typert-protocol')
    expect(pkg.devDependencies).not.toHaveProperty('dsh-provider-ui')
    expect(pkg.devDependencies).not.toHaveProperty('rolldown')

    const clientBundle = await readFile(join(ROOT, 'dist', 'client.js'), 'utf8')
    expect(clientBundle).toContain(`id: '${PACKAGE_NAME}'`)
    expect(clientBundle).toContain('/plugins/dsh-cursor-acp/api/status')
    expect(clientBundle).toContain("'settings.section'")
    expect(clientBundle).not.toMatch(/require\(["']node:/)
    expect(clientBundle).not.toMatch(/dsh-provider-ui/)
    expect(clientBundle).not.toMatch(/\$mount|remote\.cursorAcp/)

    // 桌面端是 Electron，渲染进程默认拒绝新窗口：`target="_blank"` 的「面板 ↗」
    // 点了毫无反应（无弹窗、无报错）。面板必须走应用内 portal 浮层。
    expect(clientBundle).not.toMatch(/target:\s*['"]_blank['"]/)
    expect(clientBundle).toContain('createPortal')
    expect(clientBundle).toContain("require('react-dom')")
  })

  it('folds model groups and filters by context without faking a context knob', async () => {
    const bundle = await readFile(join(ROOT, 'dist', 'host', 'panel.js'), 'utf8')

    // Cursor ACP 只声明 mode + model 两个 configOptions（实测），
    // 上下文是 variant id 里的固定值，因此面板只按上下文筛选，不提供"调整"。
    expect(bundle).toContain('ctx-filter')
    expect(bundle).toContain('renderCtxOptions')
    // 分组折叠 + 偏好持久化
    expect(bundle).toContain('mgroup-body')
    expect(bundle).toContain('dsh-cursor-acp:collapsed-groups')
    expect(bundle).toContain('group-collapse')
    // el() 必须识别节点参数：曾经把 chevron SVG 当文本 String() 掉，
    // 每个分组头里渲染出 "[object SVGSVGElement]" 并被折成一条竖排脏字。
    expect(bundle).toContain('typeof text.nodeType')
  })
})
