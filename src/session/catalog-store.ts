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
import { baseModelName, canonicalHiddenModels } from '../shared/model-groups.js'
import { writeAtomicJson } from '../storage/atomic-json.js'

const CATALOG_FILE = 'catalog.json'
const CATALOG_FORMAT = 1

/** 档位参数的三种拼写，按出现概率从高到低。 */
const EFFORT_KEY_PATTERN = /(?:^|[,[])\s*(?:reasoning_effort|reasoning|effort)\s*=\s*([A-Za-z][A-Za-z-]*)/i

/** 档位由低到高的展示顺序（仅用于排序，不代表模型一定支持全部）。 */
const EFFORT_ORDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'extra-high']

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
}

interface CatalogCacheFile {
  format: number
  models: CatalogModelEntry[]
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

    if (next.size === 0 || sameModelMap(this.#models, next)) return false
    this.#models.clear()
    for (const [id, entry] of next) this.#models.set(id, entry)
    this.#enqueueSave()
    this.#options.onCatalogChanged?.()
    return true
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
      out.push({
        id,
        name: first.name,
        ...(first.description ? { description: first.description } : {}),
        ...(contextWindow !== undefined ? { contextWindow } : {}),
        variants,
      })
    }
    return out
  }

  async listVisibleModels(provider: string): Promise<readonly LlmModelInfo[]> {
    await this.#ensureCacheLoaded()
    const hidden = new Set(canonicalHiddenModels(this.#options.readHiddenModels?.()))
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
    const efforts = this.#effortsOf(variants)
    return {
      provider,
      id: familyId,
      name: primary?.name ?? familyId,
      ...(primary?.description ? { description: primary.description } : {}),
      ...(modalities ? { inputModalities: modalities } : {}),
      ...(contextWindow !== undefined ? { context: { contextWindow } } : {}),
      // 名册里该 family 真实存在的档位就如实暴露（含只有 1 档的情况），
      // 这样选择器里能看见当前档位；名册扩展后自动变成多档可选。
      ...(efforts.length > 0
        ? { reasoning: { efforts, defaultEffort: efforts[0]!.id } }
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

  /** 该 family 是否被隐藏：family 基名在隐藏表里，或它所有 variant 都被单独隐藏。 */
  #isHidden(family: CatalogFamily, hidden: ReadonlySet<string>): boolean {
    if (hidden.has(family.id)) return true
    if (!hidden.has(family.variants[0]!.id)) {
      // 部分 variant 被隐藏不构成整体隐藏（档位仍可用），交给 family 级判定
      return false
    }
    return family.variants.every((v) => hidden.has(v.id))
  }

  #variantsOfFamily(familyId: string): CatalogModelEntry[] {
    const out: CatalogModelEntry[] = []
    for (const entry of this.#models.values()) {
      if (familyOfModelId(entry.id) === familyId) out.push(entry)
    }
    out.sort((a, b) => effortRank(parseEffortFromModelId(a.id) ?? '') - effortRank(parseEffortFromModelId(b.id) ?? ''))
    return out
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
        if (parsed.format === CATALOG_FORMAT && Array.isArray(parsed.models)) {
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
      }
      await writeAtomicJson(join(this.#options.cacheDir!, CATALOG_FILE), payload, 0o600)
    }).catch(() => undefined)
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
