/**
 * 会话复用指纹、增量消息提取与工具续轮一致性状态（纯函数，无 IO）。
 */
import { createHash } from 'node:crypto'
import type { ContentBlock, GenerateOptions, RequestMessage } from '@deepseek-ai/dsh-llm'

export const ROUTE_FINGERPRINT_VERSION = 1

export function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b))
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(',')}}`
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

export function messageId(message: RequestMessage): string {
  const raw = (message as { readonly id?: unknown }).id
  return typeof raw === 'string' ? raw : ''
}

export function messageSourceKind(message: RequestMessage): string | undefined {
  const src = (message as { readonly source?: { readonly kind?: unknown } }).source
  return typeof src?.kind === 'string' ? src.kind : undefined
}

function messageValue(message: RequestMessage): unknown {
  return {
    role: message.role,
    content: message.content,
  }
}

export function reusableSessionKey(options: GenerateOptions): string | undefined {
  const sid = typeof options.sessionId === 'string' ? options.sessionId.trim() : ''
  if (!sid) return undefined
  const rawPurpose = options.purpose as string | undefined
  const purpose = typeof rawPurpose === 'string' && rawPurpose.trim() ? rawPurpose.trim() : 'chat'
  return `${sid}::${purpose}`
}

export function systemMessagesDigest(options: GenerateOptions): string {
  const parts: unknown[] = []
  if (typeof options.system === 'string' && options.system.length > 0) {
    parts.push({ explicitSystem: options.system })
  }
  const firstSystem = options.messages.find((m) => m.role === 'system')
  if (firstSystem) parts.push({ leadingSystem: firstSystem.content })
  return sha256(stableJson(parts))
}

export function routeSystemFingerprint(options: GenerateOptions): string {
  return sha256(stableJson({
    v: ROUTE_FINGERPRINT_VERSION,
    provider: options.provider,
    system: systemMessagesDigest(options),
  }))
}

export function routeFingerprint(options: GenerateOptions): string {
  return sha256(stableJson({
    v: ROUTE_FINGERPRINT_VERSION,
    provider: options.provider,
    model: options.model,
    system: systemMessagesDigest(options),
  }))
}

export function prefixHash(messages: readonly RequestMessage[], count: number): string {
  const slice = messages.slice(0, count).map((m) => ({
    id: messageId(m),
    role: m.role,
    // 宿主可能在会话中途原地更新 system 消息（例如可用插件变化），不计入严格前缀哈希
    content: m.role === 'system' ? '__system__' : m.content,
  }))
  return sha256(stableJson(slice))
}

export function outputHash(blocks: readonly ContentBlock[]): string {
  return sha256(stableJson(blocks))
}

export function prefixMatches(messages: readonly RequestMessage[], sentCount: number, expectedHash: string): boolean {
  if (messages.length < sentCount) return false
  return prefixHash(messages, sentCount) === expectedHash
}

export function outputMatches(
  messages: readonly RequestMessage[],
  sentCount: number,
  expectedOutputHash: string,
): boolean {
  const trailing = messages.slice(sentCount)
  const firstAssistant = trailing.find((m) => m.role === 'assistant')
  if (!firstAssistant) return false
  return outputHash(firstAssistant.content) === expectedOutputHash
}

export function incrementalMessages(
  messages: readonly RequestMessage[],
  sentCount: number,
  options?: { skipToolResults?: boolean },
): RequestMessage[] {
  const skipTools = options?.skipToolResults === true
  const seen = new Set<string>()
  for (const message of messages.slice(0, sentCount)) {
    const id = messageId(message)
    if (id) seen.add(id)
  }
  const result: RequestMessage[] = []
  for (const [index, message] of messages.entries()) {
    if (index < sentCount) continue
    if (message.role === 'assistant') continue
    if (skipTools && message.role === 'tool') continue
    const id = messageId(message)
    if (id && seen.has(id)) continue
    if (id) seen.add(id)
    result.push(message)
  }
  const latestUser = result.findLastIndex((message) =>
    message.role === 'user' && (messageSourceKind(message) === undefined || messageSourceKind(message) === 'user'),
  )
  if (latestUser >= 0 && latestUser < result.length - 1) {
    result.push(...result.splice(latestUser, 1))
  }
  return result
}

interface HistoryEntry {
  id: string
  role: RequestMessage['role']
  value: string
}

/**
 * 校验工具结果回填续轮是否仍属于当前进行中的同一次 `session/prompt`。
 */
export class ContinuationState {
  readonly #route: string
  readonly #history: HistoryEntry[]
  readonly #knownIds: Set<string>
  readonly #emitted: ContentBlock[] = []

  constructor(options: GenerateOptions) {
    this.#route = routeFingerprint(options)
    this.#history = options.messages.map((message) => ({
      id: messageId(message),
      role: message.role,
      value: stableJson(messageValue(message)),
    }))
    this.#knownIds = new Set(this.#history.map((entry) => entry.id))
  }

  emitted(block: ContentBlock): void {
    this.#emitted.push(structuredClone(block))
  }

  isHostContext(message: RequestMessage): boolean {
    if (message.role === 'system') return !this.#knownIds.has(messageId(message))
    if (message.role !== 'user') return false
    if (messageSourceKind(message) === 'user') return false
    return !this.#knownIds.has(messageId(message))
  }

  trimTrailingHostContext(messages: readonly RequestMessage[]): readonly RequestMessage[] {
    let end = messages.length
    while (end > 0 && this.isHostContext(messages[end - 1]!)) end -= 1
    return end === messages.length ? messages : messages.slice(0, end)
  }

  accepts(options: GenerateOptions, resultCount: number): boolean {
    if (routeFingerprint(options) !== this.#route) return false
    const current = this.trimTrailingHostContext(options.messages)
    const prefix = current.slice(0, -resultCount)
    if (prefix.length < this.#history.length) return false
    for (const [index, entry] of this.#history.entries()) {
      const message = prefix[index]
      if (message === undefined) return false
      if (entry.role === 'system' && message.role === 'system') continue
      if (messageId(message) !== entry.id) return false
      if (stableJson(messageValue(message)) !== entry.value) return false
    }
    const appended = prefix.slice(this.#history.length).filter((message) => !this.isHostContext(message))
    if (appended.some((message) => message.role !== 'assistant')) return false
    return stableJson(appended.flatMap((message) => [...message.content])) === stableJson(this.#emitted)
  }
}

export interface ContinuationHost {
  continuation: ContinuationState
}

/** 接受工具续轮后立刻轮转账本，支持同一 prompt 内连续多步工具调用。 */
export function rotateContinuation(host: ContinuationHost, options: GenerateOptions): ContinuationState {
  const next = new ContinuationState(options)
  host.continuation = next
  return next
}
