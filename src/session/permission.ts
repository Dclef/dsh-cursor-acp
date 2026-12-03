/**
 * Cursor ACP `session/request_permission` 识别（仅放行本会话私有 MCP 桥工具调用，拒绝一切 Cursor 原生工具权限）。
 *
 * 真机实测（Cursor CLI 2026.12.02-5c6ebdc）：
 * - MCP 工具权限请求的 `toolCall.title` 格式为：
 *   `${serverName}-${toolName}: ${toolName}`（例如 `dsh-tools_a1b2c3d4-ops_bash: ops_bash`）
 *   或 `${serverName}: ${toolName}`；
 * - 同时兼容标准 `_meta.mcp` / `rawInput.providerIdentifier` / `mcp_${serverName}_*` 形式。
 */
import type { RequestPermissionRequest } from '@agentclientprotocol/sdk'
import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import { BRIDGE_ROUTER_TOOL_NAME } from './tool-args.js'

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function hasAllowedTool(name: string, tools: readonly ToolSchema[]): boolean {
  if (name === BRIDGE_ROUTER_TOOL_NAME) return true
  return tools.some((tool) => tool.name === name)
}

function matchesServer(candidate: unknown, serverName: string): boolean {
  return typeof candidate === 'string' && candidate === serverName
}

function matchCursorTitle(
  title: string | null | undefined,
  serverName: string,
  tools: readonly ToolSchema[],
): string | undefined {
  if (!title) return undefined
  const trimmed = title.trim()
  // 形态 1（实测）：`<serverName>-<toolName>: <toolName>`
  const dashPrefix = `${serverName}-`
  if (trimmed.startsWith(dashPrefix)) {
    const rest = trimmed.slice(dashPrefix.length)
    const colon = rest.indexOf(':')
    const left = (colon === -1 ? rest : rest.slice(0, colon)).trim()
    const right = colon === -1 ? left : rest.slice(colon + 1).trim()
    if (left && left === right && hasAllowedTool(left, tools)) return left
    if (right && hasAllowedTool(right, tools)) return right
    if (left && hasAllowedTool(left, tools)) return left
  }
  // 形态 2：`<serverName>: <toolName>`
  const colonPrefix = `${serverName}:`
  if (trimmed.startsWith(colonPrefix)) {
    const tool = trimmed.slice(colonPrefix.length).trim()
    if (tool && hasAllowedTool(tool, tools)) return tool
  }
  return undefined
}

export interface PermissionHandoffMatch {
  readonly toolName: string
}

export function parseCursorPermissionHandoff(
  request: RequestPermissionRequest,
  context: { sessionId: string; serverName: string; tools: readonly ToolSchema[] },
): PermissionHandoffMatch | undefined {
  if (request.sessionId !== context.sessionId || !request.toolCall.toolCallId) return undefined

  const toolCall = request.toolCall as RequestPermissionRequest['toolCall'] & {
    name?: string
    _meta?: Record<string, unknown>
    rawInput?: Record<string, unknown>
  }

  // 1. 优先匹配 Cursor 实测 `title` 格式
  const byTitle = matchCursorTitle(toolCall.title, context.serverName, context.tools)
  if (byTitle) return { toolName: byTitle }

  // 2. 匹配 Cursor `rawInput.providerIdentifier + rawInput.toolName`
  const rawInput = asRecord(toolCall.rawInput)
  if (
    rawInput
    && matchesServer(rawInput.providerIdentifier, context.serverName)
    && typeof rawInput.toolName === 'string'
    && hasAllowedTool(rawInput.toolName, context.tools)
  ) {
    return { toolName: rawInput.toolName }
  }

  // 3. 兼容标准 `_meta.mcp` 封装
  const meta = asRecord(toolCall._meta)
  const mcp = asRecord(meta?.mcp)
  if (
    mcp
    && matchesServer(mcp.server, context.serverName)
    && typeof mcp.tool === 'string'
    && hasAllowedTool(mcp.tool, context.tools)
  ) {
    return { toolName: mcp.tool }
  }

  // 4. 兼容 `mcp_<serverName>_<tool>` 命名
  if (typeof toolCall.name === 'string') {
    const prefix = `mcp_${context.serverName}_`
    if (toolCall.name.startsWith(prefix)) {
      const rest = toolCall.name.slice(prefix.length)
      if (hasAllowedTool(rest, context.tools)) return { toolName: rest }
    }
  }

  return undefined
}

export function describePermissionDenied(request: RequestPermissionRequest): string {
  const title = request.toolCall.title?.trim() || 'unknown'
  const kind = request.toolCall.kind ?? 'other'
  return `kind=${kind} title=${title.slice(0, 120)}`
}
