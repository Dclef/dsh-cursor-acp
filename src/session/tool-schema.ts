/**
 * MCP 工具 JSON Schema 清洗（纯函数，无 IO）：
 * 展开本地 `$ref`、折叠 `const` / `allOf` / `prefixItems`、补齐无 `items` 的数组，
 * 避免上游模型后端因严格 Schema 校验拒绝建箱。
 */
import type { ToolSchema } from '@deepseek-ai/dsh-llm'

type JsonRecord = Record<string, unknown>

const MAX_EXPAND_DEPTH = 16
const MAX_INLINED_NODES = 256
const STRIP_DECORATIVE_KEYS = new Set(['$schema', '$id', '$comment', 'examples', 'default'])

function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function appendHint(target: JsonRecord, hint: string): void {
  if (!hint) return
  const current = typeof target.description === 'string' ? target.description.trim() : ''
  target.description = current ? `${current} (${hint})` : hint
}

function resolvePointer(root: JsonRecord, ref: string): unknown {
  if (!ref.startsWith('#/')) return undefined
  const parts = ref.slice(2).split('/').map((part) => part.replace(/~1/g, '/').replace(/~0/g, '~'))
  let cursor: unknown = root
  for (const part of parts) {
    if (!isRecord(cursor)) return undefined
    cursor = cursor[part]
  }
  return cursor
}

interface ExpandContext {
  root: JsonRecord
  inlinedNodes: number
}

function expandNode(node: unknown, ctx: ExpandContext, depth: number, seenRefs: ReadonlySet<string>): unknown {
  if (Array.isArray(node)) return node.map((item) => expandNode(item, ctx, depth + 1, seenRefs))
  if (!isRecord(node)) return node
  if (depth > MAX_EXPAND_DEPTH) return { type: 'object' }

  if (typeof node.$ref === 'string' && node.$ref.startsWith('#/')) {
    const ref = node.$ref
    if (!seenRefs.has(ref) && ctx.inlinedNodes < MAX_INLINED_NODES) {
      const target = resolvePointer(ctx.root, ref)
      if (isRecord(target)) {
        ctx.inlinedNodes += 1
        const nextSeen = new Set(seenRefs)
        nextSeen.add(ref)
        const merged: JsonRecord = { ...target, ...node }
        delete merged.$ref
        return expandNode(merged, ctx, depth + 1, nextSeen)
      }
    }
    return { type: 'object' }
  }

  const out: JsonRecord = {}
  for (const [key, value] of Object.entries(node)) {
    if (STRIP_DECORATIVE_KEYS.has(key) || key === '$defs' || key === 'definitions') continue
    if (key === 'properties' && isRecord(value)) {
      const nextProps: JsonRecord = {}
      for (const [propKey, propVal] of Object.entries(value)) {
        nextProps[propKey] = expandNode(propVal, ctx, depth + 1, seenRefs)
      }
      out.properties = nextProps
      continue
    }
    if (key === 'allOf' || key === 'anyOf' || key === 'oneOf' || key === 'prefixItems') {
      if (Array.isArray(value)) {
        out[key] = value.map((part) => expandNode(part, ctx, depth + 1, seenRefs))
      }
      continue
    }
    if (key === 'items' || key === 'additionalProperties') {
      out[key] = typeof value === 'boolean' ? value : expandNode(value, ctx, depth + 1, seenRefs)
      continue
    }
    out[key] = value
  }

  if ('const' in out) {
    const val = out.const
    delete out.const
    if (!Array.isArray(out.enum)) out.enum = [val]
    if (out.type === undefined && val !== null) {
      const t = typeof val
      if (t === 'string' || t === 'number' || t === 'boolean') out.type = t
    }
  }

  if (Array.isArray(out.allOf)) {
    const parts = out.allOf.filter(isRecord)
    delete out.allOf
    const mergedProps: JsonRecord = isRecord(out.properties) ? { ...out.properties } : {}
    const mergedReq = new Set<string>(Array.isArray(out.required) ? out.required.filter((r): r is string => typeof r === 'string') : [])
    for (const part of parts) {
      if (part.type && !out.type) out.type = part.type
      if (isRecord(part.properties)) Object.assign(mergedProps, part.properties)
      if (Array.isArray(part.required)) {
        for (const r of part.required) if (typeof r === 'string') mergedReq.add(r)
      }
    }
    if (Object.keys(mergedProps).length > 0) {
      out.type = out.type ?? 'object'
      out.properties = mergedProps
    }
    if (mergedReq.size > 0) out.required = [...mergedReq]
  }

  if (Array.isArray(out.oneOf)) {
    const branches = out.oneOf.filter(isRecord)
    delete out.oneOf
    if (!out.anyOf && branches.length > 0) out.anyOf = branches
  }

  return out
}

