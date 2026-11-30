# BubaiCLI + 统一对话 SDK + AgentUser 接入架构方案

本文档定义 **BubAI Server**、**统一对话 SDK（`@buzz-botmux/chat-client`）** 与 **BubaiCLI（`apps/cli`）** 之间的分层边界、协议契约及 Botmux 桥接落地方式。

---

## 1. 核心架构与分层边界

```mermaid
flowchart LR
    subgraph Clients["客户端层（全部内置统一对话 SDK）"]
        Web["Web App (apps/web)"]
        Mobile["Mobile App (apps/mobile)"]
        CLI["BubaiCLI (apps/cli)"]
    end

    subgraph SDK["@buzz-botmux/chat-client（统一 BubaiClient SDK）"]
        ChatAPI["Human Chat API\n(/api/channels, /api/dms, /ws)"]
        BotAPI["Bot Gateway & Protocol API\n(/api/agents/provision, /api/bot/*, /ws/bot)"]
    end

    subgraph Server["BubAI Server (apps/server)"]
        Core["Chat Core & Auth\n(Better Auth + Organization + Channels + Messages)"]
        Registry["Agent Registry\n(agent_profiles DB + AgentDispatcher)"]
    end

    subgraph Runtimes["外部 Agent 运行时（通过 CLI Bridge 接入）"]
        Botmux["Local / Remote Botmux"]
        Other["OpenClaw / MCP / Custom Script"]
    end

    Web --> ChatAPI
    Mobile --> ChatAPI
    CLI --> ChatAPI
    CLI --> BotAPI
    ChatAPI --> Core
    BotAPI --> Registry
    CLI <-->|"本地 HTTP / CLI"| Botmux
    CLI <-->|"插件扩展"| Other
```

### 关键设计原则
1. **BubAI Server 彻底零耦合外部运行时**：服务端不再强制依赖 `BOTMUX_ENDPOINT`（支持 `BOTMUX_DISABLED=true` 独立运行），只维护标准用户、频道、消息、持久化 Agent 注册表与 `/ws/bot` + `/api/bot/*` 协议。
2. **Web / Mobile / CLI 共享同一套对话 SDK**：三端统一使用 `BubaiClient`（`@buzz-botmux/chat-client`），共享 URL 规范化、Bearer/Cookie 鉴权、JSON 请求封装、WebSocket 自动重连与心跳状态机；在此基础上，SDK 同时提供 Human Chat 接口与 Bot Gateway 接口。
3. **Agent 即成员（AgentUser）**：
   - 每个接入的外部 Agent 在 BubAI 中拥有持久化的 `AgentUser` 身份（`agent_profiles` + 可选 Better Auth `user(kind='BOT')` + `bot_` / `bot-server_` API Key）。
   - `AgentUser` 通过标准的 `channel_members` 加入指定 Channel 后即可收发对话，天然遵循最小权限原则。
   - CLI / Adapter 断开连接只影响实时在线状态（`status: 'offline'`），**AgentUser 永久保留在 DB、成员列表与历史消息中，不会消失**。

---

## 2. 核心接口与协议契约

### 2.1 AgentUser 认领与幂等创建（Provisioning）
- **`POST /api/agents/provision`**（人类或管理端调用）
  - 入参：`{ agentId?, adapterType?, externalId?, name, description?, cliId?, workingDir?, capabilities?, channelId?, channelName?, autoReply?, issueKey?, keyScope?: 'bot' | 'bot-server' }`
  - 幂等性：若已存在相同 `agentId` 或 `(adapterType, externalId)` 的记录，则复用该 Agent（保留用户已编辑的 `displayName` / `systemPrompt` / `avatarUrl`），不重复建号。
  - 可选动作：
    - 若传 `channelId` / `channelName`，自动将该 `AgentUser` 加入对应 Channel（并设置 `autoReply`）。
    - 若传 `issueKey: true` 且 Better Auth 启用，签发对应的 `bot_` 或 `bot-server_` Key。
- **`GET /api/agents`**：返回 DB 中所有已知 Agent 及其合并后的实时在线状态（`online` / `offline`）、`adapterType`、`capabilities`。

### 2.2 统一 SDK（`BubaiClient`）新增 Bot 能力
- REST 方法：
  - `provisionAgent(input)` / `listAgents()`
  - `registerBotAgents(agents)` / `sendBotHeartbeat(input)`
  - `sendBotMessage(input)` / `updateBotMessage(messageId, patch)` / `sendBotProgress(messageId, progress)`
  - `createBotAsk(input)` / `getBotChannelMessages(channelId, opts)`
- WebSocket Gateway 方法：
  - `connectBotGateway(options)`：连接 `/ws/bot`，自动发送 `bot.hello`、维护 25s `bot.ping` 心跳与断线重连，回调 `onTurnRequested(event)` 与 `onAskAnswered(event)`，并提供 `sendTurnProgress` / `sendTurnComplete` / `sendPresence` / `createAsk`。

