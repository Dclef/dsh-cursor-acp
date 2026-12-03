import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, afterEach } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { AnyMessage, Stream } from '@agentclientprotocol/sdk'
import { MessageId, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, RequestMessage, StreamChunk, ToolSchema } from '@deepseek-ai/dsh-llm'
import { AgentLink } from '../src/protocol/agent-link.js'
import { CatalogStore, parseContextWindowFromModelId } from '../src/session/catalog-store.js'
import { CursorAcpAdapter } from '../src/session/adapter.js'
import { createFileSessionStore } from '../src/session/session-store.js'
import { evaluateRecordContinuity, SessionCoordinator } from '../src/session/session-coordinator.js'
import { ROUTE_FINGERPRINT_VERSION, routeFingerprint, routeSystemFingerprint, prefixHash, outputHash } from '../src/session/session-reuse.js'

function msgUser(id: string, text: string): RequestMessage {
  return { id: MessageId(id), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] }
}

function msgAssistant(id: string, blocks: Extract<RequestMessage, { role: 'assistant' }>['content']): RequestMessage {
  return { id: MessageId(id), role: 'assistant', source: { kind: 'model', provider: 'cursor-acp', model: 'default[]' }, content: blocks }
}

function msgTool(id: string, callId: string, text: string): RequestMessage {
  return {
    id: MessageId(id),
    role: 'tool',
    toolCallId: ToolCallId(callId),
    source: { kind: 'tool', callId: ToolCallId(callId) },
    content: [{ type: 'text', text }],
  } as RequestMessage
}

