# 上游行为断言台账（Cursor CLI ACP）

本文件记录本插件对官方 Cursor CLI（`agent acp` / `agent login` / `agent status`）行为的每条关键断言及证据等级。

## 证据等级

- ✅ **真机实测**：在本机真实 Cursor CLI 上实测留痕。
- 🟡 **仅单元测试**：离线 mock / fake 覆盖。
- ⚪ **推断**：来自协议规范或文档，尚未真机实测。

## 台账（基线：Cursor CLI `2026.12.02-5c6ebdc`，Windows）

| # | 断言 | 代码位置 | 等级 | 实测记录（2026-12-03） |
|---|---|---|---|---|
| 1 | `initialize` 接受空 `clientCapabilities: {}`，返回 `mcpCapabilities: { http: true, sse: true }`、`promptCapabilities: { image: true }`、`loadSession: true` | `src/protocol/agent-link.ts` | ✅ | 真机探针实测通过 |
| 2 | `session/new` 传入本地 StreamableHTTP `mcpServers`（含 `Authorization: Bearer` 请求头）后，Cursor 立即建立 MCP 会话，并在 `session/prompt` 时调用 `tools/list` 与 `tools/call` | `src/bridge/mcp-bridge.ts` | ✅ | 真机探针 + `tests/integration-real-cursor.test.ts` 实测通过 |
| 3 | 在 `McpToolBridge` 挂起（park）`tools/call` 并在 DSH 侧执行完毕后回填结果时，Cursor 在**同一个 `session/prompt` 内**接收结果并继续生成直至 `stopReason: end_turn` | `src/session/turn-runner.ts`、`src/session/adapter.ts` | ✅ | 真机探针（1200ms 挂起）与端到端适配器测试实测通过 |
| 4 | Cursor ACP 对 MCP 工具发出的 `session/request_permission` 中，`toolCall.title` 格式为 `${serverName}-${toolName}: ${toolName}`；`tool_call_update.rawInput` 含 `{ providerIdentifier, toolName, args }` | `src/session/permission.ts` | ✅ | 真机探针捕获原始 JSON 载荷并写入单测 |
| 5 | 切换至 `modeId: 'ask'` 后，Cursor 关闭内置写文件/终端工具，但**仍然完整放行私有 loopback MCP 桥工具调用** | `src/session/adapter.ts`、`src/settings.ts` | ✅ | 真机探针 B1（`ask` 模式下成功调用 `dsh_probe_echo` 并拿到回填结果） |
| 6 | 在 `agent` 模式下即便 `clientCapabilities: {}`，Cursor 内置只读工具（Read）会不触发 `request_permission` 直接执行；因此必须配合默认 `ask` 模式 + 隔离空工作目录 `cwd` + `<dsh-tool-policy>` 防护 | `src/runtime/acp-runtime.ts`、`src/session/transcript.ts` | ✅ | 真机探针 B2（`Permissions fired: 0`） |
| 7 | `session/resume` 与 `session/close` 均返回 `-32601 Method not found`；跨进程恢复必须使用 `session/load`，且加载期间会重放整段历史通知（需在 `AgentLink` 抑制） | `src/protocol/agent-link.ts`、`src/session/adapter.ts` | ✅ | 真机探针实测 `-32601` |
| 8 | `configOptions` 仅声明 `mode` 与 `model`，**无 `thought_level` 配置项**；每个模型仅暴露一个固定参数变体 | `src/session/catalog-store.ts` | ✅ | 真机探针实测 `configOptions` 结构 |
| 9 | 单独设置 `CURSOR_CONFIG_DIR` 即可把 `acp-config.json` 与 `acp-sessions/` 完整重定向到私有隔离目录，同时保留系统主账号原有凭据且**不触碰 `~/.cursor/acp-config.json`** | `src/runtime/binary.ts`、`src/runtime/acp-runtime.ts` | ✅ | 真机探针 + `tests/integration-real-cursor.test.ts` SHA-256 校验通过 |
| 10 | 隔离 `HOME`/`USERPROFILE`/`APPDATA`/`XDG_CONFIG_HOME` + `AGENT_CLI_CREDENTIAL_STORE=file` 后，`agent status` 报 `Not logged in`；`NO_OPEN_BROWSER=1` 下 `agent login` 立即在 stdout 输出 `https://cursor.com/loginDeepControl?...` | `src/accounts/login-driver.ts`、`src/runtime/process-env.ts` | ✅ | 真机探针实测输出登录链接 |
| 11 | `PromptResponse` 当前仅返回 `{ stopReason }`，未携带 `usage` 字段；若未来版本新增 `usage`，`PromptTurn` 自动透传 | `src/session/turn-runner.ts` | ✅ | 真机探针实测 `PromptResponse: {"stopReason":"end_turn"}` |
| 12 | 设置面板与额度数据**不走** Typert `remote.*` 贡献与 `$mount` 双向挂载：Host 侧用 `webServer.register` 挂自有 `/plugins/dsh-cursor-acp/api/*` 路由 + 自包含 HTML 面板，Client 侧用 `settings.section` iframe + `conversation.input.right` 药丸读同一 HTTP 接口 | `src/host/routes.ts`、`src/host/panel.ts`、`src/client/index.ts` | ✅ | 2026-12-04：删除 `src/remote/service.ts` 与 `dsh-provider-ui` 依赖后，`npm run check` 全绿、真机集成 39s 通过；桌面 profile 不再出现「宿主远程服务未就绪」 |
| 13 | `session/set_config_option` **只接受名册里原样存在的 variant id**；把 `effort=high` 改写成 `effort=xhigh` 这类"同结构不同值"的构造 id 提交后，请求会**永久挂起**（15s 无响应），不返回 JSON-RPC 错误 | `src/session/catalog-store.ts`（`resolveVariant` 只做名册内查找） | ✅ | 2026-12-04 真机探针 `probe-effort2.mjs`：2 个模型 × 1 档位均 `timeout:setConfigOption` |
| 14 | Cursor ACP 名册里每个 family 只有**一个**固定 effort 变体（当前账号 56 个 family / 56 个 variant，无一多档） | `src/session/catalog-store.ts` | ✅ | 2026-12-04 对 `catalog.json` 全量分析：`with multiple efforts: 0` |
| 15 | Cursor ACP 的 `session/new` 只返回 **`mode` 与 `model`** 两个 `configOptions`，不存在 `context` / `thought_level` 之类的可调项；上下文窗口是 variant id 里（如 `[context=300k]`）的固定值，且每个 family 只有一个上下文取值，因此**无法按请求调整上下文**，只能选不同模型 | `src/host/panel.ts`（`renderCtxOptions` 只做筛选） | ✅ | 2026-12-04 真机探针：`configOptions` 仅 `mode`（3 项）与 `model`（56 项）；全量名册 `multi-context families: 0` |
| 16 | DSH 桌面端是 Electron，渲染进程**默认拒绝新窗口**：`<a target="_blank">` 既不弹窗也不报错，表现为"点了没反应"。插件里的「面板」入口必须走应用内 `createPortal` 浮层（`require('react-dom')` 在客户端包中可用，12 个官方客户端包已在用） | `src/client/index.ts` | ✅ | 2026-12-04 用户实测点击无反应；`tests/runtime-accounts-and-client.test.ts` 断言客户端产物不含 `target: '_blank'` 且含 `createPortal` |
| 17 | 面板的 `el()` 辅助函数必须识别节点参数：把 SVG 当第三个参数传入时若走 `textContent = String(...)`，会渲染成明文 `[object SVGSVGElement]`，在窄容器里折行成一条竖排脏字（分组折叠头就踩过这个坑） | `src/host/panel.ts`（`el` 的 `typeof text.nodeType` 分支） | ✅ | 2026-12-04 用户截图报告折叠异常；headless 实测修前 `trayText` 含 10 处 `[OBJECT SVGSVGELEMENT]`、chevron 占位 154px，修后 11×11 且文本干净 |
| 18 | `GetCurrentPeriodUsage` 的 `planUsage` 同时给出 `totalSpend` / `includedSpend`（套餐内）/ `bonusSpend`（赠送）/ `limit`，且 `totalSpend = includedSpend + bonusSpend`（实测 13060 = 2000 + 11060），可据此渲染「本期消费」拆解卡 | `src/runtime/cursor-cli.ts`（`spend` 字段）、`src/shared/rpc-contract.ts` | ✅ | 2026-12-04 对 live 接口 dump 原始字段；`tests/runtime-accounts-and-client.test.ts` 断言拆分自洽 |
| 19 | 客户端 `initialize` 带 `_meta.parameterizedModelPicker: true` 后，`cursor/list_available_models` 为每个 family 返回 `thought_level` 配置项（`grok-4.7` 的 `reasoning_effort` 为 low/medium/high/xhigh）。切档必须 `session/set_config_option` 写这个配置项的 id，不能改写 bracket variant。布尔 `thinking` 开关（Off/On）不算档位 | `src/protocol/agent-link.ts`、`src/session/catalog-store.ts`、`src/session/adapter.ts` | ✅ | 2026-12-04 探针：56 个 family 中 35 个有多档；切档 987ms 返回 `currentValue=low`，随后 `session/prompt` 在 3.7s 内 `end_turn`（未挂死） |
| 20 | 启动预热只在**缓存为空**时拉目录，会让老缓存永远补不上档位。缓存需带版本号（当前 format 4），并在「有模型但无档位」时补拉一次 `cursor/list_available_models` | `src/index.ts`、`src/session/catalog-store.ts` | ✅ | 2026-12-04 实测：只加 capability 而不改预热条件时，`/api/models` 仍 0 个多档 family；补条件后变为 35 个 |
| 21 | 参数化模式的 `session/new` 只返回裸 family 名（没有 `[context=256k]`），**会把上下文窗口一并丢掉**，导致 DSH compaction 报 `no context capacity` 并拒绝切模型。上下文必须从 `cursor/list_available_models` 的 `context` 配置项（`currentValue=256k`）补回；仍无信息的模型按 200k 保守下限兜底，否则切模型直接失败 | `src/session/catalog-store.ts`（`contextWindowOf`、`FALLBACK_CONTEXT_WINDOW`） | ✅ | 2026-12-04 用户实测报 `MODEL_SWITCH_COMPACTION_FAILED`；修复后 56 个 family 全部有 `contextWindow`，`grok-4.7`=256000 |
| 22 | 参数化会话每次 `session/new` 都会用裸名重报名册，必须把已恢复的 `contextWindow` 按 family 继承下来，否则每开一个新进程容量就丢一次（实测同一会话里 `256000 → 200000 → 无`，DSH 因此不再压缩） | `src/session/catalog-store.ts`（`#inheritContext`） | ✅ | 2026-12-04 从 `request/context` 事件读出三次跳变；修复后 `resolveModel` 稳定返回 256000 |
| 23 | Agent 模式会让 Cursor 自己提交 commit / PR，署名开关只存在于 `cli-config.json`；ACP 进程用隔离 `CURSOR_CONFIG_DIR`，读不到 `~/.cursor`，所以必须在拉起进程前写进隔离目录 | `src/runtime/attribution.ts`、`src/runtime/acp-runtime.ts`、`src/host/panel.ts` | ✅ | 2026-12-04 面板新增「Cursor 署名」，默认 off；`tests/runtime-accounts-and-client.test.ts` 断言只改 attribution 两个键、其余键原样保留 |
| 24 | 隐藏表可能同时存在两种写法（bracket variant `claude-opus-4-6[thinking=true,…]` 与裸 family 名），必须按 family 归一化比较，否则名册形态一变，之前隐藏的模型会全部重新出现 | `src/shared/model-groups.ts`（`hiddenFamilies`） | ✅ | 2026-12-04 实测：切参数化后 settings 里同时有 50 条 bracket + 49 条裸名；归一化后稳定为隐藏 50 / 可见 6 |
