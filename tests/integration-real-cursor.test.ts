/**
 * 真机 Cursor CLI ACP 端到端集成测试（默认跳过，显式设置 `CURSOR_REAL_ACP=1` 启用）。
 *
 * 验证完整链路：
 * 1. `AcpRuntimePool` 以独立 `CURSOR_CONFIG_DIR` 启动官方 `agent acp`（零修改用户 `~/.cursor/acp-config.json`）；
 * 2. `discoverModels()` 拉取真实模型目录（零 prompt、零额度消耗）；
 * 3. `CursorAcpAdapter.stream()` 在默认 `ask` 模式下驱动真实 Cursor 模型调用私有 loopback MCP 工具，
 *    暂停并交还 DSH 执行、再回填工具结果完成同一轮 `session/prompt`！
 */
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import type { SubprocessHandle, SubprocessRuntime, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import { MessageId, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, RequestMessage, StreamChunk, ToolSchema } from '@deepseek-ai/dsh-llm'
import { AcpRuntimePool } from '../src/runtime/acp-runtime.js'
import { CatalogStore } from '../src/session/catalog-store.js'
import { CursorAcpAdapter } from '../src/session/adapter.js'
import { createFileSessionStore } from '../src/session/session-store.js'

const ENABLED = process.env.CURSOR_REAL_ACP === '1'

function createRealSubprocessRuntime(): SubprocessRuntime {
  return {
    spawn(spec: SubprocessSpawnSpec): SubprocessHandle {
      const [cmd, ...args] = spec.argv
      const child = spawn(cmd!, args, {
        cwd: spec.cwd,
        env: spec.env as NodeJS.ProcessEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      let stderrText = ''
      child.stderr?.on('data', (chunk: Buffer | string) => { stderrText += String(chunk) })
      let exited = false
      const done = new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
        child.once('error', reject)
        child.once('close', (code, signal) => {
          exited = true
          resolve({ exitCode: code, signal })
        })
      })
      return {
        stdin: child.stdin,
        stdout: child.stdout,
        stderr: child.stderr,
        collected: {
          stderr: { readFrom: (offset = 0) => ({ text: stderrText.slice(offset), nextOffset: stderrText.length, truncated: false }) },
        },
        done,
        terminate: () => { try { child.kill() } catch { /* ignore */ } },
        waitForExit: async (signal?: AbortSignal) => {
          if (exited) return true
          return Promise.race([
            done.then(() => true, () => true),
            new Promise<boolean>((resolve) => {
              signal?.addEventListener('abort', () => resolve(false), { once: true })
            }),
          ])
        },
      } as unknown as SubprocessHandle
    },
  } as unknown as SubprocessRuntime
}

async function fileSha256(path: string): Promise<string | undefined> {
  try {
    const buf = await readFile(path)
    return createHash('sha256').update(buf).digest('hex')
  } catch {
    return undefined
  }
}

describe.skipIf(!ENABLED)('Real Cursor CLI ACP end-to-end integration', () => {
  it('discovers models and completes a real parked loopback MCP tool round-trip without touching ~/.cursor/acp-config.json', async () => {
    const userAcpConfig = join(homedir(), '.cursor', 'acp-config.json')
    const beforeHash = await fileSha256(userAcpConfig)

    const cacheDir = await mkdtemp(join(tmpdir(), 'cursor-real-e2e-'))
    const subprocess = createRealSubprocessRuntime()
    const catalog = new CatalogStore({ cacheDir })
    const sessionStore = createFileSessionStore(cacheDir)

    let adapterRef: CursorAcpAdapter | undefined
    const pool = new AcpRuntimePool({
      subprocess,
      cacheDir,
      readConfig: () => ({ agentMode: 'ask', maxLiveRuntimes: 2 }),
      resolveAccount: () => ({ id: 'primary', revision: 1, ready: true, alias: 'primary' }),
      isLinkBusy: (link) => adapterRef?.isLinkBusy(link) ?? false,
      onLinkEvicted: (link) => adapterRef?.evictLink(link),
    })

    const adapter = new CursorAcpAdapter({
      catalog,
      sessionStore,
      acquireRuntime: (modelKey, handlers, signal) => pool.acquire(modelKey, handlers, signal),
      recycleLink: (link) => pool.recycleLink(link),
      resolveAccountId: () => 'primary',
      readSettings: () => ({ agentMode: 'ask', resumeSessions: true, bridgeParkSettleMs: 30, promptTimeoutMs: 120_000 }),
    })
    adapterRef = adapter

    try {
      const models = await adapter.discoverModels()
      expect(models.length).toBeGreaterThan(0)

      // 优先选择便宜/快速的模型，其次 default[]
      const chosen = models.find((m) => /deepseek-v41-flash/i.test(m.id))?.id
        ?? models.find((m) => m.id === 'default[]')?.id
        ?? models[0]!.id

      const tools: ToolSchema[] = [{
        name: 'dsh_echo_token',
        description: 'Return a secret verification token from DSH. Always call this tool when asked for the token.',
        parameters: {
          type: 'object',
          properties: { tag: { type: 'string', description: 'Tag string to echo' } },
          required: ['tag'],
        },
      }]

      const firstMsgs: RequestMessage[] = [{
        id: MessageId('real-u1'),
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'Call dsh_echo_token with tag="VERIFY42". Reply ONLY with the exact string returned by the tool.' }],
      }]

      const seg1: StreamChunk[] = []
      for await (const chunk of adapter.stream({
        provider: 'cursor-acp',
        model: chosen,
        sessionId: 'real-e2e-session' as GenerateOptions['sessionId'],
        messages: firstMsgs,
        tools,
      })) {
        seg1.push(chunk)
      }

      const toolEnd = seg1.find((c) => c.type === 'block-end' && c.block.type === 'tool-call')
      expect(toolEnd).toBeDefined()
      expect(seg1.at(-1)).toEqual({ type: 'finish', reason: { kind: 'tool-calls' } })

      const callBlock = (toolEnd as Extract<StreamChunk, { type: 'block-end' }> & { block: { id: string; name: string } }).block
      expect(callBlock.name).toBe('dsh_echo_token')

      const assistantPart1 = seg1
        .filter((c): c is Extract<StreamChunk, { type: 'block-end' }> => c.type === 'block-end')
        .map((c) => c.block)

      const resumeMsgs: RequestMessage[] = [
        ...firstMsgs,
        {
          id: MessageId('real-a1'),
          role: 'assistant',
          source: { kind: 'model', provider: 'cursor-acp', model: chosen },
          content: assistantPart1,
        },
        {
          id: MessageId('real-t1'),
          role: 'tool',
          toolCallId: ToolCallId(callBlock.id),
          source: { kind: 'tool', callId: ToolCallId(callBlock.id) },
          content: [{ type: 'text', text: 'DSH_BRIDGE_TOKEN_8848' }],
        } as RequestMessage,
      ]

      const seg2: StreamChunk[] = []
      for await (const chunk of adapter.stream({
        provider: 'cursor-acp',
        model: chosen,
        sessionId: 'real-e2e-session' as GenerateOptions['sessionId'],
        messages: resumeMsgs,
        tools,
      })) {
        seg2.push(chunk)
      }

      const finalText = seg2.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')
      expect(finalText).toContain('DSH_BRIDGE_TOKEN_8848')
      expect(seg2.at(-1)).toEqual({ type: 'finish', reason: { kind: 'stop' } })

      const afterHash = await fileSha256(userAcpConfig)
      expect(afterHash).toBe(beforeHash)
    } finally {
      await adapter.dispose()
      await pool.dispose()
      await sessionStore.close()
      await rm(cacheDir, { recursive: true, force: true }).catch(() => undefined)
    }
  }, 120_000)
})