describe('CatalogStore', () => {
  const dirs: string[] = []
  afterEach(async () => {
    // Windows 上目录删除可能撞上 catalog 原子写的收尾，重试几次避免误报。
    for (const d of dirs.splice(0)) {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        try {
          await rm(d, { recursive: true, force: true })
          break
        } catch {
          await new Promise((r) => setTimeout(r, 40))
        }
      }
    }
  })

  it('parses context windows from parameterised Cursor model ids', () => {
    expect(parseContextWindowFromModelId('claude-opus-5-5[context=300k,effort=medium]')).toBe(300_000)
    expect(parseContextWindowFromModelId('claude-opus-4-8[context=1m]')).toBe(1_000_000)
    expect(parseContextWindowFromModelId('default[]')).toBeUndefined()
  })

  it('persists observed models, aggregates by family, and filters hiddenModels', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cursor-cat-'))
    dirs.push(dir)
    let hidden = ['grok-4.7[context=256k]']
    const store = new CatalogStore({ cacheDir: dir, readHiddenModels: () => hidden })
    store.observeSessionResponse({
      configOptions: [{
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: 'default[]',
        options: [
          { value: 'default[]', name: 'Auto' },
          { value: 'grok-4.7[context=256k]', name: 'grok-4.7' },
        ],
      }],
    })

    // 聚合后 model id 是 family 基名；该 family 唯一的 variant 被隐藏 → 整体隐藏
    const visible = await store.listVisibleModels('cursor-acp')
    expect(visible.map((m) => m.id)).toEqual(['default'])
    hidden = []
    const allVisible = await store.listVisibleModels('cursor-acp')
    expect(allVisible.map((m) => m.id)).toEqual(['default', 'grok-4.7'])

    const resolved = await store.resolveModel('cursor-acp', 'grok-4.7[context=256k]')
    expect(resolved.id).toBe('grok-4.7')
    expect(resolved.context?.contextWindow).toBe(256_000)
    await store.flush()

    // 验证重启后可从磁盘 catalog.json 读回（磁盘保留原始 variant，aggregate 在读取时做）
    const reloaded = new CatalogStore({ cacheDir: dir })
    const fromDisk = await reloaded.listAllModels('cursor-acp')
    expect(fromDisk.map((m) => m.id)).toEqual(['default[]', 'grok-4.7[context=256k]'])
  })

  it('exposes one effort per real catalogue variant and never fabricates an absent one', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cursor-effort-'))
    dirs.push(dir)
    const store = new CatalogStore({ cacheDir: dir })
    store.observeSessionResponse({
      configOptions: [{
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: 'claude-opus-5[context=300k,effort=high]',
        options: [
          { value: 'claude-opus-5[context=300k,effort=low]', name: 'claude-opus-5' },
          { value: 'claude-opus-5[context=300k,effort=high]', name: 'claude-opus-5' },
          { value: 'kimi-k3[reasoning=max]', name: 'kimi-k3' },
          { value: 'claude-opus-4-5[thinking=true]', name: 'claude-opus-4-5' },
        ],
      }],
    })

    const opus = await store.resolveModel('cursor-acp', 'claude-opus-5')
    expect(opus.id).toBe('claude-opus-5')
    expect(opus.reasoning?.efforts.map((e) => e.id)).toEqual(['low', 'high'])
    expect(opus.reasoning?.defaultEffort).toBe('low')

    const kimi = await store.resolveModel('cursor-acp', 'kimi-k3')
    expect(kimi.reasoning?.efforts.map((e) => e.id)).toEqual(['max'])

    // 无档位参数的 family 不暴露 reasoning（不给用户一个选了也切不动的旋钮）
    const plain = await store.resolveModel('cursor-acp', 'claude-opus-4-5')
    expect(plain.reasoning).toBeUndefined()

    // 档位 → 名册里真实存在的 variant；不存在的档位回落首个 variant（绝不构造新 id）
    expect(await store.resolveVariant('claude-opus-5', 'high')).toBe('claude-opus-5[context=300k,effort=high]')
    expect(await store.resolveVariant('claude-opus-5', 'low')).toBe('claude-opus-5[context=300k,effort=low]')
    expect(await store.resolveVariant('claude-opus-5', 'xhigh')).toBe('claude-opus-5[context=300k,effort=low]')
    expect(await store.resolveVariant('claude-opus-5')).toBe('claude-opus-5[context=300k,effort=low]')
    await store.flush()
  })

  it('uses parameterized thought_level options as the selectable efforts', async () => {
    const store = new CatalogStore()
    store.observeEffortListing({
      models: [{
        value: 'grok-4.7',
        name: 'Grok 4.7',
        configOptions: [{
          id: 'reasoning_effort',
          category: 'thought_level',
          currentValue: 'high',
          options: [
            { value: 'xhigh', name: 'Extra High' },
            { value: 'low', name: 'Low' },
            { value: 'high', name: 'High' },
            { value: 'medium', name: 'Medium' },
          ],
        }],
      }],
    })

    const resolved = await store.resolveModel('cursor-acp', 'grok-4.7')
    expect(resolved.reasoning?.efforts.map((effort) => effort.id)).toEqual(['low', 'medium', 'high', 'xhigh'])
    expect(resolved.reasoning?.defaultEffort).toBe('high')
    expect(await store.resolveEffort('grok-4.7', 'medium')).toEqual({ configId: 'reasoning_effort', value: 'medium' })
    expect(await store.resolveEffort('grok-4.7', 'max')).toBeUndefined()
    expect(await store.hasEffortSpec('grok-4.7')).toBe(true)
  })

  it('marks a family fast only when the listing says fast is on', async () => {
    const store = new CatalogStore()
    store.observeSessionResponse({
      configOptions: [{
        id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'grok-4.7',
        options: [
          { value: 'grok-4.7', name: 'Grok 4.7' },
          { value: 'gpt-5.4', name: 'GPT-5.4' },
        ],
      }],
    })
    store.observeEffortListing({
      models: [
        { value: 'grok-4.7', configOptions: [{ id: 'fast', currentValue: 'true', options: [{ value: 'false' }, { value: 'true' }] }] },
        { value: 'gpt-5.4', configOptions: [{ id: 'fast', currentValue: 'false', options: [{ value: 'false' }, { value: 'true' }] }] },
      ],
    })
    const families = await store.listFamilies()
    expect(families.find((family) => family.id === 'grok-4.7')?.fast).toBe(true)
    expect(families.find((family) => family.id === 'gpt-5.4')?.fast).toBeUndefined()
  })

  it('ignores boolean thinking switches instead of turning them into effort tiers', async () => {
    const store = new CatalogStore()
    store.observeEffortListing({
      models: [{
        value: 'claude-opus-4-6',
        configOptions: [{
          id: 'thinking',
          category: 'thought_level',
          currentValue: 'true',
          options: [{ value: 'false', name: 'Off' }, { value: 'true', name: 'On' }],
        }],
      }],
    })
    expect(await store.hasEffortSpec('claude-opus-4-6')).toBe(false)
    const resolved = await store.resolveModel('cursor-acp', 'claude-opus-4-6')
    expect(resolved.reasoning).toBeUndefined()
  })

  it('recovers the context window from the parameterized listing', async () => {
    // 参数化名册的 model id 不带 [context=…]，上下文只能从 listing 的 context 项补回来，
    // 否则 DSH 的 compaction 会报 "no context capacity"
    const store = new CatalogStore()
    store.observeSessionResponse({
      configOptions: [{
        id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'grok-4.7',
        options: [{ value: 'grok-4.7', name: 'Grok 4.7' }],
      }],
    })
    store.observeEffortListing({
      models: [{
        value: 'grok-4.7',
        configOptions: [{
          id: 'context',
          category: 'model_config',
          currentValue: '256k',
          options: [{ value: '256k', name: '256k' }, { value: '500k', name: '500k' }],
        }],
      }],
    })
    const resolved = await store.resolveModel('cursor-acp', 'grok-4.7')
    expect(resolved.context?.contextWindow).toBe(256_000)
  })

  it('keeps a recovered context window when a parameterized session reports bare names again', async () => {
    const store = new CatalogStore()
    const session = (current: string) => ({
      configOptions: [{
        id: 'model', name: 'Model', category: 'model', type: 'select' as const, currentValue: current,
        options: [{ value: 'grok-4.7', name: 'Grok 4.7' }],
      }],
    })
    store.observeSessionResponse(session('grok-4.7'))
    store.observeEffortListing({
      models: [{
        value: 'grok-4.7',
        configOptions: [{
          id: 'context', category: 'model_config', currentValue: '256k',
          options: [{ value: '256k', name: '256k' }, { value: '500k', name: '500k' }],
        }],
      }],
    })
    expect((await store.resolveModel('cursor-acp', 'grok-4.7')).context?.contextWindow).toBe(256_000)
    // 新 ACP 进程的 session/new 又只给裸名，容量不能因此丢回兜底值
    store.observeSessionResponse(session('grok-4.7'))
    expect((await store.resolveModel('cursor-acp', 'grok-4.7')).context?.contextWindow).toBe(256_000)
  })

  it('never resolves a model without context capacity', async () => {
    // DSH compaction 缺 contextWindow 会直接拒绝切模型，所以未知窗口给保守下限
    const store = new CatalogStore()
    store.observeSessionResponse({
      configOptions: [{
        id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'kimi-k3',
        options: [{ value: 'kimi-k3', name: 'Kimi K3' }],
      }],
    })
    const resolved = await store.resolveModel('cursor-acp', 'kimi-k3')
    expect(resolved.context?.contextWindow).toBeGreaterThan(0)
  })

  it('treats a hidden bracket variant and the bare family name as the same model', async () => {
    let hidden = ['grok-4.7[context=256k,reasoning_effort=high,fast=true]']
    const store = new CatalogStore({ readHiddenModels: () => hidden })
    store.observeSessionResponse({
      configOptions: [{
        id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'grok-4.7',
        options: [
          { value: 'grok-4.7', name: 'Grok 4.7' },
          { value: 'kimi-k3', name: 'Kimi K3' },
        ],
      }],
    })
    expect((await store.listVisibleModels('cursor-acp')).map((m) => m.id)).toEqual(['kimi-k3'])
    hidden = ['grok-4.7']
    expect((await store.listVisibleModels('cursor-acp')).map((m) => m.id)).toEqual(['kimi-k3'])
  })
})

