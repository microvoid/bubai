# RFC: Bot 主动发消息与服务端定时调度（Proactive Messaging & Agent Schedules）

- **状态**: Proposed
- **范围**: `apps/api`、`apps/cli`、`packages/bot-adapters`、`packages/chat-client`、`apps/web`、`apps/mobile`

---

## 1. 背景与目标

当前 BubAI 的 Direct 桥接（`async_push`）本质上是**单轮请求-响应模型**：用户 `@Bot` → 服务端派发一个 `turnId` → 本地 CLI 执行完毕后回传一条最终消息（`completeBotTurn`）。

这在两类高频场景下有明显局限：
1. **长任务中途汇报 / 后台监控完成通知**：例如监控 15 分钟的 CI 打包，Agent 只能硬撑着同一个 turn 不结束，结束后把过程和结论拼进同一条消息；一旦提前结束本轮，就无法再主动向对话流发新消息。
2. **周期性 / 定时任务**：例如 `@xxx 每 10 分钟总结一下项目进展，发送到群里`。目前既没有让 Agent 主动发消息的受限入口，也没有持久化的定时调度原语与群内管理界面。

本 RFC 分两层解决上述问题：
- **Phase 1（主动发消息）**：给 Direct Agent 提供受限的 `bub chat post` 能力，由本地 `bub` daemon 代理转发至服务端 `POST /api/bot/messages { standalone: true }`。
- **Phase 2（定时调度）**：在 BubAI 服务端（`apps/api`）引入一等的 `AgentSchedule` 定时任务能力，到期后复用现有 `async_push` 链路派发普通 turn，并提供 CLI + 频道 UI 双入口管理。

---

## 2. Botmux 是怎么做的？（调研与取舍）

参考本机 `botmux` 仓库实现，Botmux 对这两类能力的成熟做法如下：

### 2.1 主动发消息：`botmux send`
- **凭据不出 daemon**：CLI 子进程不直接持有飞书 appSecret / 全局 token，而是通过环境变量 + 独立的 `send-cred` / 本地 IPC 请求本机 daemon，由 daemon 代发。
- **宿主机强校验（Fail-Closed）**（见 `botmux/src/core/sandbox-send-route.ts`）：
  - 默认允许发往当前会话所在群；
  - 若指定跨群（`--chat-id` / `--into`），daemon 必须独立核验：目标是非外部群聊、Bot 在群内、当前触发人（或 session owner）也在群内且有发言权限；任意核验失败即拒绝。
- **显式发送台账（`turn-send-ledger`）**：记录本轮已通过 `botmux send` 主动发出的消息，避免回合结束时重复把同一段内容再发一遍。
- **已知坑点**：
  - daemon 重启后存活 CLI 会话持有的旧 IPC 绑定失效（`known-issues/2026-06-08-daemon-restart-stale-send-binding.md`）；
  - `stdin` 同时被正文和 `--file -` 消费会导致消息已发但附件失败、触发重复重发。

### 2.2 定时任务：`botmux schedule`
- **调度引擎与存储**：本地 daemon 内置 `croner` 定时器 + SQLite authority store（加 JSON 投影），支持 `"30m"` / `"every 2h"` / `"每日9:00"` / `"0 9 * * *"` 等表达。
- **丰富的落点与执行模式**（见 `botmux/src/cli/schedule-help.ts`）：
  - 落点策略：`--top-level`（顶层）、`--topic --root-msg-id`（固定话题）、`--follow-active`（跟随活跃话题）、`--new-topic`（每次新开话题）；
  - `--silent`：静默执行，不发「执行中」气泡，由模型自行判断是否调用 `botmux send` 报警；
  - `--until-done` + `--deadline` + `schedule done`：直到完成为止按计划重试，完成后自闭环；
  - `--notify failing,expired`：连续失败 3 次或截止收尾时通知创建人；
  - 可视化管理：Dashboard Web 页面（`schedules-page.tsx`）+ 飞书交互卡片（`schedules-card.ts`）。

### 2.3 BubAI 的架构差异与取舍

| 维度 | Botmux | BubAI 的取舍 |
|---|---|---|
| 定位 | 本地 daemon 直连外部 IM（飞书），无自有 IM 服务端 | **BubAI 自身就是 IM 服务端（`apps/api`）** |
| 主动发消息 | CLI → 本地 daemon IPC 校验 → 飞书 API | **完全借鉴**：`bub chat post` → 本地 `bub` daemon 校验 → `POST /api/bot/messages { standalone: true }` |
| 定时调度事实源 | 本地 daemon SQLite（单机可见） | **放服务端（`apps/api` + Prisma）**：群内全员可见可控、不因单机藏幽灵脚本、天然复用 `dispatchTurn` 与 `async_push` |
| 首批范围 | 全量工作日历 / 委托身份 / 复杂落点 | **先做最小闭环**：支持 interval/cron、channel/thread 落点、`--silent`、防重入、连续失败熔断与 UI 暂停/删除；`--until-done` 等按需迭代 |

