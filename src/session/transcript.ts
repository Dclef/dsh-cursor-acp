/**
 * DSH 请求消息、图像附件与工具结果 → Cursor ACP prompt / MCP CallToolResult 序列化。
 *
 * 包含有界冷重放预算（默认 150 KB UTF-8），优先保留系统上下文与当前用户请求，
 * 超限时先折叠早期工具输出，再省略最旧历史消息并显式标注。
 */
import type { ContentBlock as DshContentBlock, ImageBlock, RequestMessage, ToolSchema } from '@deepseek-ai/dsh-llm'
import type { ImageAttachmentRef, StoredImageAttachment } from '@deepseek-ai/dsh-attachment'
import type { ContentBlock as AcpContentBlock } from '@agentclientprotocol/sdk'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { withAbort } from '../runtime/abort.js'
import { renderToolSignatures } from './tool-args.js'

const COLD_REPLAY_BUDGET_BYTES = 150 * 1024

export type ImageReader = (ref: ImageAttachmentRef, signal?: AbortSignal) => Promise<StoredImageAttachment>

export interface ImageContentOptions {
  readImage?: ImageReader
  supported: boolean
  signal?: AbortSignal
}

export const CURSOR_TOOL_POLICY_TEXT = [
  '本会话运行在 DSH（DeepSeek Harness）原生模型集成中，工具审批与沙箱全部由 DSH 管理：',
  '- 读写文件、执行命令、代码搜索与一切外部操作，一律使用随本会话挂载的私有 DSH MCP 工具（见 <dsh-tool-signatures>）。',
  '- 不要调用 Cursor 内置原生工具（Read / Write / Edit / Shell / Grep / Glob 等）：本会话已关闭客户端 fs/terminal 能力并屏蔽原生工具权限。',
  '- 随会话 MCP 工具由 DSH 审批与执行，结果会在当前回合内返回；若工具返回 isError=true，请将其视为权威结果，不要绕过或重复硬试。',
].join('\n')

function textBlock(text: string): AcpContentBlock {
  return { type: 'text', text }
}

function renderDshBlockAsText(block: DshContentBlock): string {
  switch (block.type) {
    case 'text':
      return block.text
    case 'reasoning':
      return `[thinking] ${block.text}`
    case 'tool-call':
      return `[tool_call id=${block.id} name=${block.name}] ${block.arguments}`
    case 'image':
      return `[image attachment id=${block.attachment.attachmentId}${block.offloaded ? ' (offloaded)' : ''}]`
    case 'file':
      return `[file attachment id=${block.attachment.attachmentId} name=${block.attachment.name ?? 'file'}]`
    default:
      return JSON.stringify(block)
  }
}

async function encodeImageBlock(block: ImageBlock, imageOpts: ImageContentOptions): Promise<AcpContentBlock> {
  if (!imageOpts.supported || !imageOpts.readImage || block.offloaded) {
    return textBlock(renderDshBlockAsText(block))
  }
  const stored = await withAbort(imageOpts.readImage(block.attachment, imageOpts.signal), imageOpts.signal, '读取图片附件已取消')
  return {
    type: 'image',
    mimeType: stored.ref.mediaType,
    data: Buffer.from(stored.data).toString('base64'),
  }
}

async function serializeMessageContent(
  message: RequestMessage,
  imageOpts: ImageContentOptions,
  options?: { compactToolOutput?: boolean },
): Promise<AcpContentBlock[]> {
  const out: AcpContentBlock[] = []
  const textParts: string[] = []

  const flushText = () => {
    if (textParts.length === 0) return
    let joined = textParts.join('\n')
    if (options?.compactToolOutput && message.role === 'tool' && joined.length > 600) {
      joined = `${joined.slice(0, 600)}\n...[earlier tool output truncated: ${joined.length} chars]`
    }
    out.push(textBlock(joined))
    textParts.length = 0
  }

  for (const block of message.content) {
    if (block.type === 'image' && imageOpts.supported && imageOpts.readImage && !block.offloaded) {
      flushText()
      out.push(await encodeImageBlock(block, imageOpts))
      continue
    }
    textParts.push(renderDshBlockAsText(block))
  }
  flushText()
  return out
}

