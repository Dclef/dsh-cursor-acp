/**
 * 多账号状态机（系统主账号 + 隔离文件凭据账号）。
 */
import { randomBytes } from 'node:crypto'
import { rm } from 'node:fs/promises'
import type { AccountAuthView, AccountView } from '../shared/rpc-contract.js'
import type { ResolvedCursorCli } from '../runtime/binary.js'
import { probeCursorStatus, readCursorAccessToken } from '../runtime/cursor-cli.js'
import type { CliRun } from '../runtime/cursor-cli.js'
import type { ProxySettings } from '../runtime/proxy.js'
import { redactSensitiveText } from '../runtime/redact.js'
import type { CursorLoginDriver, LoginSessionHandle } from './login-driver.js'
import { isolatedAccountDir } from './paths.js'
import { loadAccountsStore, saveAccountsStore } from './store.js'
import { PRIMARY_ACCOUNT_ID } from './types.js'
import type { AccountsSnapshot, AccountsStoreFile, ResolvedAccount, StoredAccountRecord } from './types.js'

export interface AccountsManagerOptions {
  accountsRoot: string
  resolveCli: () => ResolvedCursorCli | undefined
  resolveProxy: () => ProxySettings | undefined
  cliRun?: CliRun
  loginDriver?: CursorLoginDriver
  onAccountChanged?: (reason: string) => void
  log?: { info(msg: string): void; warn(msg: string, err?: unknown): void }
}

export class AccountsManager {
  readonly #options: AccountsManagerOptions
  #state: AccountsStoreFile
  readonly #readyCache = new Map<string, boolean>()
  #auth: AccountAuthView = { phase: 'idle' }
  #activeLogin: { accountId: string; handle: LoginSessionHandle } | undefined
  #disposed = false

  constructor(options: AccountsManagerOptions) {
    this.#options = options
    this.#state = loadAccountsStore(options.accountsRoot)
  }

  active(): ResolvedAccount {
    return this.resolve(this.#state.activeAccountId) ?? this.resolve(PRIMARY_ACCOUNT_ID)!
  }

  resolve(id: string): ResolvedAccount | undefined {
    const rec = this.#state.accounts.find((a) => a.id === id)
    if (!rec) return undefined
    const isoDir = rec.system ? undefined : isolatedAccountDir(this.#options.accountsRoot, rec.id)
    return {
      id: rec.id,
      alias: rec.alias,
      ...(rec.email ? { email: rec.email } : {}),
      system: rec.system,
      ready: this.#readyCache.get(rec.id) ?? rec.system,
      revision: rec.revision,
      ...(isoDir ? { isolatedDir: isoDir } : {}),
      createdAt: rec.createdAt,
    }
  }

  snapshot(): AccountsSnapshot {
    const accounts: AccountView[] = this.#state.accounts.map((rec) => ({
      id: rec.id,
      alias: rec.alias,
      ...(rec.email ? { email: rec.email } : {}),
      system: rec.system,
      active: rec.id === this.#state.activeAccountId,
      ready: this.#readyCache.get(rec.id) ?? false,
      createdAt: rec.createdAt,
    }))
    return {
      accounts,
      activeAccountId: this.#state.activeAccountId,
      auth: { ...this.#auth },
    }
  }