function permissiveItems(): JsonRecord {
  return {
    anyOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }, { type: 'object' }, { type: 'null' }],
  }
}

function isTypelessItems(items: unknown): boolean {
  if (items === undefined || items === null || items === true) return true
  if (items === false || Array.isArray(items) || !isRecord(items)) return false
  if (typeof items.type === 'string' && items.type.length > 0) return false
  if (Array.isArray(items.type) && items.type.length > 0) return false
  return !items.anyOf && !items.oneOf && !items.allOf
}

function ensureArrayItems(node: unknown): void {
  if (!node || typeof node !== 'object') return
  if (Array.isArray(node)) {
    for (const item of node) ensureArrayItems(item)
    return
  }
  const rec = node as JsonRecord
  for (const key of ['items', 'additionalProperties'] as const) ensureArrayItems(rec[key])
  for (const key of ['anyOf', 'oneOf', 'allOf', 'prefixItems'] as const) {
    if (Array.isArray(rec[key])) for (const item of rec[key]) ensureArrayItems(item)
  }
  if (isRecord(rec.properties)) {
    for (const child of Object.values(rec.properties)) ensureArrayItems(child)
  }

  const isArray = rec.type === 'array' || (Array.isArray(rec.type) && rec.type.includes('array'))
  if (!isArray) return

  if (Array.isArray(rec.prefixItems) && isTypelessItems(rec.items)) {
    const parts = rec.prefixItems.filter(isRecord)
    delete rec.prefixItems
    rec.items = parts.length === 1 ? parts[0] : parts.length > 1 ? { anyOf: parts } : permissiveItems()
    appendHint(rec, 'tuple items converted to list')
    return
  }
  if (Array.isArray(rec.items)) {
    const parts = rec.items.filter(isRecord)
    rec.items = parts.length === 1 ? parts[0] : parts.length > 1 ? { anyOf: parts } : permissiveItems()
    return
  }
  if (isTypelessItems(rec.items)) {
    const existing = isRecord(rec.items) ? { ...rec.items } : {}
    rec.items = isRecord(existing.properties)
      ? { ...existing, type: 'object' }
      : { ...existing, ...permissiveItems() }
  }
}

export function sanitizeToolParameters(parameters: ToolSchema['parameters']): ToolSchema['parameters'] {
  if (!isRecord(parameters)) return { type: 'object', properties: {} }
  const expanded = expandNode(parameters, { root: parameters, inlinedNodes: 0 }, 0, new Set())
  if (!isRecord(expanded)) return { type: 'object', properties: {} }
  ensureArrayItems(expanded)
  if (expanded.type === undefined) expanded.type = 'object'
  if (expanded.type === 'object' && !isRecord(expanded.properties)) expanded.properties = {}
  return expanded as ToolSchema['parameters']
}

export function sanitizeToolSchema(tool: ToolSchema): ToolSchema {
  return {
    ...(tool.deferLoading ? { deferLoading: true as const } : {}),
    name: tool.name,
    description: tool.description,
    parameters: sanitizeToolParameters(tool.parameters),
  }
}
