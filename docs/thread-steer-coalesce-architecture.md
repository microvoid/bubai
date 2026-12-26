# BubAI 话题零排队续接架构方案（Mid-Turn Steer + Single-Inbox Coalesce）

> 状态：设计定稿 + 24h 真实流量 PiBot 回放验证（隔离分支 `feat/thread-steer-coalesce`）
> 目标：在不丢消息、不丢附件、不踩脏工作区、零 DB 迁移的前提下，消灭话题内同 Bot FIFO 排队长龙与冗余重跑卡片。

---

## 1. 线上实测基线（最近 24h 全工作区 37 频道扫描）

基于 2026-12-25~26 最近 24h 真实生产流量（6 个活跃频道 / 20 个会话作用域 / 112 个 Agent Turn）：

| 频道 | 类别 | 24h Turns | 同 Bot 碰撞 | 累计 FIFO 排队 | 冗余「收到/重跑」 | 30m 僵死卡 | 跨 Bot 并行 |
|---|---|---:|---:|---:|---:|---:|---:|
| `#10-37-112-91-4000` | 碰撞高发 | 48 | **17** | **9,859s** | 5 | **2** | 104 |
| `#bubai-adapter` | 碰撞高发 | 15 | **2** | **599s** | 0 | 0 | 2 |
| `#做一个打猎游戏-风格-浪浪山小妖怪画风` | 碰撞高发 | 27 | **1** | **174s** | 1 | 0 | 21 |
| `#6-3-中-win-你现在是开机自动启动` | 跨话题并行 | 19 | 0 | 0s | 0 | 0 | 1 |
| `#bubai-e2e` / `#github-com-microvoid-reverse` | 串行对照组 | 3 | 0 | 0s | 0 | 0 | 0 |
| **合计** | **4 并行 + 2 对照** | **112** | **20** | **10,632s (~2.95h)** | **6** | **2** | **128** |

**三大实码痛点**：
1. **30 分钟排队饿死**：`#10-37-112-91-4000` 话题 `6f4986cf` 中 `shuihu-game-dev` 主回合跑 32.5 分钟期间，2 条后续消息（`be45b830`、`d60a3297`）在 FIFO 队列中空等超 30 分钟卡死 `running`。
2. **4~5 连发冗余「收到」风暴**：同一话题内 `shuihu-qa-bot`（5 连撞，排队 1,799s）与 `bubai-team-leader`（4 连撞，排队 1,298s）逐张唤醒只为各回一句「已同步收到」；`#做一个打猎游戏` `084b8951` 中 `858d8570` 排队 174s 后浪费完整 LLM 回合仅回复「已在上条回复中确认（交叉到达）」。
3. **原生 Steer 能力闲置**：`codex-app.ts` + `session-pool.ts` 已实现 `steer()` 但全仓 0 调用；`@bubx/agent`（PiBot）底层 `@mariozechner/pi-agent-core` `Agent` 原生自带 `steeringQueue`，但 `runner.ts` 每次 `run()` 新建一次性 `Agent` 并锁死在 `TurnLimiter` 后面。

---

## 2. 横向 × 纵向根因与方案选型

| 维度 | 现状（Legacy FIFO） | 业界共识（Codex / Pi / OpenClaw / Cursor） | BubAI 目标架构 |
|---|---|---|---|
| 同话题同 Bot 新消息 | 每条建独立卡片 + `TurnLimiter` 串行排队 O(N) | **单主线 + 工具边界热注入优先 + 单信箱合批兜底** | `ThreadTurnCoordinator` 统一接管 |
| 长驻引擎（`pi` / `codex-app` / Phase 2 `agy acp`） | 排队等前回合结束 | 工具边界热注入（`agent.steer()` / `turn/steer`） | **0 排队直注**，窗口关闭原子回退合批 |
| 一次性 CLI（`agy -p` / `claude -p`） | N 条消息 = N 张排队卡 + N 次重跑 | `collect` 单信箱无感合批 | **最多 1 次合并续跑**，冗余卡静默吸收 |
| 跨 Bot / 跨话题并发 | 已有独立 `bindingKey` | 严格隔离、零相互阻塞 | **保持 100% 并发隔离**，零回归 |
| 为什么不做「话题内全并行分叉」 | — | 会引发 `--resume` 文件锁冲突（`isBusyCliSession`）、工作区并发覆写、分支彼此盲区 | 仅保留 Phase 3 只读旁路为可选扩展 |