function wrapRoleHeader(message: RequestMessage, innerText: string): string {
  const toolId = message.role === 'tool' ? ` toolCallId="${message.toolCallId}"` : ''
  return `<dsh-message role="${message.role}"${toolId}>\n${innerText}\n</dsh-message>`
}

function extractCurrentRequestText(messages: readonly RequestMessage[]): string | undefined {
  const lastUser = [...messages].reverse().find((m) => m.role === 'user')
  if (!lastUser) return undefined
  const text = lastUser.content
    .filter((b): b is Extract<DshContentBlock, { type: 'text' }> => b.type === 'text')
    .map((b) => b.text)
    .join('\n')
    .trim()
  return text || undefined
}

/**
 * 构建首轮 / 冷重放完整 ACP Prompt（带工具策略、工具签名与有界历史裁剪）。
 */
export async function buildFullPrompt(input: {
  messages: readonly RequestMessage[]
  system?: string
  tools?: readonly ToolSchema[]
  serverName?: string
  imageOptions: ImageContentOptions
  budgetBytes?: number
}): Promise<AcpContentBlock[]> {
  const budget = input.budgetBytes ?? COLD_REPLAY_BUDGET_BYTES
  const blocks: AcpContentBlock[] = []

  const headerParts: string[] = []
  if (input.tools && input.tools.length > 0) {
    headerParts.push(`<dsh-tool-policy>\n${CURSOR_TOOL_POLICY_TEXT}\n</dsh-tool-policy>`)
    const sigs = renderToolSignatures(input.tools, input.serverName ?? 'dsh-tools')
    if (sigs) headerParts.push(`<dsh-tool-signatures>\n${sigs}\n</dsh-tool-signatures>`)
  }
  if (input.system && input.system.trim().length > 0) {
    headerParts.push(`<dsh-system>\n${input.system.trim()}\n</dsh-system>`)
  }
  if (headerParts.length > 0) {
    blocks.push(textBlock(headerParts.join('\n\n')))
  }

  const systemMessages = input.messages.filter((m) => m.role === 'system')
  const nonSystem = input.messages.filter((m) => m.role !== 'system')

  for (const sysMsg of systemMessages) {
    const text = sysMsg.content.map(renderDshBlockAsText).join('\n')
    if (text.trim()) blocks.push(textBlock(wrapRoleHeader(sysMsg, text)))
  }

  const hasHistory = nonSystem.some((m) => m.role === 'assistant' || m.role === 'tool')
  const renderedNonSystem: Array<{ message: RequestMessage; blocks: AcpContentBlock[]; bytes: number }> = []
  for (const msg of nonSystem) {
    const msgBlocks = await serializeMessageContent(msg, input.imageOptions)
    const wrapped = wrapMessageBlocks(msg, msgBlocks)
    const bytes = wrapped.reduce((acc, b) => acc + (b.type === 'text' ? Buffer.byteLength(b.text, 'utf8') : 1024), 0)
    renderedNonSystem.push({ message: msg, blocks: wrapped, bytes })
  }

  const headerBytes = blocks.reduce((acc, b) => acc + (b.type === 'text' ? Buffer.byteLength(b.text, 'utf8') : 0), 0)
  let totalNonSystemBytes = renderedNonSystem.reduce((acc, item) => acc + item.bytes, 0)

  // 超预算时先压缩旧工具输出
  if (headerBytes + totalNonSystemBytes > budget && renderedNonSystem.length > 1) {
    for (let i = 0; i < renderedNonSystem.length - 1; i += 1) {
      const entry = renderedNonSystem[i]!
      if (entry.message.role !== 'tool') continue
      const compactBlocks = await serializeMessageContent(entry.message, input.imageOptions, { compactToolOutput: true })
      const wrapped = wrapMessageBlocks(entry.message, compactBlocks)
      const bytes = wrapped.reduce((acc, b) => acc + (b.type === 'text' ? Buffer.byteLength(b.text, 'utf8') : 1024), 0)
      totalNonSystemBytes -= entry.bytes - bytes
      renderedNonSystem[i] = { message: entry.message, blocks: wrapped, bytes }
      if (headerBytes + totalNonSystemBytes <= budget) break
    }
  }

  // 仍超预算时按时间从最旧开始省略，但始终保留最新一轮请求
  let droppedCount = 0
  while (headerBytes + totalNonSystemBytes > budget && renderedNonSystem.length > 1) {
    const removed = renderedNonSystem.shift()!
    totalNonSystemBytes -= removed.bytes
    droppedCount += 1
  }

  if (droppedCount > 0) {
    blocks.push(textBlock(`[注：为控制上下文预算，已省略最早的 ${droppedCount} 条历史消息。]`))
  }

  for (const item of renderedNonSystem) {
    blocks.push(...item.blocks)
  }

  if (hasHistory) {
    const latest = extractCurrentRequestText(nonSystem)
    if (latest) {
      blocks.push(textBlock(
        `<dsh-current-request>\n当前需要回应的最新用户消息如下（以此为准，优先级高于上面的历史）：\n${latest}\n</dsh-current-request>`,
      ))
    }
  }

  return blocks
}

