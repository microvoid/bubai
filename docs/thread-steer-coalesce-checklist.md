# 话题零排队续接实现清单（Phase 1 + Phase 2）

> 关联架构方案：`docs/thread-steer-coalesce-architecture.md` · 验收回放：`tests/acceptance/thread-steer-coalesce-pibot-replay.html`

---

## 0. 10 行边界清单

- **改动范围**：`packages/bot-adapters`（Gateway 协调器、`TurnJournal`、`provider.ts`、`session-pool.ts`、`codex-app.ts`）、`packages/bub-agent`（`runner.ts` 原生 `Agent.steer()` 接线）、`apps/cli`（`bridge-pi.ts`）、`apps/api`（仅在需要透传 `absorbedByTurnId` 元数据/指标时微调，**零 DB 迁移**）。
- **不动区**：主频道无话题时的 `turnMode: 'parallel'` 分叉逻辑、跨设备委派协议、Botmux 既有触发器、Prisma Schema。
- **核心契约**：同一 `bindingKey = [scope, botId, channelId, threadId]` 最多 1 个活跃 Turn + 1 个持久化 Pending Inbox；支持 Steer 的引擎先尝试热注入，拒绝时原子回退 Inbox；被吸收占位 Turn 用 `NO_REPLY_SENTINEL` + `adapterMeta.absorbedByTurnId` 静默收口。
- **5 条必过反例**：① Steer 收尾毫秒竞态回退不丢单；② 合批多消息多附件 100% 保留归属；③ `bub restart` 崩溃后 Journal 恢复合并补跑；④ 跨 Bot / 跨话题零串台零互锁；⑤ 空闲话题 0ms 额外延迟。

---

## 1. Phase 1 实现清单（核心根治 · 零 DB 迁移）

### M1. 协调器与持久化信箱（`packages/bot-adapters`）
- [x] **`packages/bot-adapters/src/transports/gateway/thread-coordinator.ts`**（新建）
  - 实现 `ThreadTurnCoordinator`：按 `bindingKey` 维护 `{ activeTurnId, steeringOpen, pendingBatch: CoalescedInboxItem[], drainingFollowUp }` 状态机。
  - 实现 `admit(event, turn)`：空闲直接放行；繁忙时按序执行 `tryLiveSteer → fallbackEnqueueInbox`。
  - 实现 `completeAndTakeFollowUp(bindingKey, turnId)`：活跃回合结束时原子取出全部未消化 `pendingBatch`，合并生成单一合成 `BotTurnRequestedEvent`（含全部 `triggerAttachments` 与发送者/时间戳列表）并交回 Gateway 跑 1 次续跑。
- [x] **`packages/bot-adapters/src/transports/gateway/turn-journal.ts`**
  - 扩展 `PendingTurn` 联合类型，增加 `stage: 'coalesced_inbox'`（携带 `items: CoalescedInboxEntry[]` 与 `ownerTurnId`），确保 `bub restart` 或进程崩溃时重启 `onWelcome` 能恢复合并补跑，不丢任何积压消息。
- [x] **`packages/bot-adapters/src/transports/gateway/provider.ts`**
  - 为 `LocalRuntimeProvider` 增加可选钩子：
    - `trySteerTurn?(bindingKey: string, input: SteerTurnInput): Promise<{ accepted: boolean; reason?: string }>`
    - `supportsLiveSteer?(agentId: string): boolean`
- [x] **`packages/bot-adapters/src/transports/gateway/gateway.ts`**
  - 接入 `ThreadTurnCoordinator` 替换话题内盲目进入 `limiter.run()` + 推送 `buildQueuedProgressSnapshot` 的路径。
  - 对被 Steer 或 Inbox 吸收的后续 `turnId`：
    1. 先调用 `downloadTurnAttachments()` 将其附件持久化到共享附件缓存目录（保证附件不随吸收丢失）；
    2. 调用 `sdk.completeBotTurn(absorbedMessageId, { status: 'completed', content: '[[NO_REPLY]]', adapterMeta: { absorbedByTurnId, absorbMode } })` 静默消解占位卡；
    3. 向活跃 `activeTurnId` 的进度卡推送 1 条轻量状态提示（例如 `已收到 2 条补充，完成后自动续接` 或 `已热注入 1 条补充`），不堆砌冗余卡片。
  - 结算时将 `steeredMessageIds` + `absorbedTriggerMessageIds` 合并透传至 `provider.onTurnSettled()`。

