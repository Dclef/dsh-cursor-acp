# dsh-bundle-cursor-acp

在 [DeepSeek Harness](https://github.com/deepseek-ai/dsh) 里以**原生模型 Provider（`LlmAdapter`）**接入官方 **Cursor CLI ACP agent**（`agent acp`）：
用 DSH 的主模型选择器直接选用 Cursor 账号下的模型，工具审批、沙箱与执行全部通过私有 loopback StreamableHTTP MCP 桥回到 DSH；并自带多账号管理、**Host 自有 HTTP 设置面板**（单页 iframe，与 `dsh-cursor-dev` 同款接缝）与输入框旁周期额度药丸。

> 架构参考 [AlaIchhe/dsh-antigravity-acp](https://github.com/AlaIchhe/dsh-antigravity-acp)（MIT），但设置与数据通道**刻意不复刻**其 Typert `remote.*` RPC + 三标签 `dsh-provider-ui` 卡片：本插件改走自带的 `/plugins/dsh-cursor-acp/api/*` 路由与自包含 HTML 面板，界面与 `dsh-cursor-dev` 一脉相承，也不会出现「远程服务未就绪」这类 contribution 挂载时序问题。详见 [docs/claims.md](docs/claims.md)。

## 核心能力

- **按 `(accountId, modelId)` 隔离 `CURSOR_CONFIG_DIR` 的常驻进程池**：
  - 同一模型下的多个对话共享一条常驻 `agent acp` stdio 进程，按 `sessionId` 多路复用；
  - 不同模型（如主对话 + 标题生成 + 子智能体）各自持有独立 `CURSOR_CONFIG_DIR`，彻底绕开 Cursor ACP 全局 `acp-config.json` 争抢问题，实现真正的跨模型并发；
  - **完全不触碰用户的 `~/.cursor/acp-config.json`**，与子智能体插件 `dsh-cursor-dev` 零冲突共存。
- **按 family 聚合的模型目录与真实推理档位**：
  - 模型按 **family（去掉 `[…]` 的基名）** 进入 DSH 模型选择器，例如 `claude-opus-5`、`grok-4.7`、`kimi-k3`；
  - 初始化时声明 `parameterizedModelPicker`。Cursor 会把推理档作为 `thought_level` 配置项交出来（`grok-4.7` 为 low / medium / high / xhigh），DSH 档位滑杆按这个列表移动；
  - **不虚构档位**：滑杆只出现 CLI 列出的取值。把 bracket variant 改写成名册外的 id 会让 `session/set_config_option` 挂死，所以切档只走 `thought_level` 配置项；
  - 每个 family + 档位有独立的 `CURSOR_CONFIG_DIR` 与常驻进程，切档不影响其它对话。
- **模型目录可折叠 + 按上下文筛选**：
  - 厂商分组标题即折叠开关（可「折叠全部 / 展开全部」），折叠状态记在本地，重开设置页不丢；
  - 顶部「上下文」下拉按窗口规模筛选（`≥ 300k` / `≥ 272k` / …），方便直接挑大上下文模型；
  - **上下文按模型固定**：参数化名册里 `context` 是模型的配置项（`grok-4.7` 为 256k），同一 family 只发布一个取值，不能按请求调整；名册没给窗口的模型按 200k 保守兜底（详见 [docs/claims.md](docs/claims.md) 第 15、21 条）。
- **三层原生工具隔离 + 并发私有 MCP 桥（`McpToolBridge`）**：
  - `initialize` 不声明客户端 `fs`/`terminal`，只带 `_meta.parameterizedModelPicker`（不暴露客户端读写与终端）；
  - 默认切入 `ask` 会话模式 + 隔离空工作目录 `cwd`，在引擎层关闭 Cursor 内置写文件与终端工具，同时完整保留私有 MCP 桥工具调用；
  - `session/request_permission` 仅放行本会话作用域的 `dsh-tools_<hash>` MCP 调用，拒绝一切 Cursor 原生权限请求；每个 DSH 对话独立 Bearer token、挂起队列与工具目录。
- **跨进程会话恢复（`session/load`）与活跃续期超时**：
  - 会话映射持久化在 `sessions.json`，DSH 重启或空闲回收进程后通过官方 `session/load` 接回并自动抑制全量历史重放通知，失败自动降级为有界冷重放（150 KB 预算，保证当前请求必达）；
  - `promptTimeoutMs` 按无活动超时计时，流式进展自动续期、等待 DSH 执行工具期间暂停计时。
- **多账号管理与周期额度**：
  - 系统主账号沿用本机官方 `agent login` 登录态；隔离账号基于独立目录 + `AGENT_CLI_CREDENTIAL_STORE=file` 经官方 `agent login`（`NO_OPEN_BROWSER=1`）浏览器授权完成登录，一键切换与优雅排空；
  - 周期额度通过只读 `GetCurrentPeriodUsage` 接口展示在设置面板的账号卡片与聊天输入框旁的额度药丸中（二者都读插件自有 HTTP 接口）。

## 与 `dsh-cursor-dev` 的关系

两个插件**互补且零冲突共存**：
- **`dsh-bundle-cursor-acp`（本插件）**：DSH 原生 LLM Provider（`cursor-acp`），把 Cursor 模型接进 DSH 主模型选择器，由 **DSH 主循环和 DSH 工具**驱动；
- **`dsh-cursor-dev`**：外部编码子智能体（`cursor_code` / `cursor_subagent`），把编码任务委派给 Cursor 自己的 Agent 循环与工具执行（并支持 `agent -p` CLI 传输按档位选推理强度）。

## 安装

```sh
# 从 npm 安装（发布后可用）
dsh plugin --profile <profile> add dsh-bundle-cursor-acp
```

从源码安装（`dist/` 不入库，需先构建）：

```sh
git clone https://github.com/Dclef/dsh-cursor-acp.git
cd dsh-cursor-acp && npm ci && npm run build
dsh plugin --profile <profile> add "file:/absolute/path/to/dsh-cursor-acp"
```

安装后重载/重启 DSH，在「设置 → Cursor ACP」确认本机 Cursor CLI 就绪，在「模型目录」里勾选要显示的模型，即可在 DSH 模型选择器中看到 `Cursor (ACP)`。

## 本地构建与验证

```bash
npm run typecheck   # Host + Web Client 双 tsconfig 严格检查
npm run build       # 构建 dist/（Host TS）+ 直接复制手写 dist/client.js（零 node:* 依赖）
npm test            # 离线单元测试与回归套件（vitest）
npm run check       # 顺序执行 typecheck → build → test

# 真机端到端回归（启动真实 Cursor CLI agent acp + loopback MCP 工具闭环）
CURSOR_REAL_ACP=1 npx vitest run tests/integration-real-cursor.test.ts
```

## 许可

MIT
