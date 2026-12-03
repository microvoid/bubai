# 完整迁移 Buzz 定时任务与 Attention UX 计划（文件级细化版）

- **目标**: 将 `references/buzz-app` 中已打磨成熟的 **Agent Attention / Watching**、**Workflow Schedule 表单** 与 **Runs 历史** UX 完整迁移到 BubAI（`packages/db`、`apps/api`、`packages/chat-client`、`apps/web`、`apps/cli`、`apps/mobile`），直接复用 BubAI 已有的 `apps/web/src/design-system/ui/` 组件体系（`SettingsGroup`、`PreferenceRow`、`Switch`、`AlertDialog`、`RadioGroup`、`Select`、`Field`、`Input`、`Panel`、`Tabs` 等均已齐全）。

> **实际落地对齐说明（已实现）**：
> - **零依赖 Cron 计算**：未引入 `croner`，改用 `apps/api/src/modules/agents/policies/cron-schedule.policy.ts`（服务端）与 `packages/chat-client/src/schedule-format.ts` 中的 `computeNextCronRuns`（前端未来 3 次触发预览），基于原生 `Intl.DateTimeFormat` 支持 IANA 时区。服务端创建、更新、后续触发时间与提示词统一使用 `ScheduleSpecPolicy`。
> - **执行生命周期**：手动与自动触发共用数据库原子认领；同一事务创建 running 记录及持久化 turn。传输接受请求后仍为 running，真实完成/失败/超时才结算历史、耗时与连续失败次数；重复回调不重复计数，连续失败 3 次暂停。静默完成不生成虚假的消息链接。
> - **离线策略**：Bot 离线时记录 skipped 原因，不消耗 `runCount / maxRuns`，不丢弃一次性提醒；自动任务每 30 秒重试，达到 `expiresAt` 则停止。恢复后执行一次，不补发离线期间的全部周期。手动请求离线时只记录跳过，保留原定时计划。
> - **共享状态与格式化**：Web 与 Mobile 共用 `packages/chat-client/src/schedule-format.ts`（`getScheduleStatus` 区分运行中/已暂停/已完成/已到期/连续失败已熔断、`describeSchedule` 显式带时区、`formatNextRunLabel`、`formatRunDuration`）。
> - **Web 端收敛与完整 UX**：`apps/web/src/features/schedules/useSchedules.ts` 统一频道抽屉与 Agent Tab 的 CRUD/错误解析；`CronExpressionInput.tsx` 实现 5 格输入 + 键盘跳转 + 整串粘贴 + 未来 3 次预览；支持 `once` 一次性任务编辑、`expiresAt` / `threadId` 配置、展开态运行记录随 WS/运行状态自动刷新、耗时展示与点击跳转消息、频道顶栏活跃角标实时计数。
> - **Mobile 端**：`ChannelSettings.tsx` 通过 `subscribeWsEvents` 实时响应 `schedule.updated` / `schedule.deleted` 并显式展示拉取错误与重试按钮。
> - **控制器与测试路径**：人类端 REST 端点独立于 `apps/api/src/modules/agents/agent-schedules.controller.ts`；单测位于 `tests/unit/{cron-schedule,schedule-expression}.test.ts`；全栈服务链路 E2E 位于 `tests/e2e/bubai-schedule-summary.e2e.test.ts`，Web UI 交互验证位于 `tests/e2e/bubai-schedules-ui.e2e.test.ts`（CDP）。

---

## Milestone 1：服务端定时模型、Cron/Once 调度与人类端 API

### 文件级改动清单