---

## 3. Phase 1：Bot 主动向对话流发消息（`bub chat post`）

### 3.1 总体链路

```text
[Direct CLI / 后台子任务]
   │  bub chat post --text "CI 已通过" [--file ./report.pdf]
   │  (读取环境变量 BUBAI_IPC_SOCKET + BUBAI_POST_TOKEN)
   ▼
[本地 bub daemon（已持有 scoped bot_ API Key）]
   │  1. 校验 BUBAI_POST_TOKEN 对应的 (botId, channelId, threadId, expiresAt)
   │  2. 如有 --file，先调 POST /api/uploads（带 bot 凭据）
   │  3. 调服务端 POST /api/bot/messages { standalone: true, ... }
   ▼
[BubAI Server (apps/api)]
   │  校验 bot 频道成员资格 → 落库并广播 message.created
```

### 3.2 环境变量与权限边界
`bub` 在启动每个 Direct turn 时，为子进程注入：
- `BUBAI_BOT_ID`：当前 Bot ID
- `BUBAI_CHANNEL_ID`：当前频道 ID
- `BUBAI_THREAD_ID`：当前话题 ID（顶层为空）
- `BUBAI_TURN_ID`：当前 turn ID
- `BUBAI_IPC_SOCKET`：本地 `bub` daemon Unix socket 路径
- `BUBAI_POST_TOKEN`：由 daemon 签发的**受限短令牌**（HMAC 绑定 `{ botId, channelId, threadId, turnId, exp }`）

**安全与健壮性约束**：
1. **凭据隔离**：`bot_` API Key 与用户登录 token 绝不进入 Agent 子进程环境。
2. **目标锁定**：默认只允许发往该 token 绑定的 `channelId`（可选 `--top-level` 发往同频道主时间线，或默认发往当前 `threadId`）；**Phase 1 禁止跨频道发送**。
3. **重启兼容（避开 Botmux stale-binding 坑）**：token 采用 daemon 持久化密钥（`~/.bubai/ipc-secret`）做无状态 HMAC 签名而非仅存内存 Map，即使 `bub` daemon 重启，在有效期内的合法 `BUBAI_POST_TOKEN` 依然可验证通过。
4. **附件路径校验**：拒绝 `-` / `/dev/stdin` / `/dev/fd/0` 等 stdin 别名作为 `--file` 参数，避免正文与附件抢读 stdin。
5. **限流**：单 turn 默许最多主动推送 N 条（如 20 条/小时），防止死循环刷屏。

### 3.3 CLI 形态与去重约定
```bash
# 发到当前上下文（频道或当前话题）
bub chat post --text "构建已完成，开始执行冒烟测试"

# 显式发到频道主时间线并附带文件
bub chat post --top-level --text "验收报告已生成" --file ./report.pdf

# 通过 stdin 传入多行 Markdown
echo "多行正文" | bub chat post --stdin
```
- **回合结束去重**：daemon 统计本 turn 已成功调用 `bub chat post` 的次数；在 Direct prompt 指南中说明「若最终结果已通过 `bub chat post` 发送，本轮最后可直接空回复静默结束」（现有 `async_push` 已支持空回复静默结算，不产生空消息）。
- **离线/非 turn 态支持**：`BUBAI_POST_TOKEN` 默认有效期可略长于 turn（如 2 小时，可配置），支持 Agent 启动轻量后台监控任务并在完成后发一条通知；同时不占用并发 turn 槽位。

---

## 4. Phase 2：服务端定时调度（`AgentSchedule`）

面向需求：`@xxx 每 10 分钟总结一下项目进展，发送到群里`。

### 4.1 数据模型（`apps/api` Prisma）

