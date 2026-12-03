/**
 * Cursor ACP 模型目录存储（内存 + `catalog.json` 持久化缓存）。
 *
 * - 从 ACP `session/new` / `session/load` 的 `configOptions`（`category === 'model'`）与
 *   `models.availableModels` 观测权威模型清单（每条都是 Cursor 自己接受的参数化 variant id）。
 * - 对外按 **family（去掉 `[...]` 的基名）** 聚合：DSH 模型选择器每个 family 一行，
 *   该 family 在名册里真实存在的 `reasoning_effort` / `reasoning` / `effort` 取值作为可选档位。
 * - **诚实原则**：档位只来自名册里真实存在的 variant。构造名册外的 id 会让 Cursor
 *   `session/set_config_option` 挂死（2026-12-04 实测），因此绝不虚构档位。
 */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { SessionConfigOption, SessionConfigSelectGroup, SessionConfigSelectOption } from '@agentclientprotocol/sdk'
import type { LlmModelInfo, LlmReasoningEffortInfo, LlmResolvedModelInfo, ModelModality } from '@deepseek-ai/dsh-llm'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { baseModelName, hiddenFamilies } from '../shared/model-groups.js'
import { writeAtomicJson } from '../storage/atomic-json.js'

const CATALOG_FILE = 'catalog.json'
const CATALOG_FORMAT = 4

/** 档位参数的三种拼写，按出现概率从高到低。 */
const EFFORT_KEY_PATTERN = /(?:^|[,[])\s*(?:reasoning_effort|reasoning|effort)\s*=\s*([A-Za-z][A-Za-z-]*)/i

/** 档位由低到高的展示顺序（仅用于排序，不代表模型一定支持全部）。 */
const EFFORT_ORDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'extra-high']

/**
 * 名册（含 `cursor/list_available_models`）完全没给上下文时的保守下限。
 *
 * DSH 的 compaction 需要 `contextWindow` 才能算出容量，缺了会直接拒绝切换模型
 * （`compaction-basic: no context capacity`）。Cursor 对这类模型不发布窗口值，
 * 这里按 200k 兜底：**低于**多数模型的真实窗口，所以只会更早压缩，不会超发。
 */
const FALLBACK_CONTEXT_WINDOW = 200_000

export interface CatalogModelEntry {
  id: string
  name: string
  description?: string
  contextWindow?: number
}

/** 一个 family = 一个基名 + 名册里真实存在的所有变体。 */
export interface CatalogFamily {
  /** 去掉 `[...]` 的基名，作为 DSH 模型 id。 */
  id: string
  name: string
  description?: string
  contextWindow?: number
  variants: CatalogModelEntry[]
  /** 参数化档位（有则优先于从 variant id 解析出的单一档）。 */
  efforts?: string[]
  /** 名册里 `fast` 当前为开（Grok 的 Fast 模式）。 */
  fast?: boolean
}

/** 参数化选档：一个 family 的 `thought_level` 配置项（来自 `cursor/list_available_models`）。 */
export interface CatalogEffortSpec {
  configId: string
  defaultValue?: string
  options: ReadonlyArray<{ value: string; name: string }>
}

interface CatalogCacheFile {
  format: number
  models: CatalogModelEntry[]
  efforts?: Array<{ family: string } & CatalogEffortSpec>
  /** 当前开着 Fast 的 family。缺这个字段表示还没扫过，启动时要补拉一次。 */
  fast?: string[]
}