| 操作 | 目标文件 | 参考源 | 具体改动 |
|---|---|---|---|
| 修改 | `packages/db/prisma/schema.prisma` | `references/buzz-app/src/buzz-mcp/attention.ts` | `AgentSchedule` 新增 `title String?`、`scheduleKind String @default("interval")`（`interval \| cron \| once`）、`cronExpr String?`、`timezone String @default("Asia/Shanghai")`、`expiresAt DateTime?`；新增 `AgentScheduleRun` 模型（`id / scheduleId / turnId / messageId / status / error / startedAt / finishedAt`）。 |
| 修改 | `packages/db/src/index.ts` | — | 在启动自动建表 DDL 中同步 `agent_schedules` 新列（`ALTER TABLE ... ADD COLUMN IF NOT EXISTS`）与 `CREATE TABLE IF NOT EXISTS agent_schedule_runs (...)`。 |
| 修改 | `apps/api/package.json` | `botmux/package.json` | 补齐 `croner` 依赖（用于标准 5 段 Cron + IANA 时区下一次触发计算）。 |
| 修改 | `apps/api/src/modules/agents/services/agent-schedules.service.ts` | `references/buzz-app/src/bundled/workflows/cronExpression.ts` | 1. 新增 `computeNextRunAt({ scheduleKind, intervalSec, cronExpr, timezone, runAt })`；<br>2. 校验 `intervalSec >= minIntervalSec`、Cron 合法性、`expiresAt` 自动停用；<br>3. 每次触发写入 `agent_schedule_runs`，turn 结算后回填 `status / messageId / finishedAt / error`；<br>4. 新增 `listAgentSchedules(agentId)`、`listScheduleRuns(scheduleId, limit)`；<br>5. 变更时通过 `BroadcastService` 广播 `schedule.updated` / `schedule.deleted`。 |
| 修改 | `apps/api/src/modules/agents/services/turn-settlement.service.ts` | — | 当 `adapterMeta.scheduleRunId` 存在时，在 turn 结算（completed / failed / timeout）同步更新 `agent_schedule_runs` 终态与 `messageId`。 |
| 修改 | `apps/api/src/modules/agents/agents.controller.ts` | — | 新增人类端端点：<br>- `GET /api/agents/:agentId/schedules`<br>- `GET/POST /api/channels/:channelId/schedules`<br>- `PATCH/DELETE /api/schedules/:id`<br>- `POST /api/schedules/:id/run`<br>- `GET /api/schedules/:id/runs` |
| 修改 | `apps/api/src/modules/bot-api/bot-api.controller.ts` | — | `POST/PATCH /api/bot/schedules` 透传 `title / scheduleKind / cronExpr / timezone / runAt / expiresAt`。 |
| 修改 | `packages/chat-client/src/types.ts` | — | 新增 `AgentSchedule`、`AgentScheduleRun` 类型，并在 `ServerWsEvent` 联合类型中增加 `schedule.updated` / `schedule.deleted`。 |
| 修改 | `packages/chat-client/src/client.ts` | — | 新增人类端 SDK 方法：`listChannelSchedules`、`listAgentSchedules`、`createChannelSchedule`、`updateSchedule`、`deleteSchedule`、`runScheduleNow`、`listScheduleRuns`。 |
| 新增 | `apps/api/src/modules/agents/services/agent-schedules.service.spec.ts` | — | 覆盖 `interval / cron / once` 计算、时区切换、最小 60s 校验、`expiresAt` / `maxRuns` 自动停用、防重入、连续失败 3 次熔断。 |

---

## Milestone 2：移植 Buzz 定时频率与 Cron 配置组件（Web）

### 文件级改动清单