---

## 3. 核心架构：`ThreadTurnCoordinator` 状态机（零 DB 迁移）

作用域严格锁定 `bindingKey = [scope, botId, channelId, threadId]`（主频道 `turnMode: 'parallel'` 的独立并发逻辑不变）。每个 `bindingKey` 最多同时存在 **1 个活跃 Turn (`T_active`)** + **1 个持久化 Pending Inbox (`B_pending`)**。

```
Inbound Event E(msgId, content, attachments) on bindingKey
  │
  ├─ [IDLE: 无活跃 Turn] ──► 零 debounce 秒级启动 T_active (正常路径 0 额外延迟)
  │
  └─ [BUSY: T_active 运行中]
       │
       ├─ (1) 引擎支持 Live Steer 且 steeringWindow == OPEN
       │       ├─ 先下载 E 的附件到持久附件缓存并拼入 delta 块
       │       ├─ 调 provider.steer(bindingKey, deltaPayload)
       │       │    ├─ PiBot: activeAgent.steer({ role: 'user', content, timestamp })
       │       │    └─ codex-app: sessionPool.steer(poolKey, deltaText) [expectedTurnId/turnId 兼容]
       │       ├─ 成功: 记入 T_active.steeredMessageIds；E 对应占位卡调用静默吸收（NO_REPLY_SENTINEL）
       │       └─ 失败/竞态拒绝（T_active 刚收尾）──► 原子降级至分支 (2)
       │
       └─ (2) 一次性 CLI / Steer 窗口已关 / Steer 被拒 ──► Single-Inbox Coalesce
               ├─ 将 E(messageId, triggerMessage, attachments, timestamp) 追加写入 B_pending
               ├─ 同步落盘 TurnJournal（stage: 'coalesced_inbox'），防 `bub restart` 崩溃丢单
               ├─ E 对应冗余占位卡立即静默吸收（复用 `completeBotTurn` + `NO_REPLY_SENTINEL`）
               ├─ 在 T_active 进度卡底部更新 1 行轻态提示：`已收到 K 条补充，本轮结束后自动合并续接`
               └─ T_active 完成并更新 sessionId / seenMessageIds 后：
                    └─ 若 B_pending 非空 → 原子取出全部 K 条（去重已被 history 覆盖项）拉起【唯一 1 次】续跑 Turn
```

### 3.1 零 DB 迁移的「静默吸收」协议
复用服务端 `TurnSettlementService` 既有静默结算路径（`apps/api/src/modules/agents/services/turn-settlement.service.ts`）：
- Gateway 对被 Steer 吸收或被 Inbox 合批的后续 `turnId`，调用 `completeBotTurn(absorbedTurnId, { status: 'completed', content: NO_REPLY_SENTINEL, adapterMeta: { absorbedByTurnId, absorbMode: 'steer' | 'coalesce' } })`。
- `async_agent_turns` 原子标记 `settled_silently = true` 并广播 `agent.idle`；传统占位消息软删并广播 `message.deleted`——**前端零排队占位卡堆砌，无需任何 Prisma Schema 迁移**。
- 活跃 Turn 结算时，将 `steeredMessageIds` 与 `absorbedTriggerMessageIds` 一并写入 `sessions.recordSeen()`，防止后续续跑重复消化。

### 3.2 三大运行时接入策略
1. **PiBot（`@bubx/agent`，`packages/bub-agent/src/runner.ts`）**：
   - 维护 `activeAgents: Map<bindingKey, { agent: Agent; steeringOpen: boolean; steeredIds: string[] }>`。
   - 订阅 `agent.subscribe()`：仅在 `turn_end` 之前保持 `steeringOpen = true`；收到 `steer(bindingKey, delta)` 时把文本与附件路径封装为标准 `UserMessage` 推入 `agent.steer(...)`（`steeringMode: 'all'` 一次消化多条热注）。
   - 若 `steeringOpen === false` 或 `agent` 正在收尾，返回 `{ accepted: false }`，由协调器原子回退至 `B_pending` 触发 1 次续跑。
