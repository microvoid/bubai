# RFC: Bot ↔ CLI ↔ Server 通信协议与架构方案

- **状态**: Living Spec（基于当前 `main` 实现整理）
- **范围**: `apps/server`、`apps/cli`、`packages/bot-adapters`、`packages/chat-client`、`apps/web`
- **关联 RFC**:
  - [rfc-async-push-working-state.md](./rfc-async-push-working-state.md)（异步推送与临时运行态）
  - [rfc-bot-adapter-hydration.md](./rfc-bot-adapter-hydration.md)（Bot Adapter × Hydration 规则）
  - [bubai-cli-and-sdk-architecture.md](./bubai-cli-and-sdk-architecture.md)（CLI 与 SDK 分层）

---

## 1. 系统拓扑与分层职责

BubAI 采用 **Outbound Socket Mode（出站长连接）+ 幂等 HTTP 回调** 的混合通信模型，本地机器无需公网 IP 即可将本机 CLI / Botmux / 工具型 CLI 安全接入云端或自托管的 BubAI Server。

```mermaid
flowchart LR
  subgraph Client["前端客户端 (Web / Mobile / Desktop)"]
    UI["Composer / Timeline / Outbox"]
  end

  subgraph Server["BubAI Server (apps/server)"]
    HumanWS["/ws (人类实时通道)"]
    BotWS["/ws/bot (Bot Gateway Socket Mode)"]
    REST["REST API (/api/bot/*, /api/bootstrap, /api/uploads)"]
    Router["Mentions Router & Dispatcher"]
    Working["activeWorkingTurns (内存运行态)"]
    DB[(PostgreSQL / PGlite)]
  end

  subgraph Bridge["本机 bub CLI (apps/cli + @bubx/bot-adapters)"]
    GW["bridge/gateway.ts (连接管理 / TurnJournal / 附件)"]
    Direct["direct/ (Codex / Claude / AGY / Grok / OpenCode / Hydrated Tool)"]
    Botmux["botmux/ (本地 Botmux 127.0.0.1:7891)"]
    Pi["bridge-pi.ts (内置 Pi Runtime)"]
  end

  UI <-->|"WS: message.send / message.created / agent.working / agent.idle"| HumanWS
  UI <-->|"HTTP: /api/bootstrap, /api/channels/*, /api/uploads"| REST
  HumanWS --> Router
  Router --> Working
  Router --> DB
  Router -->|"WS: turn.requested"| BotWS
  BotWS <-->|"Outbound WS: bot.hello / bot.ping / turn.requested"| GW
  GW -->|"HTTP: /api/bot/messages/:id/progress & complete, /api/uploads"| REST
  GW --> Direct
  GW --> Botmux
  GW --> Pi
```

### 各层边界
| 层级 | 核心职责 |
| --- | --- |
| **Web / Mobile (`apps/web`, `apps/mobile`)** | ProseMirror 富文本与原子 `@mention` 节点、本地 `MessageOutbox` 幂等发送、渲染正式消息与底部临时运行态。 |
| **BubAI Server (`apps/server`)** | 鉴权与多租户隔离、频道/话题与消息持久化、结构化 `@mention` 路由、`activeWorkingTurns` 运行态广播、Bot Gateway 连接管理与附件鉴权中转。 |
| **Chat Client SDK (`packages/chat-client`)** | 统一封装人类 `/ws`、Bot Gateway `/ws/bot` 以及全部 HTTP API，供 Web、CLI 与测试复用。 |
| **Bot Adapters & CLI (`packages/bot-adapters`, `apps/cli`)** | 负责本机 Bot 注册发现、Socket Mode 保活、`TurnJournal` 崩溃恢复、输入/输出附件搬运，以及驱动 Direct CLI / Botmux / Pi / Hydrated Tool。 |

---

## 2. 身份认证与凭证隔离

系统区分三类凭证，遵循最小权限原则：

1. **人类会话凭证（Bearer Token / Cookie）**：通过 `bub login`（OAuth Device Flow）或 Web 登录获取，用于访问工作区、创建/预置 Bot（`POST /api/agents/provision`）以及发送人类消息。
2. **单 Bot 隔离凭证（`bot_*`，`keyScope: 'bot'`）**：
   - `startRuntimeBridge` 启动时，若持有的是人类 Token，会自动调用 `POST /api/agents/provision`（`issueKey: true, keyScope: 'bot'`）为每个 Bot 换发独立的 `bot_` Key。
   - **安全边界**：`bot_` Key 仅能操作归属自身 `botUserId` 的消息、进度、附件与已加入频道；Server 在 `/api/bot/messages/:id/progress`、`/complete`、附件下载/上传等接口严格校验 `botId === botAuth.botUserId` 及频道成员关系。
   - 每个 `bot_` Key 使用独立的 `/ws/bot` 连接；共享的 `bot-server_` Key 可复用单条 `/ws/bot` 连接承载多个 Bot。