| 操作 | 目标文件 | 参考 Buzz 源文件 | 具体改动 |
|---|---|---|---|
| 新增 | `apps/web/src/features/schedules/schedule-expression.ts` | `references/buzz-app/src/bundled/workflows/workflowSchedule.ts`<br>`references/buzz-app/src/bundled/workflows/cronExpression.ts`<br>`references/buzz-app/src/bundled/workflows/workflowDuration.ts` | 移植纯逻辑：预设频率（`every_15_minutes / every_30_minutes / hourly / daily / weekly / monthly / custom_interval / custom_cron`）与 `AgentSchedule` 字段互转、中文/英文可读摘要（如「每周一、三 09:00」）、Cron 校验与未来 3 次触发时间预览。 |
| 新增 | `apps/web/src/features/schedules/schedule-expression.test.ts` | `references/buzz-app/src/bundled/workflows/workflowSchedule.test.mjs`<br>`references/buzz-app/src/bundled/workflows/cronExpression.test.mjs` | 移植并补充 Vitest 单测：全部频率往返转换、非法 Cron 拦截、`<60s` 拦截、未来触发时间预览。 |
| 新增 | `apps/web/src/features/schedules/CronExpressionInput.tsx` | `references/buzz-app/src/bundled/workflows/CronExpressionInput.tsx` | 移植 5 段 Cron 输入框，适配 `apps/web/src/design-system/ui/{Field,Input}`，实时展示字段说明与下次执行时间。 |
| 新增 | `apps/web/src/features/schedules/ScheduleFields.tsx` | `references/buzz-app/src/bundled/workflows/WorkflowScheduleFields.tsx` | 移植频率配置表单（预设下拉、时间选择、星期 7 按钮组、月日下拉、自定义间隔、Cron 输入、`silent` 开关、`maxRuns` 预算上限），适配 `design-system/ui/{RadioGroup,Select,Field,Input,SwitchPreferenceRow}`。 |
| 新增 | `apps/web/src/features/schedules/ScheduleEditorDialog.tsx` | `references/buzz-app/src/bundled/workflows/WorkflowForm.tsx` | 新建 / 编辑定时任务弹窗（复用 `design-system/ui/Dialog`）：选择目标 Bot、目标频道/话题、标题、Prompt、`ScheduleFields`，提交调用 `client.createChannelSchedule` / `client.updateSchedule`。 |
| 新增 | `apps/web/src/features/schedules/Schedules.module.css` | `references/buzz-app/src/bundled/watching/AttentionPage.css`<br>`references/buzz-app/src/bundled/workflows/workflows.css` | 统一卡片列表、状态徽标、星期胶囊、运行历史时间线样式（全部使用现有 `--surface-* / --text-* / --border-*` tokens）。 |

---

## Milestone 3：移植 Buzz `Agent Attention` 面板（Agent 维度）

### 文件级改动清单

| 操作 | 目标文件 | 参考 Buzz 源文件 | 具体改动 |
|---|---|---|---|
| 新增 | `apps/web/src/features/schedules/ScheduleStatusBadge.tsx` | `references/buzz-app/src/bundled/watching/AttentionStatus.tsx` | 状态徽标：`Active`（运行中）、`Paused`（已暂停）、`Failing`（连续失败熔断）、`Completed`（已达 `maxRuns` / `expiresAt`）。 |
| 新增 | `apps/web/src/features/schedules/ScheduleRow.tsx` | `references/buzz-app/src/bundled/watching/WatchRow.tsx` | 单条定时任务卡片：标题 + Prompt 摘要 + 目标频道/话题跳转按钮 + 自然语言频率与下次执行倒计时 + 预算计数（`runCount / maxRuns`）+ `Switch` 启停开关 + 菜单（立即运行 / 编辑 / 查看历史 / 删除 `AlertDialog`）。 |
| 新增 | `apps/web/src/features/schedules/ScheduleRunsList.tsx` | `references/buzz-app/src/bundled/workflows/WorkflowRuns.tsx`<br>`references/buzz-app/src/bundled/watching/Activity.tsx` | 展开/抽屉展示最近 20 条 `AgentScheduleRun`（时间、状态、耗时、报错原因、点击直达对应消息）。 |
| 新增 | `apps/web/src/features/schedules/AgentSchedulesTab.tsx` | `references/buzz-app/src/bundled/watching/Tab.tsx`<br>`references/buzz-app/src/bundled/watching/AttentionEmptyState.tsx` | Agent 维度的定时任务面板：按启用/已停用分组渲染 `ScheduleRow`，空态展示自然语言示例与「新建定时任务」按钮，响应 `schedule.updated` 实时更新。 |
| 修改 | `apps/web/src/features/agent-profile/AgentProfilePanel.tsx` | `references/buzz-app/src/bundled/watching/index.tsx` | 在 Agent Profile 面板中挂载 `Schedules` Tab（传入当前 `agentId`、可选频道列表、跳转频道/消息回调）。 |

