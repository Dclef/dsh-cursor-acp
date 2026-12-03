/**
 * 多账号领域类型。
 */
import type { AccountAuthView, AccountView } from '../shared/rpc-contract.js'

export const PRIMARY_ACCOUNT_ID = 'primary'

export interface StoredAccountRecord {
  id: string
  alias: string
  email?: string
  system: boolean
  createdAt: number
  revision: number
}

export interface AccountsStoreFile {
  format: number
  activeAccountId: string
  accounts: StoredAccountRecord[]
}

export interface ResolvedAccount {
  id: string
  alias: string
  email?: string
  system: boolean
  ready: boolean
  revision: number
  /** 隔离账号目录；系统主账号为 undefined（沿用本机真实登录态）。 */
  isolatedDir?: string
  createdAt: number
}

export interface AccountsSnapshot {
  accounts: AccountView[]
  activeAccountId: string
  auth: AccountAuthView
}
