/**
 * Host 与 Web Client 共享的纯 DTO 与常量（零 Node 依赖，无 RPC 编解码）。
 */

export const PACKAGE_NAME = 'dsh-bundle-cursor-acp'
export const PROVIDER_ID = 'cursor-acp'
export const SETTINGS_ENTRY_ID = 'llm-cursor-acp'

export type QuotaErrorCode =
  | 'cli-missing'
  | 'token-missing'
  | 'request-failed'
  | 'bad-response'

export interface QuotaBucket {
  name: string
  description?: string
  window?: string
  remainingFraction?: number
  remainingPct?: number
  usedPct?: number
  resetTime?: string
  disabled: boolean
}

export interface QuotaGroup {
  id?: string
  name: string
  description?: string
  models?: string[]
  buckets: QuotaBucket[]
}

export interface QuotaSnapshot {
  status: 'ok' | 'error'
  updatedAt: string
  plan?: string
  billingCycleEnd?: string
  displayMessage?: string
  groups: QuotaGroup[]
  requestedModel?: string
  error?: { code: QuotaErrorCode; message: string }
}

export interface AccountView {
  id: string
  alias: string
  email?: string
  system: boolean
  active: boolean
  ready: boolean
  createdAt: number
}

export type AccountAuthPhase = 'idle' | 'preparing' | 'waiting' | 'done' | 'failed' | 'cancelled'

export interface AccountAuthView {
  phase: AccountAuthPhase
  message?: string
  authUrl?: string
  accountId?: string
  startedAt?: number
}

export interface AccountsResult {
  accounts: AccountView[]
  activeAccountId: string
  auth: AccountAuthView
  cliInstalled: boolean
  cliVersion?: string
  cliPath?: string
  message?: string
}

export interface ModelRowView {
  id: string
  name: string
  contextWindow?: number
}

export interface ModelsResult {
  status: 'ok' | 'error'
  models: ModelRowView[]
  message?: string
}

export interface ReadQuotaRequest {
  force?: boolean
  model?: string
  accountId?: string
}

export interface ListModelsRequest {
  force?: boolean
}

export interface StartLoginRequest {
  mode: 'add' | 'relogin'
  id?: string
  alias?: string
}

export interface AccountIdRequest {
  id: string
}
