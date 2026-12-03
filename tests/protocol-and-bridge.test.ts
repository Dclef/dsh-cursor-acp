import { describe, expect, it, afterEach } from 'vitest'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { AnyMessage, Stream } from '@agentclientprotocol/sdk'
import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import { AgentLink, boundedFrameStream, CURSOR_LINK_ERROR } from '../src/protocol/agent-link.js'
import { McpToolBridge } from '../src/bridge/mcp-bridge.js'
import { parseCursorPermissionHandoff } from '../src/session/permission.js'
import { sanitizeToolSchema } from '../src/session/tool-schema.js'
import { BRIDGE_ROUTER_TOOL_NAME, planExposedTools } from '../src/session/tool-args.js'

function createMemoryStreamPair(): {
  clientStream: Stream
  sendFromAgent: (msg: AnyMessage) => void
  closeFromAgent: () => void
  receivedByAgent: AnyMessage[]
  onAgentReceive: (fn: (msg: AnyMessage) => void) => void
} {
  let readableCtrl!: ReadableStreamDefaultController<AnyMessage>
  const readable = new ReadableStream<AnyMessage>({
    start(ctrl) { readableCtrl = ctrl },
  })
  const receivedByAgent: AnyMessage[] = []
  let listener: ((msg: AnyMessage) => void) | undefined
  const writable = new WritableStream<AnyMessage>({
    write(chunk) {
      receivedByAgent.push(chunk)
      listener?.(chunk)
    },
  })
  return {
    clientStream: { readable, writable },
    sendFromAgent: (msg) => readableCtrl.enqueue(msg),
    closeFromAgent: () => readableCtrl.close(),
    receivedByAgent,
    onAgentReceive: (fn) => { listener = fn },
  }
}

describe('AgentLink', () => {
  it('suppresses session/update replay notifications during session/load and forwards post-load updates', async () => {
    const pair = createMemoryStreamPair()
    const seenUpdates: string[] = []
    const link = new AgentLink({
      stream: pair.clientStream,
      handlers: {
        onSessionUpdate: (n) => { seenUpdates.push(String(n.update.sessionUpdate)) },
      },
    })
    pair.onAgentReceive((msg) => {
      const req = msg as { id?: number; method?: string; params?: Record<string, unknown> }
      if (req.method === 'initialize') {
        pair.sendFromAgent({ jsonrpc: '2.0', id: req.id!, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } })
      } else if (req.method === 'session/load') {
        const sid = String(req.params?.sessionId)
        pair.sendFromAgent({
          jsonrpc: '2.0',
          method: 'session/update',
          params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'replayed' } } },
        })
        pair.sendFromAgent({ jsonrpc: '2.0', id: req.id!, result: { modes: { currentModeId: 'ask', availableModes: [] } } })
      }
    })

    await link.initialize()
    await link.loadSession({ sessionId: 's-1', cwd: '/tmp', mcpServers: [] })
    expect(seenUpdates).toEqual([])

    pair.sendFromAgent({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: 's-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'live' } } },
    })
    await new Promise((r) => setTimeout(r, 20))
    expect(seenUpdates).toEqual(['agent_message_chunk'])
    await link.close()
  })

  it('rejects oversized frames via boundedFrameStream', async () => {
    const encoder = new TextEncoder()
    const src = new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.enqueue(encoder.encode('x'.repeat(200)))
        ctrl.close()
      },
    })
    const guarded = boundedFrameStream(src, 100)
    const reader = guarded.getReader()
    await expect(reader.read()).rejects.toMatchObject({ code: CURSOR_LINK_ERROR.PROTOCOL_VIOLATION })
  })

  it('returns -32601 on unexpected agent requests (fs/terminal)', async () => {
    const pair = createMemoryStreamPair()
    const unexpected: string[] = []
    const link = new AgentLink({
      stream: pair.clientStream,
      handlers: { onUnexpectedAgentRequest: (method) => { unexpected.push(method) } },
    })
    link.start()
    pair.sendFromAgent({ jsonrpc: '2.0', id: 99, method: 'fs/read_text_file', params: { path: '/etc/passwd' } })
    await new Promise((r) => setTimeout(r, 30))
    expect(unexpected).toEqual(['fs/read_text_file'])
    const reply = pair.receivedByAgent.find((m) => (m as { id?: number }).id === 99) as { error?: { code: number } }
    expect(reply?.error?.code).toBe(-32601)
    await link.close()
  })
})

describe('parseCursorPermissionHandoff', () => {
  const tools: ToolSchema[] = [
    { name: 'ops_bash', description: 'run bash', parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } },
  ]

  it('approves Cursor MCP title format `<serverName>-<tool>: <tool>` and `<serverName>: <tool>`', () => {
    const serverName = 'dsh-tools_a1b2c3d4'
    expect(parseCursorPermissionHandoff({
      sessionId: 's1',
      toolCall: { toolCallId: 'c1', kind: 'other', title: `${serverName}-ops_bash: ops_bash` },
      options: [],
    }, { sessionId: 's1', serverName, tools })).toEqual({ toolName: 'ops_bash' })

    expect(parseCursorPermissionHandoff({
      sessionId: 's1',
      toolCall: { toolCallId: 'c2', kind: 'other', title: `${serverName}: ops_bash` },
      options: [],
    }, { sessionId: 's1', serverName, tools })).toEqual({ toolName: 'ops_bash' })
  })

  it('rejects native Cursor tools and foreign MCP servers', () => {
    const serverName = 'dsh-tools_a1b2c3d4'
    expect(parseCursorPermissionHandoff({
      sessionId: 's1',
      toolCall: { toolCallId: 'c1', kind: 'execute', title: 'Run shell command: rm -rf /' },
      options: [],
    }, { sessionId: 's1', serverName, tools })).toBeUndefined()

    expect(parseCursorPermissionHandoff({
      sessionId: 's1',
      toolCall: { toolCallId: 'c2', kind: 'other', title: 'other-mcp-ops_bash: ops_bash' },
      options: [],
    }, { sessionId: 's1', serverName, tools })).toBeUndefined()
  })
})