/** 构建复用/重载会话的增量 ACP Prompt。 */
export async function buildDeltaPrompt(input: {
  messages: readonly RequestMessage[]
  imageOptions: ImageContentOptions
}): Promise<AcpContentBlock[]> {
  const blocks: AcpContentBlock[] = []
  for (const msg of input.messages) {
    const contentBlocks = await serializeMessageContent(msg, input.imageOptions)
    blocks.push(...wrapMessageBlocks(msg, contentBlocks))
  }
  return blocks
}

function wrapMessageBlocks(message: RequestMessage, contentBlocks: readonly AcpContentBlock[]): AcpContentBlock[] {
  if (contentBlocks.length === 0) return []
  if (contentBlocks.every((b) => b.type === 'text')) {
    const text = contentBlocks.map((b) => (b as { type: 'text'; text: string }).text).join('\n')
    return [textBlock(wrapRoleHeader(message, text))]
  }
  const toolId = message.role === 'tool' ? ` toolCallId="${message.toolCallId}"` : ''
  return [
    textBlock(`<dsh-message role="${message.role}"${toolId}>`),
    ...contentBlocks,
    textBlock('</dsh-message>'),
  ]
}

/** 将 DSH `role === 'tool'` 消息转为回填给 MCP 桥的 `CallToolResult` 载荷。 */
export async function buildToolResultPayload(
  message: Extract<RequestMessage, { role: 'tool' }>,
  imageOpts: ImageContentOptions,
): Promise<{ text: string; content?: CallToolResult['content']; isError: boolean }> {
  const isError = (message as { readonly isError?: unknown }).isError === true
  const textParts: string[] = []
  const content: CallToolResult['content'] = []
  let hasBinary = false

  for (const block of message.content) {
    if (block.type === 'image' && imageOpts.supported && imageOpts.readImage && !block.offloaded) {
      hasBinary = true
      const stored = await withAbort(imageOpts.readImage(block.attachment, imageOpts.signal), imageOpts.signal, '读取工具图片结果已取消')
      content.push({
        type: 'image',
        mimeType: stored.ref.mediaType,
        data: Buffer.from(stored.data).toString('base64'),
      })
      continue
    }
    const text = renderDshBlockAsText(block)
    textParts.push(text)
    content.push({ type: 'text', text })
  }

  const joined = textParts.join('\n')
  return {
    text: joined || (isError ? 'Tool failed with empty output' : 'OK'),
    ...(hasBinary ? { content } : {}),
    isError,
  }
}