  /** 探测全部账号的登录就绪状态与邮箱（只读、零模型消耗）。 */
  async refreshStatus(): Promise<AccountsSnapshot> {
    const cli = this.#options.resolveCli()
    const proxy = this.#options.resolveProxy()
    let storeDirty = false

    await Promise.all(this.#state.accounts.map(async (rec) => {
      const isoDir = rec.system ? undefined : isolatedAccountDir(this.#options.accountsRoot, rec.id)
      const tokenCheck = await readCursorAccessToken({ isolatedAccountDir: isoDir })
      let ready = tokenCheck.ok

      if (cli && this.#options.cliRun) {
        try {
          const status = await probeCursorStatus(this.#options.cliRun, cli, {
            isolatedAccountDir: isoDir,
            proxy,
          })
          ready = status.loggedIn || ready
          if (status.email && status.email !== rec.email) {
            rec.email = status.email
            storeDirty = true
          }
        } catch {
          // 探测失败沿用凭据检查结果
        }
      }
      this.#readyCache.set(rec.id, ready)
    }))

    if (storeDirty) this.#save()
    return this.snapshot()
  }

  async startLogin(input: { mode: 'add' | 'relogin'; id?: string; alias?: string }): Promise<AccountsSnapshot> {
    const cli = this.#options.resolveCli()
    if (!cli || !this.#options.loginDriver) {
      this.#auth = { phase: 'failed', message: '未检测到官方 Cursor CLI，无法发起隔离账号登录' }
      return this.snapshot()
    }

    if (this.#activeLogin) {
      this.#activeLogin.handle.cancel()
      this.#activeLogin = undefined
    }

    let target: StoredAccountRecord
    if (input.mode === 'relogin') {
      const existing = input.id ? this.#state.accounts.find((a) => a.id === input.id) : undefined
      if (!existing || existing.system) {
        throw new Error('仅支持对隔离账号发起重新登录；系统主账号请在终端运行 agent login')
      }
      target = existing
    } else {
      const id = `acc_${Date.now()}_${randomBytes(4).toString('hex')}`
      const alias = input.alias?.trim() || `账号 ${this.#state.accounts.length}`
      target = {
        id,
        alias,
        system: false,
        createdAt: Date.now(),
        revision: 1,
      }
      this.#state.accounts.push(target)
      this.#save()
    }

    const isoDir = isolatedAccountDir(this.#options.accountsRoot, target.id)
    this.#auth = {
      phase: 'preparing',
      accountId: target.id,
      startedAt: Date.now(),
      message: '正在启动官方 Cursor 登录流程…',
    }

    try {
      const loginHandle = await this.#options.loginDriver.startLogin({
        cli,
        isolatedAccountDir: isoDir,
        proxy: this.#options.resolveProxy(),
      })
      this.#activeLogin = { accountId: target.id, handle: loginHandle }

      // 等待登录 URL 出现（最多 15s）后立即返回给 UI 展示链接，同时在后台监听授权完成
      const authUrl = await loginHandle.authUrlPromise
      this.#auth = {
        phase: 'waiting',
        accountId: target.id,
        authUrl,
        startedAt: this.#auth.startedAt ?? Date.now(),
        message: '请在浏览器中打开下方登录链接并确认授权，完成后状态会自动更新',
      }

      void loginHandle.completionPromise.then(async (outcome) => {
        if (this.#activeLogin?.handle === loginHandle) this.#activeLogin = undefined
        if (this.#disposed) return
        if (this.#auth.phase === 'cancelled') return

        if (!outcome.ok) {
          this.#auth = {
            phase: 'failed',
            accountId: target.id,
            message: redactSensitiveText(outcome.message),
          }
          return
        }

        target.revision += 1
        this.#state.activeAccountId = target.id
        this.#readyCache.set(target.id, true)
        this.#save()
        this.#auth = {
          phase: 'done',
          accountId: target.id,
          message: `账号「${target.alias}」已完成登录并切换为当前账号`,
        }
        this.#options.onAccountChanged?.(`login:${target.id}`)
        void this.refreshStatus().catch(() => undefined)
      })
    } catch (error) {
      this.#auth = {
        phase: 'failed',
        accountId: target.id,
        message: redactSensitiveText(error instanceof Error ? error.message : String(error)),
      }
    }

    return this.snapshot()
  }

  cancelLogin(): AccountsSnapshot {
    if (this.#activeLogin) {
      this.#activeLogin.handle.cancel()
      this.#activeLogin = undefined
    }
    this.#auth = { phase: 'cancelled', message: '已取消登录' }
    return this.snapshot()
  }

  activate(id: string): AccountsSnapshot {
    const target = this.#state.accounts.find((a) => a.id === id)
    if (!target) throw new Error(`账号不存在：${id}`)
    if (this.#state.activeAccountId !== target.id) {
      this.#state.activeAccountId = target.id
      this.#save()
      this.#options.onAccountChanged?.(`activate:${target.id}`)
    }
    return this.snapshot()
  }

  async remove(id: string): Promise<AccountsSnapshot> {
    if (id === PRIMARY_ACCOUNT_ID) throw new Error('系统主账号不可删除')
    const index = this.#state.accounts.findIndex((a) => a.id === id)
    if (index === -1) throw new Error(`账号不存在：${id}`)

    if (this.#activeLogin?.accountId === id) {
      this.#activeLogin.handle.cancel()
      this.#activeLogin = undefined
      this.#auth = { phase: 'idle' }
    }

    this.#state.accounts.splice(index, 1)
    this.#readyCache.delete(id)
    const switched = this.#state.activeAccountId === id
    if (switched) this.#state.activeAccountId = PRIMARY_ACCOUNT_ID
    this.#save()

    await rm(isolatedAccountDir(this.#options.accountsRoot, id), { recursive: true, force: true }).catch(() => undefined)
    if (switched) this.#options.onAccountChanged?.(`remove:${id}`)
    return this.snapshot()
  }

  async dispose(): Promise<void> {
    this.#disposed = true
    if (this.#activeLogin) {
      this.#activeLogin.handle.cancel()
      this.#activeLogin = undefined
    }
  }

  #save(): void {
    try {
      saveAccountsStore(this.#options.accountsRoot, this.#state)
    } catch (error) {
      this.#options.log?.warn('cursor-acp: 保存 accounts.json 失败', error)
    }
  }
}
