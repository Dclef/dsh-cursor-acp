/**
 * 单一权威的 ACP 会话协调器：统一内存句柄与 `sessions.json` 持久化映射的决策。
 *
 * 四种显式决策：
 * - `reuse`：当前内存链路、账号、模型与工具能力均一致，直接增量发送；
 * - `load`：内存句柄不在（重启或空闲回收），通过 Cursor 官方 `session/load` 重载并增量发送；
 * - `reset-fresh`：账号切换 / 模型切换 / 前缀压缩 / 上轮中断 / 无工具切有工具，重开新会话并冷重放有界历史；
 * - `unrecoverable`：系统提示发生不兼容变化或无法对齐且不应静默续跑。
 */
import type { ContentBlock, GenerateOptions } from '@deepseek-ai/dsh-llm'
import type { AgentLink } from '../protocol/agent-link.js'
import {
  ROUTE_FINGERPRINT_VERSION,
  incrementalMessages,
  outputHash,
  outputMatches,
  prefixHash,
  prefixMatches,
  routeFingerprint,
  routeSystemFingerprint,
} from './session-reuse.js'
import type { SessionMapEntry, SessionStore } from './session-store.js'

export interface LiveSession {
  key: string
  sessionId: string
  link: AgentLink
  modelId: string
  accountId: string
  sentCount: number
  sentHash: string
  outputHash?: string
  route: string
  routeSystem: string
  routeVersion: number
  usesTools: boolean
  cancelled?: boolean
  consecutiveErrors: number
}

export type SessionDecision =
  | { kind: 'reuse'; live: LiveSession }
  | { kind: 'load'; entry: SessionMapEntry }
  | { kind: 'reset-fresh'; reason: string }

export type TurnDeliveryOutcome = 'delivered' | 'cancelled' | 'failed'

export interface EvaluatedRecord {
  sessionId: string
  modelId: string
  accountId: string
  sentCount: number
  sentHash: string
  outputHash?: string
  route: string
  routeSystem: string
  routeVersion: number
  cancelled?: boolean
  inFlight?: boolean
}

export function evaluateRecordContinuity(
  record: EvaluatedRecord,
  options: GenerateOptions,
  currentAccountId: string,
): { ok: true } | { ok: false; reason: string } {
  if (record.inFlight === true) {
    return { ok: false, reason: '上一轮在途时进程中断或未正常收尾，重开新会话并保留历史' }
  }
  if (record.routeVersion !== ROUTE_FINGERPRINT_VERSION) {
    return { ok: false, reason: '会话映射版本已升级，重开新会话并保留历史' }
  }
  if (record.accountId !== currentAccountId) {
    return { ok: false, reason: '当前 Cursor 账号已切换，重开新会话并保留历史' }
  }
  if (record.modelId !== options.model) {
    return { ok: false, reason: '模型已切换，进入目标模型的隔离 ACP 进程并保留历史' }
  }
  if (record.route !== routeFingerprint(options)) {
    const sameSystem = record.routeSystem === routeSystemFingerprint(options)
    return {
      ok: false,
      reason: sameSystem
        ? '会话路由参数变化，重开新会话并保留历史'
        : '系统提示已变化，重开新会话并保留历史',
    }
  }
  if (!prefixMatches(options.messages, record.sentCount, record.sentHash)) {
    return { ok: false, reason: '对话前缀已压缩或修改，重开新会话并保留历史' }
  }
  if (record.cancelled !== true && record.outputHash) {
    if (!outputMatches(options.messages, record.sentCount, record.outputHash)) {
      return { ok: false, reason: '最新助手回复已编辑或来自其他 provider，重开新会话并保留历史' }
    }
  }
  const delta = incrementalMessages(options.messages, record.sentCount, { skipToolResults: true })
  if (delta.length === 0) {
    return { ok: false, reason: '没有可增量发送的新消息，重开新会话' }
  }
  return { ok: true }
}