3. **子进程环境变量剥离**：`packages/bot-adapters/src/direct/execute.ts` 在启动本机 CLI 子进程前，强制清除 `BUBAI_TOKEN`、`BUBAI_BOT_TOKEN`、`BUZZ_BOT_TOKEN`、`BOTMUX_TOKEN`、`BUBAI_LLM_API_KEY`，防止凭据泄漏给下游工具或模型。

---

## 3. Bot Gateway 协议（`/ws/bot`）

`packages/bot-adapters/src/bridge/gateway.ts` 通过 `BubaiClient.connectBotGateway` 主动连接 `wss://<server>/ws/bot`，由 `apps/server/src/adapters/gateway-adapter.ts` 处理。

### 3.1 建连握手与能力协商
1. **CLI → Server：`bot.hello`**
   ```json
   {
     "type": "bot.hello",
     "agents": [
       {
         "id": "direct-codex-...",
         "externalId": "direct-codex-...",
         "name": "Local Codex Direct",
         "cliId": "codex",
         "workingDir": "/path/to/repo",
         "capabilities": ["progress_steps", "async_push"]
       }
     ]
   }
   ```
   - `capabilities` 决定服务端交互协议：
     - `progress_steps`：支持上报结构化工具执行步骤（`AgentProgressSnapshot`）。
     - `async_push`：启用**异步推送 + 临时运行态**模式（Direct 与 Botmux Bridge 均默认开启）。
     - `interactive_ask` / `terminal_attach` / `session_control`：支持交互问答卡、终端直连与会话控制。
2. **Server → CLI：`bot.welcome`**
   - 确认绑定成功的 `agentIds` 与 `connectionId`，将对应 Bot 置为 `online` 并广播 `presence.updated`。
3. **心跳与保活**：CLI 定期发送 `bot.ping`，Server 回应 `bot.pong`；断线自动指数退避重连，若遇到 `401/403` 且本地有管理员 Token 则触发限流重预置（30s 冷却）。
4. **断连自动清理（`handleClose`）**：
   - Server 收到 WS 关闭事件时，立即将绑定在该连接上的 Bot 标记离线，清理其名下所有挂起的 `nativeAsks`（工具权限确认），并触发 `onAgentsDisconnected(agentIds)` 清除该 Bot 的全部 `activeWorkingTurns`（广播 `agent.idle`），彻底避免断连后残留永久 loading。

---

## 4. 消息发送与结构化 `@mentions` 路由

### 4.1 人类发消息（Client → Server `/ws`）
前端 ProseMirror 编辑器将 `@` 提及保存为原子内联节点（`atom: true`，携带 `id`、`label`、`role`，HTML 剪贴板保留 `data-mention-id` / `data-mention-role`，纯文本剪贴板通过 `leafText` 序列化为 `@Label`）。发送时由 `MessageOutbox` 携带全局唯一 `messageId` 幂等提交：

```json
{
  "type": "message.send",
  "payload": {
    "messageId": "uuid-v4",
    "channelId": "channel-uuid",
    "senderId": "user-id",
    "content": "@Local AGY Direct 请检查这个 PR",
    "threadId": "optional-thread-root-id",
    "replyToId": "optional-reply-id",
    "attachments": [],
    "mentions": [
      { "id": "direct-antigravity-7cf44eb4-...", "role": "agent", "name": "Local AGY Direct" }
    ]
  }
}
```

### 4.2 服务端路由优先级（`selectAgentReplyTargets`）
1. **结构化 ID 优先**：若消息携带 `mentions`，按精确 `agent.id` 匹配目标 Bot（排除已归档与无频道权限的 Bot），并将已匹配 Bot 的名称记入 `coveredNames`，防止同名其他实例被重复触发。
2. **纯文本 `@name` 兜底**：对未被 `coveredNames` 覆盖的文本（如手打额外 `@OtherBot` 或 CLI/API 无 `mentions` 发送），调用 `dispatcher.findMentionedAgents` 做最长全名 + 词边界匹配（排除邮箱与后缀误判）。当同一 `@` 位置命中多个同名实例时，**优先选择 `status === 'online'` 的实例**，自动跳过同名离线旧实例。
3. **Auto-Reply 与多 Bot 接力**：
   - 人类消息：目标 = 显式提及的 Bot ∪ 频道 `autoReply` Bot。
   - Bot 消息（Agent-to-Agent `@mention`）：仅触发显式提及的其他 Bot（不触发自己与 `autoReply`），并通过 `adapterMeta.agentMentionHop` 限制最大接力跳数（默认 5 跳），防止死循环。

---