describe('SessionCoordinator continuity decisions', () => {
  it('decides reset-fresh on model switch or account switch, ok on incremental user message', () => {
    const baseOpts: GenerateOptions = {
      provider: 'cursor-acp',
      model: 'default[]',
      messages: [msgUser('u1', 'hi')],
    }
    const record = {
      sessionId: 's1',
      modelId: 'default[]',
      accountId: 'primary',
      sentCount: 1,
      sentHash: prefixHash(baseOpts.messages, 1),
      outputHash: outputHash([{ type: 'text', text: 'hello' }]),
      route: routeFingerprint(baseOpts),
      routeSystem: routeSystemFingerprint(baseOpts),
      routeVersion: ROUTE_FINGERPRINT_VERSION,
    }

    const nextOpts: GenerateOptions = {
      ...baseOpts,
      messages: [msgUser('u1', 'hi'), msgAssistant('a1', [{ type: 'text', text: 'hello' }]), msgUser('u2', 'next')],
    }
    expect(evaluateRecordContinuity(record, nextOpts, 'primary')).toEqual({ ok: true })
    expect(evaluateRecordContinuity(record, { ...nextOpts, model: 'grok-4.7[]' }, 'primary').ok).toBe(false)
    expect(evaluateRecordContinuity(record, nextOpts, 'acc_other').ok).toBe(false)
    void SessionCoordinator
  })
})