export class SessionCoordinator {
  readonly #live = new Map<string, LiveSession>()
  readonly #store: SessionStore | undefined

  constructor(store?: SessionStore) {
    this.#store = store
  }

  getLive(key: string): LiveSession | undefined {
    return this.#live.get(key)
  }

  async decide(
    key: string,
    options: GenerateOptions,
    accountId: string,
    resumeEnabled: boolean,
  ): Promise<SessionDecision> {
    const wantsTools = (options.tools?.length ?? 0) > 0
    const live = this.#live.get(key)
    if (live) {
      if (live.link.closed) {
        this.#live.delete(key)
      } else if (!live.usesTools && wantsTools) {
        this.#live.delete(key)
        return { kind: 'reset-fresh', reason: '会话从未挂载 MCP 工具升级为带工具会话，重开新会话' }
      } else {
        const verdict = evaluateRecordContinuity(live, options, accountId)
        if (verdict.ok) return { kind: 'reuse', live }
        this.#live.delete(key)
        return { kind: 'reset-fresh', reason: verdict.reason }
      }
    }

    if (resumeEnabled && this.#store) {
      const persisted = await this.#store.get(key)
      if (persisted) {
        const verdict = evaluateRecordContinuity(persisted, options, accountId)
        if (verdict.ok) return { kind: 'load', entry: persisted }
        return { kind: 'reset-fresh', reason: verdict.reason }
      }
    }

    return { kind: 'reset-fresh', reason: '首次建立 Cursor ACP 会话' }
  }

  markInFlight(key: string, live: LiveSession): void {
    this.#live.set(key, live)
    this.#store?.set(key, {
      sessionId: live.sessionId,
      modelId: live.modelId,
      accountId: live.accountId,
      sentCount: live.sentCount,
      sentHash: live.sentHash,
      outputHash: live.outputHash ?? outputHash([]),
      route: live.route,
      routeSystem: live.routeSystem,
      routeVersion: live.routeVersion,
      updatedAt: Date.now(),
      inFlight: true,
    })
  }

  commitTurn(
    key: string,
    live: LiveSession,
    options: GenerateOptions,
    emittedBlocks: readonly ContentBlock[],
    outcome: TurnDeliveryOutcome,
  ): void {
    if (outcome === 'failed') {
      this.#live.delete(key)
      this.#store?.delete(key)
      return
    }

    const nextCount = options.messages.length
    const nextSentHash = prefixHash(options.messages, nextCount)
    const nextOutputHash = outputHash(emittedBlocks)
    const nextRoute = routeFingerprint(options)
    const nextRouteSystem = routeSystemFingerprint(options)

    live.sentCount = nextCount
    live.sentHash = nextSentHash
    live.outputHash = nextOutputHash
    live.route = nextRoute
    live.routeSystem = nextRouteSystem
    live.cancelled = outcome === 'cancelled'
    live.consecutiveErrors = outcome === 'delivered' ? 0 : live.consecutiveErrors + 1

    this.#live.set(key, live)
    this.#store?.set(key, {
      sessionId: live.sessionId,
      modelId: live.modelId,
      accountId: live.accountId,
      sentCount: nextCount,
      sentHash: nextSentHash,
      outputHash: nextOutputHash,
      route: nextRoute,
      routeSystem: nextRouteSystem,
      routeVersion: ROUTE_FINGERPRINT_VERSION,
      updatedAt: Date.now(),
      ...(outcome === 'cancelled' ? { cancelled: true } : {}),
    })
  }

  drop(key: string, deletePersisted = false): LiveSession | undefined {
    const live = this.#live.get(key)
    this.#live.delete(key)
    if (deletePersisted) this.#store?.delete(key)
    return live
  }

  evictForLink(link: AgentLink): void {
    for (const [key, live] of [...this.#live]) {
      if (live.link === link) this.#live.delete(key)
    }
  }
}
