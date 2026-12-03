/**
 * 账号元数据持久化存储（`accounts.json`），不含任何凭据或令牌。
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeAtomicJsonSync } from '../storage/atomic-json.js'
import { PRIMARY_ACCOUNT_ID } from './types.js'
import type { AccountsStoreFile, StoredAccountRecord } from './types.js'

const STORE_FORMAT = 1
const STORE_FILE = 'accounts.json'

function defaultPrimary(): StoredAccountRecord {
  return {
    id: PRIMARY_ACCOUNT_ID,
    alias: '主账号（系统登录）',
    system: true,
    createdAt: 0,
    revision: 1,
  }
}

export function loadAccountsStore(accountsRoot: string): AccountsStoreFile {
  const filePath = join(accountsRoot, STORE_FILE)
  try {
    const raw = readFileSync(filePath, 'utf8')
    const parsed = JSON.parse(raw) as Partial<AccountsStoreFile>
    if (parsed.format !== STORE_FORMAT || !Array.isArray(parsed.accounts)) {
      return { format: STORE_FORMAT, activeAccountId: PRIMARY_ACCOUNT_ID, accounts: [defaultPrimary()] }
    }
    const valid: StoredAccountRecord[] = []
    const seen = new Set<string>()
    for (const item of parsed.accounts) {
      if (!item || typeof item.id !== 'string' || !item.id.trim() || seen.has(item.id)) continue
      seen.add(item.id)
      valid.push({
        id: item.id,
        alias: typeof item.alias === 'string' && item.alias.trim() ? item.alias.trim() : item.id,
        ...(typeof item.email === 'string' && item.email.trim() ? { email: item.email.trim() } : {}),
        system: item.id === PRIMARY_ACCOUNT_ID,
        createdAt: typeof item.createdAt === 'number' && Number.isFinite(item.createdAt) ? item.createdAt : 0,
        revision: typeof item.revision === 'number' && Number.isSafeInteger(item.revision) && item.revision > 0 ? item.revision : 1,
      })
    }
    if (!seen.has(PRIMARY_ACCOUNT_ID)) {
      valid.unshift(defaultPrimary())
    }
    const active = typeof parsed.activeAccountId === 'string' && valid.some((a) => a.id === parsed.activeAccountId)
      ? parsed.activeAccountId
      : PRIMARY_ACCOUNT_ID
    return { format: STORE_FORMAT, activeAccountId: active, accounts: valid }
  } catch {
    return { format: STORE_FORMAT, activeAccountId: PRIMARY_ACCOUNT_ID, accounts: [defaultPrimary()] }
  }
}

export function saveAccountsStore(accountsRoot: string, state: AccountsStoreFile): void {
  writeAtomicJsonSync(join(accountsRoot, STORE_FILE), {
    format: STORE_FORMAT,
    activeAccountId: state.activeAccountId,
    accounts: state.accounts,
  }, 0o600)
}