describe('sanitizeToolSchema & planExposedTools', () => {
  it('expands $ref, allOf, const, prefixItems, and typeless arrays', () => {
    const cleaned = sanitizeToolSchema({
      name: 'complex_tool',
      description: 'desc',
      parameters: {
        $defs: { Tag: { type: 'string' } },
        type: 'object',
        properties: {
          tag: { $ref: '#/$defs/Tag' },
          mode: { const: 'strict' },
          pair: { type: 'array', prefixItems: [{ type: 'string' }, { type: 'number' }] },
          anyList: { type: 'array' },
        },
        allOf: [{ properties: { extra: { type: 'boolean' } }, required: ['extra'] }],
      },
    })
    const props = cleaned.parameters.properties as Record<string, Record<string, unknown>>
    expect(props.tag?.type).toBe('string')
    expect(props.mode?.enum).toEqual(['strict'])
    expect(props.pair?.prefixItems).toBeUndefined()
    expect(props.pair?.items).toBeTruthy()
    expect(props.anyList?.items).toBeTruthy()
    expect(props.extra?.type).toBe('boolean')
    expect(cleaned.parameters.required).toEqual(['extra'])
  })

  it('routes overflow tools through dsh_call_tool when exceeding maxDirectTools', () => {
    const many: ToolSchema[] = Array.from({ length: 10 }, (_, idx) => ({
      name: `tool_${idx}`,
      description: `Tool ${idx}`,
      parameters: { type: 'object', properties: {} },
    }))
    const plan = planExposedTools(many, { maxDirectTools: 4 })
    expect(plan.exposed.map((t) => t.name)).toContain(BRIDGE_ROUTER_TOOL_NAME)
    expect(plan.routedNames.length).toBeGreaterThan(0)
  })
})

describe('McpToolBridge concurrency & isolation', () => {
  let bridge: McpToolBridge | undefined
  afterEach(async () => {
    await bridge?.close()
    bridge = undefined
  })

  it('serves two concurrent isolated scopes over StreamableHTTP with independent Bearer tokens', async () => {
    void McpServer
    bridge = new McpToolBridge()
    const toolA: ToolSchema = {
      name: 'echo_a',
      description: 'echo a',
      parameters: { type: 'object', properties: { v: { type: 'string' } }, required: ['v'] },
    }
    const toolB: ToolSchema = {
      name: 'echo_b',
      description: 'echo b',
      parameters: { type: 'object', properties: { v: { type: 'string' } }, required: ['v'] },
    }
    const scopeA = await bridge.prepareScope('conv-a', [toolA])
    const scopeB = await bridge.prepareScope('conv-b', [toolB])
    expect('type' in scopeA.server && scopeA.server.type).toBe('http')
    expect('type' in scopeB.server && scopeB.server.type).toBe('http')

    const parkedA: string[] = []
    const parkedB: string[] = []
    bridge.subscribe('conv-a', (call) => {
      parkedA.push(call.name)
      setTimeout(() => bridge?.settleCall({ callId: call.callId, text: 'RES_A', isError: false }), 25)
    })
    bridge.subscribe('conv-b', (call) => {
      parkedB.push(call.name)
      setTimeout(() => bridge?.settleCall({ callId: call.callId, text: 'RES_B', isError: false }), 25)
    })

    const httpSpecOf = (s: typeof scopeA.server) => {
      if (!('type' in s) || s.type !== 'http') throw new Error('expected http')
      return {
        url: s.url,
        headers: Object.fromEntries((s.headers ?? []).map((h) => [h.name, h.value])),
      }
    }

    const specA = httpSpecOf(scopeA.server)
    const specB = httpSpecOf(scopeB.server)
    const clientA = new Client({ name: 'test-a', version: '0.1.0' })
    const clientB = new Client({ name: 'test-b', version: '0.1.0' })
    const transportA = new StreamableHTTPClientTransport(new URL(specA.url), {
      requestInit: { headers: specA.headers },
    })
    const transportB = new StreamableHTTPClientTransport(new URL(specB.url), {
      requestInit: { headers: specB.headers },
    })

    await Promise.all([clientA.connect(transportA), clientB.connect(transportB)])
    const [listA, listB] = await Promise.all([clientA.listTools(), clientB.listTools()])
    expect(listA.tools.map((t) => t.name)).toEqual(['echo_a'])
    expect(listB.tools.map((t) => t.name)).toEqual(['echo_b'])

    const [resA, resB] = await Promise.all([
      clientA.callTool({ name: 'echo_a', arguments: { v: '1' } }),
      clientB.callTool({ name: 'echo_b', arguments: { v: '2' } }),
    ])
    expect(parkedA).toEqual(['echo_a'])
    expect(parkedB).toEqual(['echo_b'])
    expect((resA.content as Array<{ text: string }>)[0]?.text).toBe('RES_A')
    expect((resB.content as Array<{ text: string }>)[0]?.text).toBe('RES_B')

    await Promise.all([clientA.close(), clientB.close()])
  })
})
