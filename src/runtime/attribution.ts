/**
 * Agent 模式提交时，Cursor 默认会在 commit / PR 上署名。
 * 开关只在 `cli-config.json` 的 `attribution` 里。
 * ACP 进程用隔离的 `CURSOR_CONFIG_DIR`，读不到用户的 `~/.cursor`，所以要写进那个隔离目录。
 * 只改这两个键，其余原样留下。文件解析不了就不动。
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeAtomicJsonSync } from '../storage/atomic-json.js'

const FILE = 'cli-config.json'

export function applyAttribution(configDir: string, choice: string | undefined): void {
  if (choice !== 'off' && choice !== 'on') return
  const desired = choice === 'on'
  const path = join(configDir, FILE)
  let raw: Record<string, unknown>
  if (existsSync(path)) {
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
      raw = parsed as Record<string, unknown>
    } catch {
      return
    }
  } else {
    raw = { version: 1 }
  }
  const block = raw.attribution && typeof raw.attribution === 'object' && !Array.isArray(raw.attribution)
    ? { ...(raw.attribution as Record<string, unknown>) }
    : {}
  if (block.attributeCommitsToAgent === desired && block.attributePRsToAgent === desired) return
  block.attributeCommitsToAgent = desired
  block.attributePRsToAgent = desired
  raw.attribution = block
  writeAtomicJsonSync(path, raw)
}