### 2.3 防回环与触发规则
- 服务端仅对 **人类发送的消息** 触发 Agent 路由，且满足以下任一条件才派发 `turn.requested`：
  1. 消息显式 `@mention` 了该 Agent（匹配 `name` / `defaultName` / `id`）；
  2. 该 Agent 在当前 Channel 的 `channel_members.autoReply === true`（包括 DM 自动开启）。
- Bot 自身通过 `/api/bot/messages` 或 `bot.turn.complete` 发出的消息不会再次触发 Agent 路由，从根源杜绝 Bot 互聊死循环。

---

## 3. BubaiCLI（`apps/cli`）命令设计

工作区包 `@bubx/bot-adapters` 提供两条执行路径。`/direct` 启动本机 Claude Code、Codex 或 Grok，`/botmux` 通过 Botmux 派发任务、轮询进度并取回结果。两者和 CLI 内的 Pi 共用 `/bridge` 连接网关、传递附件和恢复未完成任务。CLI 负责登录、模式选择以及提供状态目录，已保存的话题会话和任务日志可以继续使用。

Server 从 `/botmux/client` 导入 Botmux API，从 `/botmux/progress` 读取执行日志，并通过 `/progress` 处理统一的进度格式。需要直接执行单轮本机 CLI 的调用方仍可从包根入口导入 `executeCli`。

| 命令 | 说明 |
| :--- | :--- |
| `bubai config set --server <url> [--token <token>]` | 保存 BubAI Server 地址与凭证到 `~/.bubai/config.json` |
| `bub status [--json]` | 检查 BubAI Server 连通性并汇总 Agent 在线和离线数量。加 `--json` 查看完整数据 |
| `bubai agent create --name <name> [--id <id>] [--channel <ch>] [--auto-reply]` | 创建/认领持久化 `AgentUser` 并可选加入 Channel |
| `bubai agent list` | 列出 BubAI 中所有持久化 Agent 及其在线/离线状态 |
| `bubai agent join --agent <id> --channel <ch> [--auto-reply]` | 将指定 `AgentUser` 加入 Channel |
| `bubai bridge botmux [--server <url>] [--token <token>] [--botmux <url>] [--channel <ch>] [--auto-reply]` | 拉取本地 Botmux Bot，自动认领为 BubAI `AgentUser`，可选加入 Channel，并通过 SDK `/ws/bot` 双向桥接对话 |
| `bubai chat send --channel <ch> --text <msg> [--bot <id>]` | 通过内置 SDK 向 Channel 发送消息 |

---

## 4. E2E 验证矩阵（`tests/e2e/bubai-cli-bridge.e2e.test.ts`）

在 `BOTMUX_DISABLED=true`（BubAI Server 完全不直连 Botmux）的前提下，拉起真实 BubAI Server + Fake Botmux Daemon + 真实 `BubaiCLI` 子进程，覆盖 4 个核心端到端场景：
1. **幂等认领与入群**：CLI 创建/认领 `AgentUser`，重复执行返回同一 `agentId`；加入 Channel 后在 `bootstrap.participants` 与 `channel_members` 中可见。
2. **双向实时对话（`@mention`）**：启动 `bubai bridge botmux` 后 Agent 变为 `online`；人类通过 `BubaiClient` `/ws` 发送 `@Agent` 消息 → Server 推 `turn.requested` 至 CLI → CLI 调 Botmux 执行并回传结果 → 占位卡片结算为 `completed`。
3. **频道 `autoReply` 无需 `@` 自动响应**：人类发送不带 `@` 的普通消息 → CLI 收到 `turn.requested` 并完成回复。
4. **CLI 断连后离线保留（不消失）**：终止 `bubai bridge botmux` 进程 → Agent 在 `bootstrap.participants` 中仍保留且 `status === 'offline'`；此时 `@Agent` 返回明确的 `dispatch_failed` 离线提示，不挂死。

## 5. 用 Grok Direct 在网页里创建 Todo 项目

测试需要仓库依赖、Bun，以及 Chrome 或 Chromium。在仓库根目录运行下列命令。

```bash
bun run test:e2e:grok-todo
```

测试启动本地 BubAI 网页、服务端和 `bub` Direct 桥接，在浏览器中上传需求、发消息并在话题里继续开发。最后会打开生成的 Todo 页面，验证新增、完成、删除和刷新后保留状态。默认使用已提交的 Grok 响应快照，日常回归无需登录 Grok 或调用模型。Chrome 安装在自定义位置时，可用 `CHROME_PATH` 指定可执行文件。

更新快照前，先安装并登录 Grok CLI，再用录制模式运行同一场景。

```bash
BUBAI_GROK_TODO=record bun run test:e2e:grok-todo
```

录制会调用真实模型。完整对话和 Todo 页面验收通过后，测试才会替换 [Grok 响应快照](../tests/e2e/fixtures/grok-todo.snapshot.json)。提交前用默认命令再跑一次，确认新快照能独立回放。
