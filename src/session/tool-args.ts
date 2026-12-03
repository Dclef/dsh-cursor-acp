/**
 * 工具参数签名渲染、必填参数校验与 MCP 工具暴露预算规划（纯函数，无 IO）。
 */
import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import { sanitizeToolSchema } from './tool-schema.js'

export const BRIDGE_ROUTER_TOOL_NAME = 'dsh_call_tool'

const MAX_ENUM_VALUES = 6
const MAX_UNION_PARTS = 4
const DEFAULT_MAX_DIRECT_TOOLS = 60
const DEFAULT_MAX_EXPOSED_BYTES = 180 * 1024
const COMPACT_DESC_MAX_CHARS = 240

export interface ToolArgumentIssues {
  missing: string[]
  unknown: string[]
}

export interface ExposedToolsPlan {
  readonly exposed: readonly ToolSchema[]
  readonly routedNames: readonly string[]
  readonly rawBytes: number
  readonly exposedBytes: number
  readonly compacted: boolean
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function requiredKeys(parameters: unknown): string[] {
  const required = asRecord(parameters)?.required
  return Array.isArray(required) ? required.filter((key): key is string => typeof key === 'string') : []
}

function renderType(schema: unknown, depth = 0): string {
  const node = asRecord(schema)
  if (!node) return 'any'
  if (Array.isArray(node.enum) && node.enum.length > 0) {
    const values = node.enum.slice(0, MAX_ENUM_VALUES).map((v) => JSON.stringify(v))
    return node.enum.length > MAX_ENUM_VALUES ? `${values.join('|')}|…` : values.join('|')
  }
  if (node.const !== undefined) return JSON.stringify(node.const)
  for (const key of ['anyOf', 'oneOf'] as const) {
    const parts = node[key]
    if (Array.isArray(parts) && parts.length > 0 && depth < 2) {
      return parts.slice(0, MAX_UNION_PARTS).map((p) => renderType(p, depth + 1)).join('|')
    }
  }
  const type = node.type
  if (Array.isArray(type)) return type.filter((i): i is string => typeof i === 'string').join('|') || 'any'
  if (type === 'array') return depth < 2 ? `${renderType(node.items, depth + 1)}[]` : 'array'
  if (typeof type === 'string') return type
  return 'any'
}

export function renderToolSignature(tool: ToolSchema): string {
  const parameters = asRecord(tool.parameters)
  const properties = asRecord(parameters?.properties) ?? {}
  const required = new Set(requiredKeys(parameters))
  const names = Object.keys(properties)
  const ordered = [
    ...requiredKeys(parameters).filter((name, idx, all) => all.indexOf(name) === idx),
    ...names.filter((name) => !required.has(name)),
  ]
  const parts = ordered.map((name) => `${name}${required.has(name) ? '' : '?'}: ${renderType(properties[name])}`)
  return `${tool.name}(${parts.join(', ')})`
}

export function inspectToolArguments(tool: Pick<ToolSchema, 'parameters'>, args: unknown): ToolArgumentIssues {
  const input = asRecord(args) ?? {}
  const properties = asRecord(asRecord(tool.parameters)?.properties)
  const missing = requiredKeys(tool.parameters).filter((key) => !Object.hasOwn(input, key) || input[key] === undefined)
  const unknown = properties ? Object.keys(input).filter((key) => !Object.hasOwn(properties, key)) : []
  return { missing: [...new Set(missing)], unknown }
}

export function safeKeyNames(keys: readonly string[], limit = 8): string[] {
  return keys.filter((key) => /^[A-Za-z_][\w.-]{0,39}$/.test(key)).slice(0, limit)
}

function byteLengthOf(tools: readonly ToolSchema[]): number {
  return Buffer.byteLength(JSON.stringify(tools), 'utf8')
}

function compactDescription(desc: string): string {
  const firstLine = desc.trim().split(/\r?\n/)[0]?.trim() ?? ''
  if (firstLine.length <= COMPACT_DESC_MAX_CHARS) return firstLine
  return `${firstLine.slice(0, COMPACT_DESC_MAX_CHARS - 1)}…`
}

function makeRouterTool(routedNames: readonly string[]): ToolSchema {
  const preview = routedNames.slice(0, 12).join(', ')
  const suffix = routedNames.length > 12 ? ` (+${routedNames.length - 12} more)` : ''
  return {
    name: BRIDGE_ROUTER_TOOL_NAME,
    description: `Call any overflow DSH tool by exact short name (${routedNames.length} tools: ${preview}${suffix}). See <dsh-tool-signatures> for exact names and arguments.`,
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Exact DSH short tool name listed in <dsh-tool-signatures>.' },
        arguments: { type: 'object', description: 'JSON object matching the target tool parameters.' },
      },
      required: ['name'],
    },
  }
}