### M2. PiBot 原生热注入接线（`packages/bub-agent` + `apps/cli`）
- [x] **`packages/bub-agent/src/runner.ts`**
  - 新增 `activeRuns = new Map<string, ActivePiRun>()`，在 `run()` 期间注册 `{ agent, steeringOpen: true, steeredMessageIds }`。
  - 构造 `new Agent({ ..., steeringMode: 'all' })`，在 `agent.subscribe()` 追踪每条热注消息的 `message_start` 消费回执，并在 `agent_end` 立即置 `steeringOpen = false`。
  - 暴露 `steer(bindingKey: string, input: { text: string; files?: string[]; messageId?: string }): boolean`：校验 `steeringOpen && !signal.aborted` 后调用 `agent.steer({ role: 'user', content, timestamp: Date.now() })`；`agent.prompt()` 结束时二次核对未触发 `message_start` 或仍留在 `agent.hasQueuedMessages()` 的条目，原子交还协调器回退 Inbox（零毫秒竞态丢单）。
- [x] **`apps/cli/src/bridge-pi.ts`**
  - 在 `createPiProvider` 实现 `supportsLiveSteer: () => true` 与 `trySteerTurn(bindingKey, input)` 委托给 `runner.steer(...)`。

### M3. Codex App 原生热注入接线与一次性 CLI 合批提示（`packages/bot-adapters/src/runtimes/cli`）
- [x] **`packages/bot-adapters/src/runtimes/cli/adapters/codex-app.ts`**
  - 校验 `turn/steer` 参数与本机 `codex app-server` 协议一致（兼容 `expectedTurnId` 与 `turnId`），并在收到 `turn/completed` / `turn/failed` 通知的第一时间清除 `activeTurnId` 关闭热注入窗口。
  - `steer()` 返回结构化结果区分 `accepted` / `window_closed` / `rpc_error`，绝不吞异常导致丢单。
- [x] **`packages/bot-adapters/src/runtimes/cli/session-pool.ts`**
  - 为 `DirectSessionPool.steer(key, text)` 增加活跃状态原子校验，避免向已进入 `retireAfterTurn` 的进程误注入。
- [x] **`packages/bot-adapters/src/runtimes/cli/provider.ts`**
  - 维护 `activeSessionPoolKeyByBinding = new Map<string, string>()`。
  - 实现 `trySteerTurn`：仅对 `codex-app` 调用 `sessionPool.steer()`；对 `antigravity` / `claude` / `codex` 直接返回 `{ accepted: false, reason: 'oneshot_cli' }` 进入单信箱合批。
  - 扩展 `buildDirectTurnPromptWithMeta()` 支持渲染合并批次区块 `<coalesced_messages>`（逐条保留 `sender`、`msgId`、`time` 与对应附件 `localPath`）。
  - 在 `onTurnSettled` 中把全部 `steeredMessageIds` 与 `coalescedTriggerIds` 写入 `sessions.recordSeen()`。

### M4. 服务端静默吸收可观测性（`apps/api`，零 DB 迁移）
- [x] **`apps/api/src/modules/agents/services/turn-settlement.service.ts` + `apps/api/src/modules/bot-api/services/bot-turn-followup.service.ts`**
  - 核验 `completeActiveWorkingTurn` 与 `settleBotTurn` 在收到 `NO_REPLY_SENTINEL` + `adapterMeta.absorbedByTurnId` 时：
    - 正确静默收口（不发重复聊天泡、不触发二次 `@mention` 链、且绝不误清理宿主活跃 Turn）；
    - 将该 `triggerMessageId` 的 reaction 正确标记完成（`steer`）或静默撤销进行中态（`coalesce`，由续跑 Turn 结算）；
    - 记录结构化日志 `turn_absorbed`（含 `absorbMode: 'steer' | 'coalesce'`、`absorbedByTurnId`）供线上指标观测；
    - 新增零 DB 迁移 `POST /api/bot/turns/followup` 为单信箱合批续跑签发全新 `async_agent_turns`（含 `agentMentionHop` 继承与上传鉴权，旧版服务端 404 自动降级 `sendBotMessage`）。

---

## 2. Phase 2 实现清单（已落地）

