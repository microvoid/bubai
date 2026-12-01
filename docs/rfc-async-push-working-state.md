# RFC: 异步推送与临时运行态（Async Push & Ephemeral Working State）

- **状态**: Proposed
- **范围**: `apps/server`、`packages/bot-adapters`、`packages/chat-client`、`apps/web`、`apps/mobile`

---

## 1. 背景与痛点

当前 BubAI 采用**「预建占位消息（Placeholder）」**模型：
1. 用户每发一条 `@Bot` 消息，Server 先在数据库插入一条空的 `agent` 消息（`placeholderMessageId`），前端把它渲染成转圈气泡。
2. Bridge 强依赖 `triggerId <-> placeholderMessageId` 的 1:1 映射，必须等到该 `triggerId` 返回明确终态才能回填这条消息。

这带来三个结构性问题：
- **合并回复产生僵尸气泡**：用户连续发 2-3 条消息被底层 CLI 合并成 1 轮回复时，只有最后一条对应的占位气泡被回填，前面几条可能永久停在 loading。
- **空回复/不回复污染记录**：Bot 决定不回复或中途取消时，数据库里仍残留空消息或错误占位。
- **运行态与持久化消息耦合**：Gateway 断连或进程异常退出时，历史消息流里留下永久转圈的脏数据。

---

## 2. 目标架构：运行态与正式消息彻底解耦

参考 Buzz 原生设计与飞书 Botmux 推送模型，将**「正在工作（Ephemeral Working State）」**与**「正式消息（Persistent ChatMessage）」**分离：

```text
[用户发消息 @Bot]
       │
       ▼
  Server 派发 Turn（不再插入空消息气泡）
       │
       ├─► 内存维护 activeTurns[(channelId, threadId, botId)]
       │   WS 广播: agent.working / agent.progress / agent.idle
       │   前端在对话流底部渲染 WorkingIndicator + AgentProgressCard
       │
       └─► Bridge 执行完毕（或中途产出阶段性文件/图片）
           POST /api/bot/messages (带 idempotencyKey，直接追加正式消息)
           Server 落库广播 message.created，并清除对应 working 态
```

### 2.1 核心不变量
1. **数据库中永不写入空占位消息**：聊天记录里只存在真正产出内容的正式消息。
2. **Working 态严格归属 Gateway 连接**：内存态按 `(gatewayConnectionId, channelId, threadId, botId)` 追踪；一旦 Gateway 断开或 Bridge 上报 `agent.idle`，Server 立即清除对应 working 态，杜绝永久 loading。
3. **幂等异步推送**：Bridge 发送最终回复或阶段产物时携带 `idempotencyKey`（如 `turn:<turnId>:final`），支持断网重连后安全重试而不产生重复消息。

---

## 3. 协议与接口变更

### 3.1 WebSocket 事件（Server → Web / Mobile）
- `agent.working`: `{ channelId, threadId?: string, botId, botName, turnId, startedAt }`
- `agent.progress`: `{ channelId, threadId?: string, botId, turnId, progress: AgentProgressSnapshot }`
- `agent.idle`: `{ channelId, threadId?: string, botId, turnId? }`
- `bootstrap` / `channel.state` 快照补充 `activeAgents: ActiveAgentWorkingState[]`，刷新页面后可立即恢复底部工作态。

### 3.2 Bridge / Bot 上报接口（Bridge → Server）
- 进度上报：`POST /api/bot/progress` 支持按 `(channelId, threadId, botId, turnId)` 更新（不再强制要求 `placeholderMessageId`）。
- 正式消息推送：`POST /api/bot/messages` 支持 `idempotencyKey` + 附件列表，落库后自动将该 `turnId` 置为 `idle`（可选 `keepWorking: true` 用于中途推送阶段性图片/文件）。
- 显式结束：`POST /api/bot/turns/:turnId/finish`（用于无文本输出、取消、或 `BOTMUX_NOTHING_TO_SEND` 时清理 working 态）。

---

## 4. 渐进迁移方案（零停机兼容）

1. **Phase 1（已完成）**：修复 Botmux 确切回合边界判定（`antigravity-result.ts` 支持 `requireSealedTurn`，后续 `USER_INPUT` 到来即立刻结算上一轮，消除排队卡死）。
2. **Phase 2（Server + Chat Client）**：新增 `activeTurns` 内存表、WS `agent.working/progress/idle` 广播、以及 `POST /api/bot/messages` 幂等追加模式；通过开关（`replyMode: 'async_push' | 'placeholder'`）兼容旧版 `bub` CLI。
3. **Phase 3（Bridge）**：`@bubx/bot-adapters` 优先走 `async_push` 模式，不再依赖 `placeholderMessageId`。
4. **Phase 4（Web + Mobile）**：对话流底部新增 `WorkingIndicator`（复用 `AgentProgressCard`），下线旧占位气泡逻辑。