## 5. Turn 派发与执行生命周期

### 5.1 异步推送模式（`async_push`，当前默认）

```mermaid
sequenceDiagram
  participant User as Web / Mobile
  participant Server as BubAI Server
  participant Bridge as bub CLI Bridge
  participant Runtime as Direct CLI / Botmux

  User->>Server: WS message.send (messageId, content, mentions)
  Server->>Server: 落库人类消息 + 生成 turnId + 写入 activeWorkingTurns
  Server-->>User: WS message.created (人类消息)
  Server-->>User: WS agent.working (turnId, phase="connecting")
  Server->>Bridge: WS turn.requested (turnId, asyncPush=true, history, attachments)
  Server-->>User: WS agent.working (turnId, phase="thinking")

  Bridge->>Runtime: 启动/续聊 CLI 或提交 Botmux trigger
  loop 执行过程中有新步骤
    Runtime-->>Bridge: Tool / Shell / Edit 进度事件
    Bridge->>Server: POST /api/bot/messages/:turnId/progress
    Server-->>User: WS agent.working (turnId, phase="working", progress)
  end

  opt 有产出文件 ($BUBAI_OUTPUT_DIR)
    Bridge->>Server: POST /api/uploads (turnId)
    Server-->>Bridge: attachments[]
  end

  Runtime-->>Bridge: 最终回复 (content, status)
  Bridge->>Server: POST /api/bot/messages/:turnId/complete (content, status, attachments)
  Server->>Server: 删除 activeWorkingTurns (含同 channel+bot 更早合并回合)
  Server-->>User: WS agent.idle (turnId 及被合并的旧 turnId)
  alt content 非空 或 attachments 非空
    Server->>Server: INSERT messages (id=turnId, onConflictDoNothing)
    Server-->>User: WS message.created (正式 Bot 消息)
  else 空回复 (如静默/无输出)
    Note over Server,User: 不写入空白消息气泡
  end
```

### 5.2 关键设计不变量
- **零空占位气泡**：`async_push` 模式下，Server 不在数据库预插空行；页面刷新通过 `GET /api/bootstrap` 返回的 `activeWorkingTurns` 快照恢复底部进度卡片。
- **合并回合自动清场**：`completeActiveWorkingTurn` 结算某个 `(channelId, botId)` 时，自动清除同一 `(channelId, botId)` 下 `startedAt <= 当前 turn.startedAt` 的所有旧 `activeWorkingTurns` 并广播 `agent.idle`，防止底层 CLI 合并多条消息后旧回合残留 loading。
- **幂等落库**：最终消息复用 `id = turnId`（`ON CONFLICT DO NOTHING`），Bridge 断网重试 `completeBotTurn` 时返回 `{ ok: true, settled: false, message }`，绝不重复发消息。
- **旧版兼容**：未声明 `async_push` 的旧版客户端/Webhook 自动走传统 Placeholder 模式（`messages` 表插入 `card.status = 'running'` 行，结束时 `settleBotTurn` 原地更新）。

---

## 6. 本机运行时执行协议（Direct / Botmux / Hydration）

| 维度 | Direct CLI (`direct/`) | Botmux (`botmux/`) | Pi / Hydrated Tool |
| --- | --- | --- | --- |
| **执行方式** | `worker-entry` 隔离进程组运行本地 CLI（Codex / Claude / AGY / Grok / OpenCode 等 17 种 adapter），支持 stdin/arg/JSON-RPC stdio。 | 通过本地 Botmux API（`127.0.0.1:7891`）提交 headless trigger 并轮询结果。 | **通用 Hydration**：任意 Direct adapter + `ToolHydrationSpec`（`bin`、`skills`、`instructions`、`timeoutMs`）；或 `--adapter pi` 走内置工具白名单执行器。 |
| **会话续聊** | `direct/sessions.ts` 按 `(scope, botId, channelId, threadId)` 绑定底层 CLI session ID，并校验配置/Prompt `revision` 哈希（变更即自动开新会话）。 | `botmux/turn.ts` 持久化 `botmux:<scope>:<channelId>:<botId>` → `sessionId`。 | 复用所选 Driver 的会话续聊与 `revision` 机制。 |
| **进度采集** | 实时解析子进程 stdout NDJSON / JSON-RPC 事件，归一化为 `AgentProgressSnapshot`。 | 轮询期间读取本地 Codex/Claude/AGY 日志（`botmux/progress/`）提取实时工具步骤。 | 同 Driver。 |
| **确切结束判定** | 子进程退出码（`await exit`）或 JSON-RPC `turn/completed` / 子进程 EOF。 | 主路径：`pollTriggerResult` 返回 `completed/failed/interrupted`；兜底：`antigravity-result.ts` 读取 `transcript_full.jsonl`，支持 `requireSealedTurn`（后续 `USER_INPUT` 封口即刻结单）及合并多 `<botmux_headless_request>` 块全量匹配。 | 同 Driver，并支持 Agent 级 `timeoutMs`（如媒体生成默认 25 分钟）。 |