- [x] **`antigravity` 常驻化**：`packages/bot-adapters/src/runtimes/cli/adapters/antigravity-acp.ts` 接入 `agy acp`（JSON-RPC stdio 常驻进程，复用 `DirectSessionPool`），支持原生 baton-handoff `liveSteer` 与 `session/cancel` 优雅打断。
- [x] **显式打断控制面（后端 + Gateway）**：服务端新增 `POST /api/messages/:id/cancel` → `/ws/bot` 帧 `bot.turn.cancel`，Gateway 与 PiBot / CLI 统一通过 `BotSessionDriver.cancelTurn` 优雅打断并保留温会话。

---

## 2.5 Phase 3 实现清单（同话题只读旁路并行副本 · 零 DB 迁移）

- [x] **`packages/bot-adapters/src/transports/gateway/read-only-sidecar.ts`**（新建）：高精度只读查询分类器（支持 `/ro ` / `/ask ` / `[只读]` 显式前缀；严格拒绝写/改/部署/执行/控流/确认及 Agent 间消息）与 `BUBAI_THREAD_READONLY_SIDECAR=0` / `BUBAI_THREAD_READONLY_SIDECAR_MAX` 开关。
- [x] **`thread-coordinator.ts` + `turn-orchestrator.ts` + `gateway.ts`**：繁忙话题（非 `transitioning`）按并发上限（默认 2）同步准入只读旁路，分配独立 `sidecarBindingKey`，不抢主锁、不污染 Steer/Inbox、独立 `cancelTurn`、结算自动打 `adapterMeta.readOnlySidecar = true`。
- [x] **`session-contract.ts` + `provider.ts`**：白名单门禁 `supportsCliReadOnlySidecar`（仅 `antigravity`/`codex-app`/`codex`/`claude`/`grok`），旁路强制 `permissionMode: 'read-only'`、省略 `BUBAI_IPC_SOCKET`/`BUBAI_POST_TOKEN`、跳过 worktree 创建、完成后立即 `evict` 临时进程、绝不读写主 `sessions` 映射，借 `seenMessageIds` 差集在下轮主回合自动汇流。
- [x] **`packages/bub-agent/src/runner.ts` + `tools.ts` + `apps/cli/src/bridge-pi.ts`**：PiBot 旁路以 `ephemeral: true` + `permissionMode: 'read-only'` + `allowedBins: []`（同时 `cli_exec` 在 `read-only` 模式拒绝执行）运行独立临时 `Agent`，完成后通过单次消费的轻量汇流摘要同步主会话。
- [x] **`apps/api/src/modules/agents/services/turn-settlement.service.ts`**：识别 `adapterMeta.readOnlySidecar === true` 与活跃心跳 `lastActivityAt > turn.startedAt`，防止旁路先完成误清宿主活跃 Turn（真 PGlite 集成测试验证）。

---

## 3. 验证与验收矩阵（实跑门禁）

| 层级 | 测试文件 / 命令 | 验证目标 |
|---|---|---|
| **PiBot 真实引擎回放（已落盘）** | `bun test tests/unit/thread-steer-coalesce-replay.test.ts` | 真 `@mariozechner/pi-agent-core` `Agent.steer()` + `TurnLimiter` 对最近 24h 全量 6 频道（4 并行 + 2 对照）三模式回放 Diff + 5 条反例全绿 |
| **HTML 交互验收报告（已落盘）** | `tests/acceptance/thread-steer-coalesce-pibot-replay.html` | 逐频道 Gantt 时序对比、碰撞点 PiBot Transcript Diff、5 条反例状态、Light/Dark 双主题真 Chrome 截图验收 |
| **Phase 1 单元 & 集成测试（实现时补齐）** | `packages/bub-agent/src/runner.test.ts` + `packages/bot-adapters/src/transports/gateway/thread-coordinator.test.ts` | 真 `Agent.steer()` 热注入、Steer 收尾竞态回退、附件合并、Journal 崩溃恢复、`codex-app` 真进程 `turn/steer` |
| **服务端真 PGlite 集成** | `apps/api` `turn-settlement` DB spec | `absorbedByTurnId` + `NO_REPLY_SENTINEL` 零占位残留、无多余 `agent.mention` 触发、跨频道鉴权拒绝 |
| **合入前双门禁** | `pnpm check:ship` + 3 行防自嗨验真 | 0 Error / 0 Warn + 真外部路径证据 |