```prisma
model AgentSchedule {
  id                  String    @id @default(uuid())
  organizationId      String
  channelId           String
  threadId            String?   // null = 频道顶层；非空 = 固定话题
  botId               String
  createdByUserId     String
  name                String?
  prompt              String
  scheduleKind        String    // 'interval' | 'cron' | 'once'
  intervalSec         Int?      // scheduleKind = 'interval'，最小 60s
  cronExpr            String?   // scheduleKind = 'cron'（标准 5 段）
  timezone            String    @default("Asia/Shanghai")
  silent              Boolean   @default(false) // true 时不广播 agent.working，空回复静默
  untilDone           Boolean   @default(false)
  enabled             Boolean   @default(true)
  nextRunAt           DateTime?
  lastRunAt           DateTime?
  lastRunStatus       String?   // 'running' | 'completed' | 'failed' | 'skipped'
  lastTurnId          String?
  consecutiveFailures Int       @default(0)
  maxRuns             Int?
  runCount            Int       @default(0)
  createdAt           DateTime  @default(now())
  updatedAt           DateTime  @updatedAt

  @@index([enabled, nextRunAt])
  @@index([channelId, enabled])
}
```

### 4.2 API 与 CLI 入口

**服务端 REST API（`apps/api`）**：
- `GET /api/channels/:channelId/schedules`：列出频道定时任务
- `POST /api/channels/:channelId/schedules`：创建（支持人类会话与受限 bot token）
- `PATCH /api/channels/:channelId/schedules/:id`：启停 / 修改频率 / 修改 prompt
- `DELETE /api/channels/:channelId/schedules/:id`：删除
- `POST /api/channels/:channelId/schedules/:id/run`：立即手动触发一次
- `POST /api/channels/:channelId/schedules/:id/done`：标记 `untilDone` 任务完成并关闭

**CLI（Agent 与用户共用）**：
```bash
bub schedule add --every 10m --prompt "总结最近项目进展并发送到群里" [--silent] [--until-done]
bub schedule list
bub schedule pause <id>
bub schedule resume <id>
bub schedule remove <id>
bub schedule run <id>
bub schedule done <id>
```
当用户在群里说「`@AGY 每 10 分钟总结一下项目进展，发送到群里`」时：
1. Agent 解析意图并调用 `bub schedule add --every 10m --prompt "..."`；
2. 本地 `bub` daemon 通过受限令牌代为调服务端 `POST /api/channels/:channelId/schedules`；
3. Agent 在群里回复已创建的任务 ID、频率、下次执行时间，以及如何暂停/取消。

### 4.3 调度执行与防护机制
在 `apps/api` 新增 `AgentSchedulesScheduler`（NestJS `@Interval(10_000)`）：
1. **到期认领（原子防重）**：查询 `enabled = true AND nextRunAt <= now()` 的任务，使用条件更新先推进 `nextRunAt` 并将 `lastRunStatus = 'running'`，避免多实例或抖动重复触发。
2. **防重入（Overlap Guard）**：若 `lastTurnId` 仍在 `activeWorkingTurns` 中运行，跳过本次（记 `skipped`），绝不堆积。
3. **离线处理**：若目标 `botId` 当前无在线 Gateway 连接，本次记 `skipped`（不计入连续失败），等下次周期再试；可选连续离线超阈值提醒创建人。
4. **复用现有派发链路**：直接构造 `dispatchTurn`（标记 `source: 'schedule'`, `scheduleId`）：
   - 非静默任务：正常广播 `agent.working` → 进度更新 → `message.created`；
   - 静默任务（`silent = true`）：不广播 `agent.working`，Agent 若判断无新进展返回空文本即静默结束，有进展再输出或调用 `bub chat post`。
5. **熔断与配额**：
   - 最小间隔 `>= 60s`，单频道默认上限（如 20 个启用任务）；
   - 连续失败 3 次自动 `enabled = false` 并在频道发一条系统提示，防止故障无限重试刷屏。

### 4.4 Web / Mobile UI
- 在频道右侧信息面板新增 **「定时任务 / Schedules」** 区域：
  - 展示任务名称/Prompt 摘要、目标 Bot、执行频率、上次结果、下次执行时间；
  - 频道成员可一键 **暂停 / 恢复 / 立即执行 / 删除**，彻底杜绝「看不见、关不掉的后台定时消息」。

---

## 5. 分阶段实施路线

| 阶段 | 内容 | 交付物 |
|---|---|---|
| **Phase 1** | Bot 主动发消息 | `bub` daemon IPC + HMAC `BUBAI_POST_TOKEN` + `bub chat post` + Direct prompt 引导 + E2E 测试 |
| **Phase 2A** | 服务端定时任务后端 & CLI | Prisma `AgentSchedule` + REST API + `AgentSchedulesScheduler` + `bub schedule` 子命令 + E2E 测试 |
| **Phase 2B** | 频道定时任务 UI | Web / Mobile 频道信息栏任务列表、启停、删除、手动触发 |
| **Phase 2C** | 进阶能力（按需） | `--until-done`、`--new-topic`、工作日历、执行历史日志查看 |
