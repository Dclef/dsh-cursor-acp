/**
 * 面板拥有的设置文件：`<cacheDir>/settings.json`。
 * 只接受白名单字段；非法值整键丢弃，不把坏数据写进运行时。
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeAtomicJsonSync } from '../storage/atomic-json.js'

export interface CursorAcpStoredSettings {
  hiddenModels?: string[]
  agentMode?: string
  attribution?: 'off' | 'on' | 'keep'
  cliPath?: string
  proxyUrl?: string
  usageBaseUrl?: string
  resumeSessions?: boolean
  maxLiveRuntimes?: number
  idleRecycleMs?: number
  cancelGraceMs?: number
}

export interface CursorAcpSettingsStore {
  read(): CursorAcpStoredSettings
  write(patch: Partial<CursorAcpStoredSettings>): CursorAcpStoredSettings
}

const SETTINGS_FILE = 'settings.json'
const STRING_KEYS = ['agentMode', 'cliPath', 'proxyUrl', 'usageBaseUrl'] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function integerInRange(value: unknown, min: number, max: number): number | undefined {
  if (typeof value !== 'number' || !Number.isInteger(value)) return undefined
  if (value < min || value > max) return undefined
  return value
}

function hiddenModelsOf(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) return undefined
  const seen = new Set<string>()
  const next: string[] = []
  for (const item of value) {
    const trimmed = item.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    next.push(trimmed)
  }
  return next
}

/** 从任意 JSON 值里抽出合法字段。缺失或类型不对的键不会出现在结果里。 */
export function normalizeCursorAcpSettings(input: unknown): CursorAcpStoredSettings {
  if (!isRecord(input)) return {}
  const next: CursorAcpStoredSettings = {}
  if ('hiddenModels' in input) {
    const hidden = hiddenModelsOf(input.hiddenModels)
    if (hidden !== undefined) next.hiddenModels = hidden
  }
  for (const key of STRING_KEYS) {
    if (key in input && typeof input[key] === 'string') next[key] = input[key].trim()
  }
  if (input.attribution === 'off' || input.attribution === 'on' || input.attribution === 'keep') {
    next.attribution = input.attribution
  }
  if ('resumeSessions' in input && typeof input.resumeSessions === 'boolean') {
    next.resumeSessions = input.resumeSessions
  }
  const maxLiveRuntimes = 'maxLiveRuntimes' in input ? integerInRange(input.maxLiveRuntimes, 1, 8) : undefined
  if (maxLiveRuntimes !== undefined) next.maxLiveRuntimes = maxLiveRuntimes
  const idleRecycleMs = 'idleRecycleMs' in input ? integerInRange(input.idleRecycleMs, 0, 3_600_000) : undefined
  if (idleRecycleMs !== undefined) next.idleRecycleMs = idleRecycleMs
  const cancelGraceMs = 'cancelGraceMs' in input ? integerInRange(input.cancelGraceMs, 0, 60_000) : undefined
  if (cancelGraceMs !== undefined) next.cancelGraceMs = cancelGraceMs
  return next
}

export function createCursorAcpSettingsStore(cacheDir: string): CursorAcpSettingsStore {
  const filePath = join(cacheDir, SETTINGS_FILE)

  const read = (): CursorAcpStoredSettings => {
    try {
      return normalizeCursorAcpSettings(JSON.parse(readFileSync(filePath, 'utf8')))
    } catch {
      return {}
    }
  }

  const write = (patch: Partial<CursorAcpStoredSettings>): CursorAcpStoredSettings => {
    const next: CursorAcpStoredSettings = { ...read(), ...normalizeCursorAcpSettings(patch) }
    writeAtomicJsonSync(filePath, next)
    return next
  }

  return { read, write }
}