/** 解析 Cursor 参数化模型 ID 中的上下文窗口标记（`context=300k` / `context=1m`）。 */
export function parseContextWindowFromModelId(modelId: string): number | undefined {
  const match = /(?:^|[,[])\s*context\s*=\s*(\d+(?:\.\d+)?)\s*([km])\b/i.exec(modelId)
  if (!match) return undefined
  const num = Number(match[1])
  if (!Number.isFinite(num) || num <= 0) return undefined
  const unit = match[2]!.toLowerCase()
  return Math.round(num * (unit === 'm' ? 1_000_000 : 1_000))
}

/** 解析 Cursor 参数化模型 ID 里的推理档位（`[effort=high]` / `[reasoning_effort=low]`）。 */
export function parseEffortFromModelId(modelId: string): string | undefined {
  const match = EFFORT_KEY_PATTERN.exec(modelId)
  if (!match) return undefined
  const value = match[1]?.toLowerCase().trim()
  return value ? value : undefined
}

/** family 基名（导出给 adapter / panel 复用）。 */
export function familyOfModelId(modelId: string): string {
  return baseModelName(modelId) || modelId
}

function flattenSelectOptions(
  options: readonly (SessionConfigSelectOption | SessionConfigSelectGroup)[],
): SessionConfigSelectOption[] {
  const out: SessionConfigSelectOption[] = []
  for (const item of options) {
    if ('options' in item && Array.isArray(item.options)) {
      out.push(...item.options)
    } else if ('value' in item && typeof item.value === 'string') {
      out.push(item as SessionConfigSelectOption)
    }
  }
  return out
}

function effortRank(effort: string): number {
  const idx = EFFORT_ORDER.indexOf(effort)
  return idx === -1 ? EFFORT_ORDER.length + 1 : idx
}

export interface CatalogStoreOptions {
  cacheDir?: string
  readHiddenModels?: () => readonly string[] | undefined
  onCatalogChanged?: () => void
}

export class CatalogStore {
  readonly #options: CatalogStoreOptions
  readonly #models = new Map<string, CatalogModelEntry>()
  readonly #efforts = new Map<string, CatalogEffortSpec>()
  readonly #fast = new Set<string>()
  #fastKnown = false
  #imageSupported: boolean | undefined
  #cacheLoaded = false
  #cacheLoading: Promise<void> | undefined
  #writes: Promise<void> = Promise.resolve()

  constructor(options: CatalogStoreOptions = {}) {
    this.#options = options
  }

  get imageSupported(): boolean | undefined { return this.#imageSupported }
  /** variant 总数（名册原始条数）。 */
  get size(): number { return this.#models.size }

  async flush(): Promise<void> {
    await this.#writes
  }

  setImageSupported(supported: boolean | undefined): void {
    if (this.#imageSupported === supported) return
    this.#imageSupported = supported
    this.#options.onCatalogChanged?.()
  }

  /** 从 `session/new` / `session/load` / `config_option_update` 观测模型目录。 */
  observeSessionResponse(response: {
    configOptions?: readonly SessionConfigOption[] | null
    models?: { availableModels?: readonly { modelId: string; name?: string; description?: string | null }[] } | null
  }): boolean {
    const next = new Map<string, CatalogModelEntry>()

    const modelOption = response.configOptions?.find((opt) =>
      opt.type === 'select' && (opt.category === 'model' || opt.id === 'model'),
    )
    if (modelOption && modelOption.type === 'select') {
      for (const opt of flattenSelectOptions(modelOption.options)) {
        const id = opt.value.trim()
        if (!id) continue
        const contextWindow = parseContextWindowFromModelId(id)
        next.set(id, {
          id,
          name: opt.name?.trim() || baseModelName(id) || id,
          ...(opt.description ? { description: opt.description } : {}),
          ...(contextWindow !== undefined ? { contextWindow } : {}),
        })
      }
    }

    for (const item of response.models?.availableModels ?? []) {
      const id = item.modelId?.trim()
      if (!id || next.has(id)) continue
      const contextWindow = parseContextWindowFromModelId(id)
      next.set(id, {
        id,
        name: item.name?.trim() || baseModelName(id) || id,
        ...(item.description ? { description: item.description } : {}),
        ...(contextWindow !== undefined ? { contextWindow } : {}),
      })
    }

    if (next.size === 0) return false
    // 参数化会话每次 `session/new` 都返回不带 `[context=…]` 的裸名。已经补回来的
    // 上下文窗口必须保住，否则每开一个新进程就把容量丢一次，DSH 会因为
    // 「没有上下文容量」而放弃压缩。
    this.#inheritContext(next)
    if (sameModelMap(this.#models, next)) return false
    // 参数化名册只有 family 基名。不要用它覆盖已经缓存的 bracket variant，
    // 否则面板上的上下文标记和隐藏表会对不上。
    if (this.#models.size > 0 && !mapHasBracket(next) && mapHasBracket(this.#models)) return false
    this.#models.clear()
    for (const [id, entry] of next) this.#models.set(id, entry)
    this.#enqueueSave()
    this.#options.onCatalogChanged?.()
    return true
  }

  /**
   * 记下 `cursor/list_available_models` 给出的真实档位。
   * 只收录 `thought_level`（或 id 为 reasoning/effort）且至少两个取值的配置项。
   */
  observeEffortListing(raw: unknown): boolean {
    const models = listingModels(raw)
    if (models.length === 0) return false
    let changed = false
    const nextFast = new Set<string>()
    for (const model of models) {
      const family = familyOfModelId(model.value)
      if (!family) continue
      if (fastEnabled(model) === true) nextFast.add(family)
      // 参数化名册的 model id 不带 `[context=…]`，上下文只能从这里补回来。
      const contextWindow = contextWindowOf(model)
      if (contextWindow !== undefined) {
        for (const [id, entry] of [...this.#models]) {
          if (familyOfModelId(id) !== family || entry.contextWindow === contextWindow) continue
          this.#models.set(id, { ...entry, contextWindow })
          changed = true
        }
      }
      const spec = effortSpecOf(model)
      const prev = this.#efforts.get(family)
      if (spec) {
        if (!sameEffortSpec(prev, spec)) {
          this.#efforts.set(family, spec)
          changed = true
        }
      }
    }
    if (!this.#fastKnown || !sameStringSet(this.#fast, nextFast)) {
      this.#fast.clear()
      for (const family of nextFast) this.#fast.add(family)
      this.#fastKnown = true
      changed = true
    }
    if (!changed) return false
    this.#enqueueSave()
    this.#options.onCatalogChanged?.()
    return true
  }

  /** 把已知的上下文窗口按 family 抄给新名册里缺这个字段的条目。 */
  #inheritContext(next: Map<string, CatalogModelEntry>): void {
    if (this.#models.size === 0) return
    const known = new Map<string, number>()
    for (const entry of this.#models.values()) {
      if (entry.contextWindow === undefined) continue
      const family = familyOfModelId(entry.id)
      const prev = known.get(family)
      known.set(family, prev === undefined ? entry.contextWindow : Math.max(prev, entry.contextWindow))
    }
    if (known.size === 0) return
    for (const [id, entry] of next) {
      if (entry.contextWindow !== undefined) continue
      const inherited = known.get(familyOfModelId(id))
      if (inherited === undefined) continue
      next.set(id, { ...entry, contextWindow: inherited })
    }
  }

  /** 该 family 是否有参数化档位（决定 set_config_option 走 family 名而不是 bracket variant）。 */
  async hasEffortSpec(family: string): Promise<boolean> {
    await this.#ensureCacheLoaded()
    return this.#efforts.has(familyOfModelId(family))
  }

  /** 缓存里是否已经有任何档位信息（决定启动时要不要补拉一次目录）。 */
  async hasAnyEffortSpec(): Promise<boolean> {
    await this.#ensureCacheLoaded()
    return this.#efforts.size > 0
  }

  /** 缓存是否已经扫过 `fast`。老缓存没有这个字段时要补拉一次。 */
  async hasFastScan(): Promise<boolean> {
    await this.#ensureCacheLoaded()
    return this.#fastKnown
  }

  /**
   * 把 DSH 档位解析成参数化配置项的真实取值。
   * 名册里没有的档位返回 undefined，调用方不得自行拼 id。
   */
  async resolveEffort(family: string, effort?: string): Promise<{ configId: string; value: string } | undefined> {
    await this.#ensureCacheLoaded()
    if (!effort) return undefined
    const spec = this.#efforts.get(familyOfModelId(family))
    if (!spec) return undefined
    const target = effort.toLowerCase()
    const hit = spec.options.find((option) => option.value.toLowerCase() === target)
    if (!hit) return undefined
    return { configId: spec.configId, value: hit.value }
  }

  /** 名册原始 variant 列表（面板诊断用）。 */
  async listAllModels(provider: string): Promise<readonly CatalogModelEntry[]> {
    await this.#ensureCacheLoaded()
    void provider
    return [...this.#models.values()]
  }

  /** 按 family 聚合后的完整列表（含被隐藏的，面板用）。 */
  async listFamilies(): Promise<readonly CatalogFamily[]> {
    await this.#ensureCacheLoaded()
    const groups = new Map<string, CatalogModelEntry[]>()
    for (const entry of this.#models.values()) {
      const key = familyOfModelId(entry.id)
      const bucket = groups.get(key)
      if (bucket) bucket.push(entry)
      else groups.set(key, [entry])
    }
    const out: CatalogFamily[] = []
    for (const [id, variants] of groups) {
      variants.sort((a, b) => effortRank(parseEffortFromModelId(a.id) ?? '') - effortRank(parseEffortFromModelId(b.id) ?? ''))
      const first = variants[0]!
      const contextWindow = variants.reduce<number | undefined>(
        (max, v) => (v.contextWindow !== undefined && (max === undefined || v.contextWindow > max) ? v.contextWindow : max),
        undefined,
      )
      const spec = this.#efforts.get(id)
      const efforts = spec ? sortEffortValues(spec.options.map((option) => option.value)) : undefined
      out.push({
        id,
        name: first.name,
        ...(first.description ? { description: first.description } : {}),
        ...(contextWindow !== undefined ? { contextWindow } : {}),
        variants,
        ...(efforts && efforts.length > 0 ? { efforts } : {}),
        ...(this.#fast.has(id) ? { fast: true } : {}),
      })
    }
    return out
  }

  async listVisibleModels(provider: string): Promise<readonly LlmModelInfo[]> {
    await this.#ensureCacheLoaded()
    const hidden = hiddenFamilies(this.#options.readHiddenModels?.())
    const modalities = this.#inputModalities()
    const families = await this.listFamilies()
    const result: LlmModelInfo[] = []
    for (const family of families) {
      if (this.#isHidden(family, hidden)) continue
      result.push({
        provider,
        id: family.id,
        name: family.name,
        ...(family.description ? { description: family.description } : {}),
        ...(modalities ? { inputModalities: modalities } : {}),
      })
    }
    return result
  }

  async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    await this.#ensureCacheLoaded()
    const familyId = familyOfModelId(model)
    const variants = this.#variantsOfFamily(familyId)
    const primary = variants[0] ?? this.#models.get(model)
    const contextWindow = variants.reduce<number | undefined>(
      (max, v) => (v.contextWindow !== undefined && (max === undefined || v.contextWindow > max) ? v.contextWindow : max),
      undefined,
    ) ?? primary?.contextWindow ?? parseContextWindowFromModelId(model)
    const modalities = this.#inputModalities()
    const spec = this.#efforts.get(familyId)
    const efforts = spec ? this.#effortsFromSpec(spec) : this.#effortsOf(variants)
    const defaultEffort = spec?.defaultValue && efforts.some((effort) => effort.id === spec.defaultValue)
      ? ReasoningEffortId(spec.defaultValue)
      : efforts[0]?.id
    return {
      provider,
      id: familyId,
      name: primary?.name ?? familyId,
      ...(primary?.description ? { description: primary.description } : {}),
      ...(modalities ? { inputModalities: modalities } : {}),
      ...(contextWindow !== undefined ? { context: { contextWindow } } : { context: { contextWindow: FALLBACK_CONTEXT_WINDOW } }),
      ...(efforts.length > 0 && defaultEffort
        ? { reasoning: { efforts, defaultEffort } }
        : {}),
    }
  }

  /**
   * 把 `(family, 档位)` 解析成 Cursor 名册里真实存在的 variant id。
   * 找不到对应档位时回落到该 family 的首个 variant（绝不构造名册外 id）。
   */
  async resolveVariant(family: string, effort?: string): Promise<string> {
    await this.#ensureCacheLoaded()
    const familyId = familyOfModelId(family)
    const variants = this.#variantsOfFamily(familyId)
    if (variants.length === 0) return family
    if (!effort) return variants[0]!.id
    const target = effort.toLowerCase()
    const hit = variants.find((v) => (parseEffortFromModelId(v.id) ?? '').toLowerCase() === target)
    return (hit ?? variants[0]!).id
  }

  /** 该 family 是否被隐藏：隐藏表里的 bracket variant 与裸名等价。 */
  #isHidden(family: CatalogFamily, hidden: ReadonlySet<string>): boolean {
    if (hidden.has(family.id)) return true
    return family.variants.some((variant) => hidden.has(variant.id))
  }

  #variantsOfFamily(familyId: string): CatalogModelEntry[] {
    const out: CatalogModelEntry[] = []
    for (const entry of this.#models.values()) {
      if (familyOfModelId(entry.id) === familyId) out.push(entry)
    }
    out.sort((a, b) => effortRank(parseEffortFromModelId(a.id) ?? '') - effortRank(parseEffortFromModelId(b.id) ?? ''))
    return out
  }

  #effortsFromSpec(spec: CatalogEffortSpec): LlmReasoningEffortInfo[] {
    const sorted = [...spec.options].sort((a, b) => effortRank(a.value.toLowerCase()) - effortRank(b.value.toLowerCase()))
    return sorted.map((option) => ({
      id: ReasoningEffortId(option.value),
      name: option.name.trim() || option.value.toUpperCase(),
    }))
  }

  #effortsOf(variants: readonly CatalogModelEntry[]): LlmReasoningEffortInfo[] {
    const seen = new Set<string>()
    const out: LlmReasoningEffortInfo[] = []
    for (const variant of variants) {
      const effort = parseEffortFromModelId(variant.id)
      if (!effort || seen.has(effort)) continue
      seen.add(effort)
      out.push({ id: ReasoningEffortId(effort), name: effort.toUpperCase() })
    }
    return out.sort((a, b) => effortRank(a.id) - effortRank(b.id))
  }

  #inputModalities(): readonly ModelModality[] | undefined {
    if (this.#imageSupported === true) return ['text', 'image']
    if (this.#imageSupported === false) return ['text']
    return undefined
  }

  async #ensureCacheLoaded(): Promise<void> {
    if (this.#cacheLoaded || !this.#options.cacheDir) {
      this.#cacheLoaded = true
      return
    }
    this.#cacheLoading ??= (async () => {
      try {
        const raw = await readFile(join(this.#options.cacheDir!, CATALOG_FILE), 'utf8')
        const parsed = JSON.parse(raw) as Partial<CatalogCacheFile>
        if ((parsed.format === 1 || parsed.format === CATALOG_FORMAT) && Array.isArray(parsed.models)) {
          for (const item of parsed.models) {
            if (!item || typeof item.id !== 'string' || !item.id.trim()) continue
            if (this.#models.has(item.id)) continue
            const cw = typeof item.contextWindow === 'number' && Number.isFinite(item.contextWindow)
              ? item.contextWindow
              : parseContextWindowFromModelId(item.id)
            this.#models.set(item.id, {
              id: item.id,
              name: typeof item.name === 'string' && item.name.trim() ? item.name.trim() : baseModelName(item.id) || item.id,
              ...(typeof item.description === 'string' ? { description: item.description } : {}),
              ...(cw !== undefined ? { contextWindow: cw } : {}),
            })
          }
          for (const spec of parsed.efforts ?? []) {
            if (!spec || typeof spec.family !== 'string' || typeof spec.configId !== 'string') continue
            const options = Array.isArray(spec.options)
              ? spec.options.filter((option) => option && typeof option.value === 'string' && option.value.trim())
              : []
            if (options.length < 2) continue
            const family = familyOfModelId(spec.family)
            if (this.#efforts.has(family)) continue
            this.#efforts.set(family, {
              configId: spec.configId,
              ...(typeof spec.defaultValue === 'string' ? { defaultValue: spec.defaultValue } : {}),
              options: options.map((option) => ({
                value: option.value.trim(),
                name: typeof option.name === 'string' && option.name.trim() ? option.name.trim() : option.value.trim().toUpperCase(),
              })),
            })
          }
          if (Array.isArray(parsed.fast)) {
            this.#fastKnown = true
            for (const family of parsed.fast) {
              if (typeof family === 'string' && family.trim()) this.#fast.add(familyOfModelId(family))
            }
          }
        }
      } catch {
        // 缓存缺失或损坏静默忽略
      } finally {
        this.#cacheLoaded = true
      }
    })()
    await this.#cacheLoading
  }

  #enqueueSave(): void {
    if (!this.#options.cacheDir) return
    this.#writes = this.#writes.then(async () => {
      await this.#ensureCacheLoaded()
      if (this.#models.size === 0) return
      const payload: CatalogCacheFile = {
        format: CATALOG_FORMAT,
        models: [...this.#models.values()],
        efforts: [...this.#efforts.entries()].map(([family, spec]) => ({
          family,
          configId: spec.configId,
          ...(spec.defaultValue ? { defaultValue: spec.defaultValue } : {}),
          options: spec.options.map((option) => ({ value: option.value, name: option.name })),
        })),
        ...(this.#fastKnown ? { fast: [...this.#fast] } : {}),
      }
      await writeAtomicJson(join(this.#options.cacheDir!, CATALOG_FILE), payload, 0o600)
    }).catch(() => undefined)
  }
}

function mapHasBracket(models: ReadonlyMap<string, CatalogModelEntry>): boolean {
  for (const id of models.keys()) {
    if (id.includes('[')) return true
  }
  return false
}

function sortEffortValues(values: readonly string[]): string[] {
  return [...values].sort((a, b) => effortRank(a.toLowerCase()) - effortRank(b.toLowerCase()))
}

function sameEffortSpec(a: CatalogEffortSpec | undefined, b: CatalogEffortSpec): boolean {
  if (!a || a.configId !== b.configId || a.defaultValue !== b.defaultValue || a.options.length !== b.options.length) return false
  return a.options.every((option, index) => option.value === b.options[index]?.value && option.name === b.options[index]?.name)
}

interface ListingModel {
  value: string
  configOptions?: readonly {
    id?: string
    category?: string
    currentValue?: string
    options?: readonly { value?: string; name?: string }[]
  }[]
}

function listingModels(raw: unknown): ListingModel[] {
  if (!raw || typeof raw !== 'object') return []
  const models = (raw as { models?: unknown }).models
  if (!Array.isArray(models)) return []
  const out: ListingModel[] = []
  for (const item of models) {
    if (!item || typeof item !== 'object') continue
    const value = (item as { value?: unknown }).value
    if (typeof value !== 'string' || !value.trim()) continue
    const configOptions = (item as { configOptions?: unknown }).configOptions
    out.push({
      value: value.trim(),
      ...(Array.isArray(configOptions) ? { configOptions: configOptions as ListingModel['configOptions'] } : {}),
    })
  }
  return out
}

/** 从 `context` 配置项取当前上下文窗口（`256k` → 256000）。 */
function contextWindowOf(model: ListingModel): number | undefined {
  const option = model.configOptions?.find((entry) => (entry.id ?? '').trim().toLowerCase() === 'context')
  if (!option) return undefined
  const parse = (token: string | undefined): number | undefined => {
    if (typeof token !== 'string') return undefined
    const match = /^(\d+(?:\.\d+)?)\s*([km])?$/i.exec(token.trim())
    if (!match) return undefined
    const num = Number(match[1])
    if (!Number.isFinite(num) || num <= 0) return undefined
    const unit = (match[2] ?? '').toLowerCase()
    return Math.round(num * (unit === 'm' ? 1_000_000 : unit === 'k' ? 1_000 : 1))
  }
  const current = parse(option.currentValue)
  if (current !== undefined) return current
  let max: number | undefined
  for (const item of option.options ?? []) {
    const parsed = parse(item.value)
    if (parsed !== undefined && (max === undefined || parsed > max)) max = parsed
  }
  return max
}

function fastEnabled(model: ListingModel): boolean | undefined {
  const option = model.configOptions?.find((entry) => (entry.id ?? '').trim().toLowerCase() === 'fast')
  const current = typeof option?.currentValue === 'string' ? option.currentValue.trim().toLowerCase() : ''
  if (current === 'true' || current === 'false') return current === 'true'
  return undefined
}

function sameStringSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false
  for (const value of a) if (!b.has(value)) return false
  return true
}

function effortSpecOf(model: ListingModel): CatalogEffortSpec | undefined {
  const option = model.configOptions?.find((entry) => {
    const id = (entry.id ?? '').trim().toLowerCase()
    return entry.category === 'thought_level' || id === 'reasoning_effort' || id === 'reasoning' || id === 'effort' || id === 'thought_level'
  })
  if (!option || typeof option.id !== 'string' || !option.id.trim()) return undefined
  const options = (option.options ?? [])
    .filter((item) => typeof item.value === 'string' && item.value.trim())
    .map((item) => ({
      value: item.value!.trim(),
      name: typeof item.name === 'string' && item.name.trim() ? item.name.trim() : item.value!.trim().toUpperCase(),
    }))
  if (options.length < 2) return undefined
  // `thinking` 这类布尔开关（Off/On）不是推理档位：塞进档位滑杆只会显示 FALSE/TRUE。
  if (options.every((item) => item.value === 'true' || item.value === 'false')) return undefined
  const current = typeof option.currentValue === 'string' ? option.currentValue.trim() : ''
  return {
    configId: option.id.trim(),
    ...(current && options.some((item) => item.value === current) ? { defaultValue: current } : {}),
    options,
  }
}

function sameModelMap(a: Map<string, CatalogModelEntry>, b: Map<string, CatalogModelEntry>): boolean {
  if (a.size !== b.size) return false
  for (const [id, entry] of a) {
    const other = b.get(id)
    if (!other || other.name !== entry.name || other.description !== entry.description || other.contextWindow !== entry.contextWindow) {
      return false
    }
  }
  return true
}
