/**
 * 插件配置唯一定义（Cursor ACP）。
 */
import Schema from '@deepseek-ai/schemastery'
import type { Volatile } from '@deepseek-ai/cordis'
import { normalizeCursorAcpSettings } from './host/settings-store.js'
import type { CursorAcpStoredSettings } from './host/settings-store.js'

export interface CursorAcpHostConfig {
  /** 隐藏的模型 ID 列表（不出现在 DSH 模型选择器中；进行中的会话不受影响）。 */
  hiddenModels?: string[]
  /** ACP 会话模式：默认 `ask`（关闭 Cursor 内置编辑/终端工具，同时放行私有 MCP 工具桥）；也支持 `plan` / `agent`。 */
  agentMode?: string
  /** Agent 模式提交时是否让 Cursor 署名。`off` / `on` 写入隔离配置；`keep` 不写文件。 */
  attribution?: string
  /** Cursor CLI 路径覆写；留空自动探测 PATH、agent.cmd 与默认安装目录。 */
  cliPath?: string
  /** 传给 `agent acp` 的额外命令行参数。 */
  extraArgs?: string[]
  /** 单个 ACP 请求默认超时（毫秒）。 */
  requestTimeoutMs?: number
  /** initialize 握手等待上限（毫秒）。 */
  handshakeTimeoutMs?: number
  /** `session/prompt` 无活动超时上限（毫秒）；收到流式进展或 MCP 工具往返时自动续期，宿主执行工具期间暂停计时。 */
  promptTimeoutMs?: number
  /** 并发 MCP tools/call 聚合窗口（毫秒）。 */
  bridgeParkSettleMs?: number
  /** 出网代理地址（如 http://127.0.0.1:7890）；留空继承宿主/系统代理。 */
  proxyUrl?: string
  /** Cursor 额度查询 API 基址（默认 https://api2.cursor.sh）。 */
  usageBaseUrl?: string
  /** 跨进程恢复 ACP 会话（`session/load`）。 */
  resumeSessions?: boolean
  /** 同时保活的按模型隔离 ACP 进程数上限（默认 4，范围 1–8）。 */
  maxLiveRuntimes?: number
  /** 用户取消后等待 agent 确认停止的上限（毫秒）；0 表示立即回收。 */
  cancelGraceMs?: number
  /** 空闲 ACP 进程保留时长（毫秒）；超时回收，下次通过 `session/load` 接回。0 表示不回收。 */
  idleRecycleMs?: number
}

export const LIVE_SETTING_KEYS = [
  'hiddenModels',
  'agentMode',
  'attribution',
  'cliPath',
  'proxyUrl',
  'usageBaseUrl',
  'resumeSessions',
  'maxLiveRuntimes',
  'cancelGraceMs',
  'idleRecycleMs',
] as const

export type LiveSettingKey = (typeof LIVE_SETTING_KEYS)[number]

export type CursorAcpPluginConfig = Omit<CursorAcpHostConfig, LiveSettingKey> & {
  [K in LiveSettingKey]?: CursorAcpHostConfig[K] | Volatile<CursorAcpHostConfig[K]>
}

function readSetting<T>(value: T | Volatile<T>): T {
  if (value !== null && typeof value === 'object' && 'get' in value && typeof (value as Volatile<T>).get === 'function') {
    return (value as Volatile<T>).get() as T
  }
  return value as T
}

export function liveHostConfig(config: CursorAcpPluginConfig): CursorAcpHostConfig {
  return {
    ...config,
    get hiddenModels() { return readSetting(config.hiddenModels) },
    get agentMode() { return readSetting(config.agentMode) },
    get attribution() { return readSetting(config.attribution) },
    get cliPath() { return readSetting(config.cliPath) },
    get proxyUrl() { return readSetting(config.proxyUrl) },
    get usageBaseUrl() { return readSetting(config.usageBaseUrl) },
    get resumeSessions() { return readSetting(config.resumeSessions) },
    get maxLiveRuntimes() { return readSetting(config.maxLiveRuntimes) },
    get cancelGraceMs() { return readSetting(config.cancelGraceMs) },
    get idleRecycleMs() { return readSetting(config.idleRecycleMs) },
  }
}

/**
 * 每次读字段都先看 settings.json 里的合法值，没有再回落宿主配置。
 * `extraArgs` / 超时 / `promptTimeoutMs` / `bridgeParkSettleMs` 不在面板文件里，直接透传 base。
 */