---

## 7. 附件双向 I/O 与交互式确认

### 7.1 附件流转（`bridge/attachments.ts`）
1. **输入附件**：Bridge 为每轮创建独立临时目录（`input/`、`output/`），调用 `GET /api/bot/messages/:turnId/attachments/...`（`downloadTurnAttachment`，受 `bot_` Key + 频道/Turn 归属鉴权保护）流式下载到本地，通过 Prompt 与 `$BUBAI_INPUT_FILES` 传给 CLI。
2. **输出产物**：子进程收到环境变量 `BUBAI_OUTPUT_DIR=<turn-output-dir>`；回合结束时 Bridge 扫描 `output/` 下最多 16 个文件，通过 `POST /api/uploads`（带 `turnId` 鉴权）上传至对象存储/本地存储，并将返回的 `attachments[]` 随 `completeBotTurn` 一并发布。

### 7.2 权限确认与交互式问答（Interactive Asks）
- **工具权限确认（Direct / Pi）**：CLI 需要用户批准危险操作时，Bridge 调用 `POST /api/bot/messages/:messageId/permission-asks` 创建待确认卡片，Server 广播 `asks.updated`；用户在 Web 点击批准/拒绝后，Bridge 轮询或接收回调并将决定写回子进程。
- **通用交互问答（Botmux / Gateway）**：支持 `bot.ask.create` WS 事件或 `POST /api/bot/asks`，归属特定连接，连接断开自动回收。

---

## 8. 可靠性、幂等与故障恢复

1. **客户端 Outbox（`apps/web`）**：每条人类消息在本地 `localStorage` 持久化 `messageId`（`queued` → `sending` → `unconfirmed` → `failed`），断网重连或超时后先查服务端历史确认是否已落库，避免重复发送。
2. **Bridge Turn Journal（`~/.bubai/bridge-turns/`）**：
   - 每个 Turn 按阶段落盘：`dispatch` → `poll` → `deliver`（Botmux），或 `direct` / `pi` → `deliver`。
   - 进程崩溃重启后，Bridge 自动重放未完成的 `deliver`（幂等提交结果）与 `poll`（继续追踪 Botmux 任务），对中断的本地子进程明确回报失败状态。
   - Botmux 派发携带 `turnIdempotencyKey: "bubai:<messageId>"`，防止网络重试造成重复触发。
3. **进程组清理**：Direct CLI 通过独立 `worker` 持 IPC 管道，即使守护进程被 `SIGKILL`，管道断开时 worker 仍会回收整个子进程组，防止孤儿进程。

---

## 9. 核心协议接口速查

### WebSocket 通道
| 端点 | 方向 | 事件类型 | 说明 |
| --- | --- | --- | --- |
| `/ws` | Client → Server | `presence.identify`, `message.send`, `typing`, `ping` | 人类身份声明、发消息（含 `mentions`）、输入态 |
| `/ws` | Server → Client | `message.created`, `message.updated`, `message.deleted`, `agent.working`, `agent.idle`, `presence.updated`, `asks.updated`, `sessions.updated`, `channel.*`, `reaction.updated` | 实时消息、临时工作态、在线态、问答卡、频道变更 |
| `/ws/bot` | Bridge → Server | `bot.hello`, `bot.ping`, `bot.presence`, `bot.turn.progress`, `bot.turn.complete`, `bot.ask.create` | Bot 注册、心跳、进度/结果上报、创建问答卡 |
| `/ws/bot` | Server → Bridge | `bot.welcome`, `bot.pong`, `turn.requested` | 注册确认、心跳回执、派发 Turn |

### Bot HTTP API
| 方法与路径 | 用途 |
| --- | --- |
| `POST /api/agents/provision` | 注册/更新 Bot 并可选签发 `bot_` Key |
| `POST /api/bot/messages/:messageId/progress` | 上报 `AgentProgressSnapshot`（更新内存 `activeWorkingTurns` 或旧占位卡） |
| `POST /api/bot/messages/:messageId/complete` | 幂等结单（清场 `activeWorkingTurns` + 落库正式消息或更新旧占位卡） |
| `POST /api/bot/messages` | Bot 主动发送独立消息 |
| `POST /api/bot/messages/:messageId/permission-asks` | 创建/查询工具权限确认卡 |
| `POST /api/uploads` | 上传 Turn 产出附件（支持 `turnId` 鉴权） |
| `GET /api/bootstrap` | 客户端初始化（含 `channels`, `participants`, `sessions`, `asks`, `activeWorkingTurns`） |