2. **Codex App（`packages/bot-adapters/src/runtimes/cli/adapters/codex-app.ts` + `session-pool.ts`）**：
   - 校准 `turn/steer` 参数兼容（优先 `expectedTurnId`，捕获 schema 错误时回退 `turnId`，并由 `turn/completed` 通知立即关闭 `steeringOpen`）。
   - 通过 `DirectSessionPool.steer(poolKey, text)` 接线到 `provider.ts` 的 `trySteerTurn()` 钩子。
3. **一次性 CLI（`antigravity` / `claude` / `codex`）**：
   - Phase 1 自动走 `ThreadTurnCoordinator` 的 **Single-Inbox Coalesce**，把 N 条排队压缩为 `<= 1` 次合并续跑并完整携带全部输入附件与 `sender` 归属。
   - Phase 2 将 `antigravity` 迁至已实测存在的 `agy acp`（JSON-RPC stdio 常驻会话，复用 `minimax`/`dsh` 池化模式）并新增 `bot.turn.cancel` 控制面支持显式打断重做。

---

## 4. 五条铁律级反例契约（上线红线）

| # | 反例场景 | 必须满足的不变量 |
|---|---|---|
| N1 | **Steer 收尾竞态**：新消息在 `turn/completed` 或 `agent_end` 毫秒窗口到达 | `steer()` 返回 `false` → 原子转入 `B_pending` 拉起 1 次续跑，绝不出现「未注入 + 占位卡已静默吞掉」的双丢 |
| N2 | **多消息多附件混杂**：T2 带截图、T3 带日志压缩包在 T1 运行期间到达 | 附件全部落入持久化输入列表并保留 `sourceMessageId` 归属标注，0 附件丢失 |
| N3 | **进程重启 / 崩溃恢复**：`B_pending` 存有 3 条待合并消息时发生 `bub restart` | `TurnJournal` 持久化合批队列，重启重连后自动合并补跑，0 消息丢失 |
| N4 | **跨 Bot / 跨话题严格隔离**：同频道多 Bot 并行或同 Bot 多话题并发 | `bindingKey` 绑定 `(botId, channelId, threadId)`，不同 Bot 与不同话题互不合批、互不阻塞 |
| N5 | **空闲话题零额外延迟**：当前 `bindingKey` 无运行中 Turn | 直接进入执行，0ms debounce，首字响应与原版严格持平 |

---

## 5. 分期路线图

- **Phase 1（已落地 · 零 DB 迁移）**：落地 `ThreadTurnCoordinator`（Gateway 层通用单信箱合批 + 静默吸收 + `TurnJournal` 持久化），同步激活 **PiBot (`@bubx/agent`)** 与 **`codex-app`** 两大原生热注入引擎。
- **Phase 2（已落地）**：`antigravity` 接入 `agy acp` 常驻会话池、`pi-rpc` / `claude-stream` 统一 `BotSessionDriver`；服务端补 `POST /api/messages/:id/cancel` + `/ws/bot` `bot.turn.cancel`。
- **Phase 3（已落地 · 零 DB 迁移）**：长耗时写任务期间的**同话题只读旁路并行副本**（`read-only-sidecar.ts` 高精度只读查询分类器 + 可选 `/ro ` / `/ask ` 显式前缀；强制原生 `read-only` 沙箱、省略 `BUBAI_POST_TOKEN`、跳过 worktree 创建、独立 `sidecarBindingKey` 与每话题并发上限 `maxSidecars=2`、不写主 `sessions` 映射、不抢占主锁；CLI 侧借 `seenMessageIds` 自动汇流，PiBot 侧借一次性轻量汇流摘要同步；服务端结算识别 `adapterMeta.readOnlySidecar` 不误清宿主活跃 Turn；支持 `BUBAI_THREAD_READONLY_SIDECAR=0` 开关关闭）。
