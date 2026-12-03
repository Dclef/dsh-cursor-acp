/**
 * 持久化 ACP 会话映射表（`sessions.json`，format v1）。
 * 用于 DSH 重启或空闲回收进程后通过 Cursor 官方 `session/load` 接回原对话。
 */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { writeAtomicJson } from '../storage/atomic-json.js'

export interface SessionMapEntry {
  sessionId: string
  modelId: string
  accountId: string
  sentCount: number
  sentHash: string
  outputHash: string
  route: string
  routeSystem: string
  routeVersion: number
  updatedAt: number
  cancelled?: boolean
  inFlight?: boolean
}

interface SessionMapFile {
  format: number
  entries: Record<string, SessionMapEntry>
}

export const SESSION_MAP_FORMAT = 1
export const SESSION_MAP_MAX_ENTRIES = 500
export const SESSION_MAP_TTL_MS = 30 * 24 * 60 * 60 * 1000
const FILE_NAME = 'sessions.json'

function isHash(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
}

export function pruneSessionMap(
  entries: Record<string, SessionMapEntry>,
  options: { maxEntries?: number; ttlMs?: number; now?: number } = {},
): Record<string, SessionMapEntry> {
  const maxEntries = options.maxEntries ?? SESSION_MAP_MAX_ENTRIES
  const ttlMs = options.ttlMs ?? SESSION_MAP_TTL_MS
  const now = options.now ?? Date.now()
  const kept = Object.entries(entries)
    .filter(([, entry]) => !(ttlMs > 0 && entry.updatedAt > 0 && now - entry.updatedAt > ttlMs))
    .sort(([, a], [, b]) => b.updatedAt - a.updatedAt)
  const bounded = maxEntries > 0 && kept.length > maxEntries ? kept.slice(0, maxEntries) : kept
  return Object.fromEntries(bounded)
}

export interface SessionStore {
  load(): Promise<Record<string, SessionMapEntry>>
  get(key: string): Promise<SessionMapEntry | undefined>
  set(key: string, entry: SessionMapEntry): void
  delete(key: string): void
  flush(): Promise<void>
  close(): Promise<void>
}

export function createFileSessionStore(cacheDir: string): SessionStore {
  const filePath = join(cacheDir, FILE_NAME)
  let loaded = false
  let loading: Promise<Record<string, SessionMapEntry>> | undefined
  let entries: Record<string, SessionMapEntry> = {}
  const deletedKeys = new Set<string>()
  let writeChain: Promise<void> = Promise.resolve()
  let dirty = false

  const readFromDisk = async (): Promise<Record<string, SessionMapEntry>> => {
    try {
      const raw = await readFile(filePath, 'utf8')
      const parsed = JSON.parse(raw) as Partial<SessionMapFile>
      if (parsed.format !== SESSION_MAP_FORMAT || !parsed.entries || typeof parsed.entries !== 'object') {
        return {}
      }
      const valid: Record<string, SessionMapEntry> = {}
      for (const [key, row] of Object.entries(parsed.entries)) {
        if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue
        if (!row || typeof row !== 'object') continue
        const r = row as Partial<SessionMapEntry>
        if (
          typeof r.sessionId !== 'string' || !r.sessionId
          || typeof r.modelId !== 'string'
          || typeof r.accountId !== 'string' || !r.accountId
          || !Number.isSafeInteger(r.sentCount) || (r.sentCount ?? -1) < 0
          || !isHash(r.sentHash)
          || !isHash(r.outputHash)
          || !isHash(r.route)
          || !isHash(r.routeSystem)
          || !Number.isSafeInteger(r.routeVersion)
          || typeof r.updatedAt !== 'number'
        ) {
          continue
        }
        valid[key] = {
          sessionId: r.sessionId,
          modelId: r.modelId,
          accountId: r.accountId,
          sentCount: r.sentCount!,
          sentHash: r.sentHash,
          outputHash: r.outputHash,
          route: r.route,
          routeSystem: r.routeSystem,
          routeVersion: r.routeVersion!,
          updatedAt: r.updatedAt,
          ...(r.cancelled === true ? { cancelled: true } : {}),
          ...(r.inFlight === true ? { inFlight: true } : {}),
        }
      }
      return valid
    } catch {
      return {}
    }
  }

  const ensureLoaded = async (): Promise<Record<string, SessionMapEntry>> => {
    if (loaded) return entries
    loading ??= readFromDisk().then((disk) => {
      const merged: Record<string, SessionMapEntry> = { ...disk }
      for (const key of deletedKeys) delete merged[key]
      for (const [key, value] of Object.entries(entries)) merged[key] = value
      entries = pruneSessionMap(merged)
      loaded = true
      return entries
    })
    return loading
  }

  const schedulePersist = (): void => {
    dirty = true
    writeChain = writeChain.then(async () => {
      if (!dirty) return
      await ensureLoaded()
      dirty = false
      const pruned = pruneSessionMap(entries)
      entries = pruned
      await writeAtomicJson(filePath, { format: SESSION_MAP_FORMAT, entries: pruned } satisfies SessionMapFile, 0o600)
    }).catch(() => undefined)
  }

  return {
    load: () => ensureLoaded(),
    async get(key) {
      await ensureLoaded()
      return entries[key]
    },
    set(key, entry) {
      deletedKeys.delete(key)
      entries[key] = entry
      schedulePersist()
    },
    delete(key) {
      deletedKeys.add(key)
      delete entries[key]
      schedulePersist()
    },
    async flush() {
      await writeChain
    },
    async close() {
      await writeChain
    },
  }
}