export function planExposedTools(
  tools: readonly ToolSchema[],
  options?: { maxDirectTools?: number; maxBytes?: number },
): ExposedToolsPlan {
  if (tools.length === 0) {
    return { exposed: [], routedNames: [], rawBytes: 0, exposedBytes: 0, compacted: false }
  }
  const sanitized = tools.map(sanitizeToolSchema)
  const rawBytes = byteLengthOf(sanitized)
  const maxDirect = options?.maxDirectTools ?? DEFAULT_MAX_DIRECT_TOOLS
  const maxBytes = options?.maxBytes ?? DEFAULT_MAX_EXPOSED_BYTES

  if (sanitized.length <= maxDirect && rawBytes <= maxBytes) {
    return { exposed: sanitized, routedNames: [], rawBytes, exposedBytes: rawBytes, compacted: false }
  }

  // 第一步：优先压缩 deferLoading 工具的描述，再压缩全部工具描述
  let compacted = false
  let working = sanitized.map((tool) => {
    if (!tool.deferLoading) return tool
    const short = compactDescription(tool.description)
    if (short !== tool.description) compacted = true
    return { ...tool, description: short }
  })
  if (byteLengthOf(working) > maxBytes) {
    working = working.map((tool) => {
      const short = compactDescription(tool.description)
      if (short !== tool.description) compacted = true
      return { ...tool, description: short }
    })
  }
  if (working.length <= maxDirect && byteLengthOf(working) <= maxBytes) {
    return { exposed: working, routedNames: [], rawBytes, exposedBytes: byteLengthOf(working), compacted }
  }

  // 第二步：保留非 deferLoading 的核心工具直接暴露，其余收口到 `dsh_call_tool`
  const direct: ToolSchema[] = []
  const overflow: ToolSchema[] = []
  const prioritized = [
    ...working.filter((t) => !t.deferLoading),
    ...working.filter((t) => t.deferLoading),
  ]

  let accBytes = 0
  const budgetForDirect = Math.max(8_192, maxBytes - 4_096)
  for (const tool of prioritized) {
    const size = Buffer.byteLength(JSON.stringify(tool), 'utf8')
    if (direct.length < maxDirect - 1 && accBytes + size <= budgetForDirect) {
      direct.push(tool)
      accBytes += size
    } else {
      overflow.push(tool)
    }
  }

  if (overflow.length === 0) {
    return { exposed: direct, routedNames: [], rawBytes, exposedBytes: byteLengthOf(direct), compacted }
  }

  const routedNames = overflow.map((t) => t.name)
  const exposed = [...direct, makeRouterTool(routedNames)]
  return { exposed, routedNames, rawBytes, exposedBytes: byteLengthOf(exposed), compacted: true }
}

export function renderToolSignatures(
  tools: readonly ToolSchema[],
  serverName = 'dsh-tools',
  options?: { maxDirectTools?: number; maxBytes?: number },
): string | undefined {
  if (tools.length === 0) return undefined
  const plan = planExposedTools(tools, options)
  const routedSet = new Set(plan.routedNames)
  const header = [
    '随会话 MCP 工具参数签名（参数名必须逐字一致）：',
    `- 工具通过私有 MCP 服务 \`${serverName}\` 提供（Cursor 侧可能显示为 \`${serverName}-<短名>\` 或 \`<短名>\`）；下面按短名列出。`,
    '- 不带 ? 的参数为必填项，不得省略；带 ? 的为可选项。',
    '- 不要使用 Cursor 原生工具（Read / Write / Edit / Shell / Grep / Glob 等），一律改用等价的随会话 DSH MCP 工具。',
  ]
  if (routedSet.size > 0) {
    header.push(
      `- 标有 \`[via ${BRIDGE_ROUTER_TOOL_NAME}]\` 的工具已收口至统一路由工具 \`${BRIDGE_ROUTER_TOOL_NAME}\`，调用时传入 \`{ "name": "<短名>", "arguments": { ... } }\`。`,
    )
  }
  return [
    ...header,
    ...tools.map((tool) => `- ${renderToolSignature(tool)}${routedSet.has(tool.name) ? ` [via ${BRIDGE_ROUTER_TOOL_NAME}]` : ''}`),
  ].join('\n')
}