---

## Milestone 4：频道内定时任务抽屉 & CLI 参数升级

### 文件级改动清单

| 操作 | 目标文件 | 参考 Buzz 源文件 | 具体改动 |
|---|---|---|---|
| 新增 | `apps/web/src/features/channel-navigation/ChannelSchedules.tsx` | `references/buzz-app/src/bundled/workflows/WorkflowChannel.tsx`（并对齐同目录 `ChannelPins.tsx`） | 导出 `ChannelSchedulesButton`（顶栏入口 + 活跃数角标）与 `ChannelSchedulesPanel`（右侧面板列出当前频道所有 Bot 的定时任务，复用 `ScheduleRow` / `ScheduleEditorDialog` / `ScheduleRunsList`）。 |
| 修改 | `apps/web/src/App.tsx` | — | 1. 在频道顶栏（`ChannelPinsButton` 旁）挂载 `ChannelSchedulesButton`；<br>2. 在右侧面板区（`ChannelPinsPanel` 旁）挂载 `ChannelSchedulesPanel`；<br>3. 在 WS 事件处理分支中监听 `schedule.updated` / `schedule.deleted` 并通知面板刷新。 |
| 修改 | `apps/cli/src/index.ts` | `botmux/src/cli/schedule-help.ts` | `bub schedule add` 新增 `--cron "<5-field>"`、`--at "<ISO|duration>"`、`--tz <IANA>`、`--title "<title>"`、`--expires-at <ISO>`。 |
| 修改 | `apps/cli/src/daemon.ts` | — | `handleSchedule` 透传 `title / scheduleKind / cronExpr / timezone / runAt / expiresAt` 至 `sdk.createBotSchedule`。 |
| 修改 | `packages/bot-adapters/src/runtimes/cli/attachments.ts` | — | 更新 `proactivePostInstructions`，补充 `--cron` / `--at` / `--title` 示例。 |

---

## Milestone 5：Mobile 对齐 & 全链路 E2E 验收

### 文件级改动清单

| 操作 | 目标文件 | 参考源 | 具体改动 |
|---|---|---|---|
| 新增 | `apps/mobile/src/components/ChannelSchedulesSheet.tsx` | `apps/mobile/src/components/BuzzBottomSheet.tsx`<br>`apps/web/src/features/schedules/ScheduleRow.tsx` | 移动端定时任务列表 BottomSheet：展示任务卡片、状态、下次执行时间，支持一键暂停/恢复、立即运行、删除。 |
| 修改 | `apps/mobile/src/components/ChannelSettings.tsx` | — | 在频道设置页增加「定时任务」入口行（显示活跃数，点击拉起 `ChannelSchedulesSheet`）。 |
| 修改 | `apps/mobile/src/services/api.ts`（或对应 chat-client 封装） | `packages/chat-client/src/client.ts` | 接入 `listChannelSchedules / updateSchedule / deleteSchedule / runScheduleNow`。 |
| 新增 | `tests/e2e/bubai-schedules-ui.e2e.test.ts` | `references/buzz-app/src/bundled/watching/Tab.test.tsx`<br>`references/buzz-app/src/bundled/workflows/WorkflowScheduleFields.test.tsx` | Playwright E2E：验证在 `AgentProfilePanel` 和 `ChannelSchedulesPanel` 新建（每日 09:00 & 自定义 Cron）、暂停、恢复、立即触发、查看 `ScheduleRunsList` 并跳转消息、删除。 |
| 修改 | `tests/e2e/bubai-schedule-summary.e2e.test.ts` | — | 补充 `--cron` 创建、WS `schedule.updated` 实时推送与 `AgentScheduleRun` 落库断言。 |