describe('CursorAcpAdapter end-to-end tool loop & session/load recovery', () => {
  const dirs: string[] = []
  afterEach(async () => {
    for (const d of dirs.splice(0)) {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        try {
          await rm(d, { recursive: true, force: true })
          break
        } catch {
          await new Promise((r) => setTimeout(r, 40))
        }
      }
    }
  })

  it('streams reasoning+text, parks MCP tool calls, resumes with tool results inside one prompt, and recovers via session/load', async () => {
    const cacheDir = await mkdtemp(join(tmpdir(), 'cursor-adapter-'))
    dirs.push(cacheDir)

    let currentMcpSpec: { url: string; headers: Record<string, string>; name: string } | undefined
    let sessionSeq = 0
    const seenMethods: string[] = []

    const makeFakeLink = () => {
      let ctrl!: ReadableStreamDefaultController<AnyMessage>
      const readable = new ReadableStream<AnyMessage>({ start(c) { ctrl = c } })
      const send = (m: AnyMessage) => ctrl.enqueue(m)
      const writable = new WritableStream<AnyMessage>({
        async write(msg) {
          const req = msg as { id?: number; method?: string; params?: Record<string, unknown> }
          if (!req.method) return
          seenMethods.push(req.method)
          if (req.method === 'initialize') {
            send({ jsonrpc: '2.0', id: req.id!, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: { image: true } } } })
            return
          }
          if (req.method === 'session/new') {
            const servers = (req.params?.mcpServers as Array<{ type: string; name: string; url: string; headers?: Array<{ name: string; value: string }> }>) ?? []
            if (servers[0]?.type === 'http') {
              currentMcpSpec = {
                name: servers[0].name,
                url: servers[0].url,
                headers: Object.fromEntries((servers[0].headers ?? []).map((h) => [h.name, h.value])),
              }
            }
            const sid = `sess-${++sessionSeq}`
            send({
              jsonrpc: '2.0',
              id: req.id!,
              result: {
                sessionId: sid,
                modes: { currentModeId: 'agent', availableModes: [{ id: 'agent', name: 'Agent' }, { id: 'ask', name: 'Ask' }] },
                configOptions: [{
                  id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'default[]',
                  options: [{ value: 'default[]', name: 'Auto' }],
                }],
              },
            })
            return
          }
          if (req.method === 'session/load') {
            const sid = String(req.params?.sessionId)
            // 发送重放历史（应被 AgentLink 吞掉）
            send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OLD_REPLAY' } } } })
            send({
              jsonrpc: '2.0',
              id: req.id!,
              result: {
                modes: { currentModeId: 'ask', availableModes: [{ id: 'ask', name: 'Ask' }] },
                configOptions: [{ id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'default[]', options: [{ value: 'default[]', name: 'Auto' }] }],
              },
            })
            return
          }
          if (req.method === 'session/set_mode' || req.method === 'session/set_config_option') {
            send({ jsonrpc: '2.0', id: req.id!, result: {} })
            return
          }
          if (req.method === 'session/prompt') {
            const sid = String(req.params?.sessionId)
            const promptArr = (req.params?.prompt as Array<{ text?: string }>) ?? []
            const fullText = promptArr.map((p) => p.text ?? '').join('\n')
            if (fullText.includes('USE_TOOL') && currentMcpSpec) {
              // 1. 先吐一点思考
              send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking...' } } } })
              // 2. 通过真正的 StreamableHTTPClientTransport 调进桥
              const mcpClient = new Client({ name: 'fake-cursor', version: '0.1.0' })
              const transport = new StreamableHTTPClientTransport(new URL(currentMcpSpec.url), {
                requestInit: { headers: currentMcpSpec.headers },
              })
              await mcpClient.connect(transport)
              const toolRes = await mcpClient.callTool({ name: 'dsh_ping', arguments: { x: '42' } })
              const returnedText = (toolRes.content as Array<{ text: string }>)[0]?.text ?? ''
              await mcpClient.close()
              // 3. 把工具结果拼入最终答复并结束 prompt
              send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `DONE:${returnedText}` } } } })
              send({ jsonrpc: '2.0', id: req.id!, result: { stopReason: 'end_turn' } })
              return
            }
            send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'AFTER_LOAD_OK' } } } })
            send({ jsonrpc: '2.0', id: req.id!, result: { stopReason: 'end_turn' } })
          }
        },
      })
      const stream: Stream = { readable, writable }
      const link = new AgentLink({ stream })
      return link
    }

    let activeLink = makeFakeLink()
    const catalog = new CatalogStore({ cacheDir })
    const sessionStore = createFileSessionStore(cacheDir)
    const adapter = new CursorAcpAdapter({
      catalog,
      sessionStore,
      resolveAccountId: () => 'primary',
      acquireRuntime: async (modelKey, handlers) => {
        activeLink.setHandlers(handlers)
        if (!activeLink.initialized) await activeLink.initialize()
        return {
          runtimeKey: `primary@1::${modelKey}`,
          modelKey,
          accountId: 'primary',
          accountRevision: 1,
          workspaceCwd: cacheDir,
          link: activeLink,
        }
      },
      recycleLink: async (link) => { await link.close() },
      readSettings: () => ({ agentMode: 'ask', resumeSessions: true, bridgeParkSettleMs: 10 }),
    })

    const tools: ToolSchema[] = [{
      name: 'dsh_ping',
      description: 'ping tool',
      parameters: { type: 'object', properties: { x: { type: 'string' } }, required: ['x'] },
    }]

    // Turn 1 Part 1: model requests dsh_ping
    const turn1Msgs: RequestMessage[] = [msgUser('u1', 'USE_TOOL please')]
    const chunks1: StreamChunk[] = []
    for await (const chunk of adapter.stream({
      provider: 'cursor-acp',
      model: 'default[]',
      sessionId: 'dsh-conv-1' as GenerateOptions['sessionId'],
      messages: turn1Msgs,
      tools,
    })) {
      chunks1.push(chunk)
    }

    const toolBlock = chunks1.find((c) => c.type === 'block-end' && c.block.type === 'tool-call')
    expect(toolBlock).toBeDefined()
    const callId = (toolBlock as Extract<StreamChunk, { type: 'block-end' }> & { block: { id: string } }).block.id
    expect(chunks1.at(-1)).toEqual({ type: 'finish', reason: { kind: 'tool-calls' } })
    expect(seenMethods).toContain('session/set_mode')

    // Turn 1 Part 2: DSH executes tool and feeds result back into the SAME prompt
    const assistantBlocks = chunks1
      .filter((c): c is Extract<StreamChunk, { type: 'block-end' }> => c.type === 'block-end')
      .map((c) => c.block)
    const turn1ResumeMsgs: RequestMessage[] = [
      ...turn1Msgs,
      msgAssistant('a1-part1', assistantBlocks),
      msgTool('t1', callId, 'PONG_FROM_DSH'),
    ]
    const chunks2: StreamChunk[] = []
    for await (const chunk of adapter.stream({
      provider: 'cursor-acp',
      model: 'default[]',
      sessionId: 'dsh-conv-1' as GenerateOptions['sessionId'],
      messages: turn1ResumeMsgs,
      tools,
    })) {
      chunks2.push(chunk)
    }
    const finalText = chunks2.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')
    expect(finalText).toBe('DONE:PONG_FROM_DSH')
    expect(chunks2.at(-1)).toEqual({ type: 'finish', reason: { kind: 'stop' } })

    // Simulate process restart / idle eviction -> Turn 2 should recover via session/load (and suppress OLD_REPLAY!)
    await sessionStore.flush()
    await activeLink.close()
    adapter.evictLink(activeLink)
    activeLink = makeFakeLink()

    const turn2FinalAssistant = chunks2
      .filter((c): c is Extract<StreamChunk, { type: 'block-end' }> => c.type === 'block-end')
      .map((c) => c.block)
    const turn2Msgs: RequestMessage[] = [
      ...turn1ResumeMsgs,
      msgAssistant('a1-part2', turn2FinalAssistant),
      msgUser('u2', 'follow up after restart'),
    ]
    const chunks3: StreamChunk[] = []
    for await (const chunk of adapter.stream({
      provider: 'cursor-acp',
      model: 'default[]',
      sessionId: 'dsh-conv-1' as GenerateOptions['sessionId'],
      messages: turn2Msgs,
      tools,
    })) {
      chunks3.push(chunk)
    }
    expect(seenMethods).toContain('session/load')
    const afterLoadText = chunks3.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')
    expect(afterLoadText).toBe('AFTER_LOAD_OK')
    expect(afterLoadText).not.toContain('OLD_REPLAY')

    await adapter.dispose()
    await activeLink.close()
    await sessionStore.close()
  })
})
