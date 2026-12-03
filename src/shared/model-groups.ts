/**
 * Host 与 Web Client 共享的模型分组、隐藏列表规范化与额度池匹配（零 Node 依赖）。
 */
import type { QuotaBucket, QuotaSnapshot } from './rpc-contract.js'

const DISPLAY_GROUP_PRIORITY = ['auto', 'claude', 'gpt', 'gemini', 'grok', 'deepseek', 'composer', 'kimi', 'glm'] as const

const CANONICAL_DISPLAY_NAMES: Record<string, string> = {
  auto: 'Auto',
  claude: 'Claude',
  gpt: 'GPT',
  gemini: 'Gemini',
  grok: 'Grok',
  deepseek: 'DeepSeek',
  composer: 'Composer',
  kimi: 'Kimi',
  glm: 'GLM',
  muse: 'Muse',
}

export interface ModelDisplayGroup {
  key: string
  name: string
}

/** 提取 Cursor 参数化模型 ID 的基名（`claude-opus-5-5[context=300k]` → `claude-opus-5-5`）。 */
export function baseModelName(modelId: string): string {
  const trimmed = modelId.trim()
  const bracket = trimmed.indexOf('[')
  return (bracket === -1 ? trimmed : trimmed.slice(0, bracket)).trim()
}

export function modelDisplayGroup(
  id: string | undefined | null,
  fallbackName = '其它',
): ModelDisplayGroup {
  const base = id ? baseModelName(id) : ''
  if (!base) return { key: 'other', name: fallbackName }
  const lower = base.toLowerCase()
  if (lower === 'default' || lower === 'auto') return { key: 'auto', name: 'Auto' }
  if (/claude/i.test(lower)) return { key: 'claude', name: 'Claude' }
  if (/(?:^|[^a-z0-9])gpt(?:[^a-z0-9]|$)/i.test(lower)) return { key: 'gpt', name: 'GPT' }
  if (/gemini/i.test(lower)) return { key: 'gemini', name: 'Gemini' }
  if (/grok/i.test(lower)) return { key: 'grok', name: 'Grok' }
  if (/deepseek/i.test(lower)) return { key: 'deepseek', name: 'DeepSeek' }
  if (/composer/i.test(lower)) return { key: 'composer', name: 'Composer' }
  if (/kimi/i.test(lower)) return { key: 'kimi', name: 'Kimi' }
  if (/glm/i.test(lower)) return { key: 'glm', name: 'GLM' }
  const firstToken = lower.split(/[^a-z0-9]+/).find((token) => /[a-z]/.test(token))
  if (!firstToken) return { key: 'other', name: fallbackName }
  const canonical = CANONICAL_DISPLAY_NAMES[firstToken]
  if (canonical) return { key: firstToken, name: canonical }
  return {
    key: firstToken,
    name: firstToken.charAt(0).toUpperCase() + firstToken.slice(1),
  }
}

export function compareModelDisplayGroups(a: ModelDisplayGroup, b: ModelDisplayGroup): number {
  if (a.key === b.key) return 0
  if (a.key === 'other') return 1
  if (b.key === 'other') return -1
  const ai = (DISPLAY_GROUP_PRIORITY as readonly string[]).indexOf(a.key)
  const bi = (DISPLAY_GROUP_PRIORITY as readonly string[]).indexOf(b.key)
  if (ai !== -1 && bi !== -1) return ai - bi
  if (ai !== -1) return -1
  if (bi !== -1) return 1
  return a.name.localeCompare(b.name)
}

export function canonicalHiddenModels(input: unknown): string[] {
  if (!Array.isArray(input)) return []
  const unique = new Set<string>()
  for (const item of input) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (trimmed) unique.add(trimmed)
  }
  return [...unique].sort()
}

/**
 * 隐藏列表归一化成 family 集合。
 *
 * 隐藏项可能写成 bracket variant（`claude-opus-4-6[thinking=true,context=200k,effort=high]`）
 * 或裸 family 名（`claude-opus-4-6`），两种写法必须等价，否则切换名册形态后
 * 之前隐藏的模型会全部重新出现。
 */
export function hiddenFamilies(input: unknown): Set<string> {
  const out = new Set<string>()
  for (const id of canonicalHiddenModels(input)) {
    out.add(id)
    out.add(baseModelName(id))
  }
  return out
}

export function sameHiddenModels(a: unknown, b: unknown): boolean {
  const left = canonicalHiddenModels(a)
  const right = canonicalHiddenModels(b)
  if (left.length !== right.length) return false
  return left.every((value, index) => value === right[index])
}

export interface GroupedQuotaEntry {
  key: string
  id?: string
  name: string
  description?: string
  models: string[]
  buckets: QuotaBucket[]
}

export function groupedQuotas(
  data: QuotaSnapshot | null | undefined,
  fallbackOtherName = '额度',
): GroupedQuotaEntry[] {
  const entries = new Map<string, GroupedQuotaEntry>()
  for (const group of data?.groups ?? []) {
    const id = group.id?.trim() || undefined
    const name = group.name?.trim() || fallbackOtherName
    const key = (id ?? name).toLowerCase()
    const buckets = Array.isArray(group.buckets) ? group.buckets : []
    const models = Array.isArray(group.models)
      ? group.models.filter((m): m is string => typeof m === 'string' && m.trim().length > 0)
      : []
    const existing = entries.get(key)
    if (existing) {
      existing.buckets.push(...buckets)
      for (const m of models) {
        if (!existing.models.includes(m)) existing.models.push(m)
      }
      continue
    }
    entries.set(key, {
      key,
      ...(id ? { id } : {}),
      name,
      ...(group.description ? { description: group.description } : {}),
      models,
      buckets: [...buckets],
    })
  }
  return [...entries.values()]
}

/**
 * 为指定 Cursor 模型解析最相关的额度池：
 * - `default[]` / `auto` 或属于 `autoBucketModels` → 命中 `auto` 组；
 * - 其他命名模型 → 命中 `api` 组（其次 `total` 组）。
 */
export function resolveQuotaGroupForModel(
  groups: readonly GroupedQuotaEntry[],
  modelId: string | undefined,
): GroupedQuotaEntry | undefined {
  if (groups.length === 0) return undefined
  const base = modelId ? baseModelName(modelId).toLowerCase() : ''
  if (base) {
    const explicit = groups.find((group) =>
      group.models.some((candidate) => baseModelName(candidate).toLowerCase() === base),
    )
    if (explicit) return explicit
  }
  const isAuto = base === '' || base === 'default' || base === 'auto'
  if (isAuto) {
    return groups.find((g) => g.id === 'auto') ?? groups.find((g) => g.id === 'total') ?? groups[0]
  }
  return groups.find((g) => g.id === 'api') ?? groups.find((g) => g.id === 'total') ?? groups[0]
}
