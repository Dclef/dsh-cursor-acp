/**
 * 隔离账号目录路径约定（默认 `~/.cursor-acp-accounts`）。
 */
import { homedir as osHomedir } from 'node:os'
import { join } from 'node:path'

export function resolveAccountsDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
  home: string = osHomedir(),
): string {
  const override = env.CURSOR_ACP_ACCOUNTS_DIR?.trim()
  if (override) return override
  const baseHome = env.HOME?.trim() || env.USERPROFILE?.trim() || home
  return join(baseHome, '.cursor-acp-accounts')
}

export function isolatedAccountDir(accountsRoot: string, accountId: string): string {
  const safe = accountId.replace(/[^A-Za-z0-9._-]/g, '_')
  return join(accountsRoot, safe)
}