export function overlayStoredConfig(
  base: CursorAcpHostConfig,
  read: () => CursorAcpStoredSettings,
): CursorAcpHostConfig {
  const stored = (): CursorAcpStoredSettings => {
    try { return normalizeCursorAcpSettings(read()) }
    catch { return {} }
  }
  const text = (key: 'agentMode' | 'attribution' | 'cliPath' | 'proxyUrl' | 'usageBaseUrl'): string | undefined => {
    const value = stored()[key]
    return typeof value === 'string' ? value : base[key]
  }
  const integer = (
    key: 'maxLiveRuntimes' | 'idleRecycleMs' | 'cancelGraceMs',
    min: number,
    max: number,
  ): number | undefined => {
    const value = stored()[key]
    if (typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max) return value
    return base[key]
  }
  return {
    get hiddenModels() {
      const value = stored().hiddenModels
      return Array.isArray(value) ? value : base.hiddenModels
    },
    get agentMode() { return text('agentMode') },
    get attribution() { return text('attribution') },
    get cliPath() { return text('cliPath') },
    get extraArgs() { return base.extraArgs },
    get requestTimeoutMs() { return base.requestTimeoutMs },
    get handshakeTimeoutMs() { return base.handshakeTimeoutMs },
    get promptTimeoutMs() { return base.promptTimeoutMs },
    get bridgeParkSettleMs() { return base.bridgeParkSettleMs },
    get proxyUrl() { return text('proxyUrl') },
    get usageBaseUrl() { return text('usageBaseUrl') },
    get resumeSessions() {
      const value = stored().resumeSessions
      return typeof value === 'boolean' ? value : base.resumeSessions
    },
    get maxLiveRuntimes() { return integer('maxLiveRuntimes', 1, 8) },
    get cancelGraceMs() { return integer('cancelGraceMs', 0, 60_000) },
    get idleRecycleMs() { return integer('idleRecycleMs', 0, 3_600_000) },
  }
}

export const Config = Schema.object({
  hiddenModels: Schema.array(Schema.string()).default([]).volatile().description('不出现在 DSH 模型选择器中的模型 ID 列表'),
  agentMode: Schema.string().default('ask').volatile().description('ACP 会话模式（默认 ask 以关闭 Cursor 内置写/终端工具，同时保持私有 MCP 桥可用；可选 plan / agent）'),
  attribution: Schema.string().default('off').volatile().description('Agent 模式提交时的 Cursor 署名：off 不署名（默认），on 保留署名，keep 不写隔离配置'),
  cliPath: Schema.string().default('').volatile().description('Cursor CLI 路径覆写；留空自动探测 PATH、agent.cmd 与默认安装目录'),
  extraArgs: Schema.array(Schema.string()).default([]).description('传给 agent acp 的额外命令行参数'),
  requestTimeoutMs: Schema.natural().default(30_000).description('单个 ACP 请求默认超时（毫秒）'),
  handshakeTimeoutMs: Schema.natural().min(1000).default(120_000).description('initialize 握手等待上限（毫秒）'),
  promptTimeoutMs: Schema.natural().default(1_800_000).description('session/prompt 无活动超时上限（毫秒）；流式进展与工具往返自动续期，宿主执行工具期间暂停计时'),
  bridgeParkSettleMs: Schema.natural().default(50).description('并发 MCP tools/call 的聚合窗口（毫秒）'),
  proxyUrl: Schema.string().default('').volatile().description('出网代理地址（如 http://127.0.0.1:7890）；留空继承宿主或系统代理'),
  usageBaseUrl: Schema.string().default('https://api2.cursor.sh').volatile().description('Cursor 额度查询 API 基址'),
  resumeSessions: Schema.boolean().default(true).volatile().description('重启或空闲回收后使用 session/load 恢复原 ACP 会话'),
  maxLiveRuntimes: Schema.natural().min(1).max(8).default(4).volatile().description('同时保活的按模型隔离 ACP 进程数上限（1–8）'),
  cancelGraceMs: Schema.natural().max(60_000).default(15_000).volatile().description('取消后等待 agent 确认停止的上限（毫秒）；0 表示立即回收'),
  idleRecycleMs: Schema.natural().max(3_600_000).default(900_000).volatile().description('空闲 ACP 进程保留时长（毫秒）；默认 15 分钟后回收，0 表示不回收'),
})
