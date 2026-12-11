# RFC: 对话流进 Bot 上下文与 Bot 出站消息架构升级（v2）

- **状态**: Implementing
- **分支 / 隔离工作树**: `feat/bot-context-outbound-v2`
- **参考调研**: Orca (`stablyai/orca`) + Botmux (`deepcoldy/botmux`)
- **覆盖包**: `packages/db`, `packages/chat-client`, `packages/bot-adapters`, `apps/api`, `apps/cli`

---

## 1. 背景与核心问题

线上多 Agent + 附件协作暴露出以下 5 个底层结构性缺陷（非单点 `if` 补丁可解决）：
1. **单轮临时附件即用即毁**：Gateway 为每轮创建 `/tmp/bub-turn-*`，turn 结束后立刻 `rm -rf`，导致 Bot 下一轮无法读取刚收到或刚发出的图片（`file does not exist`）。
2. **历史附件无按需拉取通道**：历史消息附件只拼成纯文本 URL，既不落盘也不提供 `bub chat read <messageId>` 鉴权拉取；`TurnContextBuilderService` 仅对纯 `@bot`（`bareMention`）+ 同人上一条继承附件，忽略了带文字追问、引用回复（`replyToId`）、Thread 根图及上一条 Bot 产出的图。
3. **增量游标错位与脏历史污染**：`DirectSession` 仅保存 `triggerMessage.id`（用户消息 ID），续轮反复把 **Bot 自己刚发出的上一条回复**再次灌回 `[近期会话历史]`；同时 `timeout` / `dispatch_failed` / `interrupted` 占位消息与过程消息混入历史流。
4. **过程文字（Commentary）与正式答复（Final Prose）混杂**：多步骤工具调用或委派之间的过渡说明被拼入最终消息正文，既造成臃肿大卡片，又污染后续上下文。
5. **显式发送（`bub chat post`）与回合自动结算缺少统一发布围栏**：无 `--kind progress|auxiliary|final` 语义分流，也无跨路径 `TurnSendLedger` 幂等围栏，容易产生重复最终回复或进度噪音进入历史。

---

## 2. 架构契约

### 2.1 Pillar A：对话流 → Bot 上下文与持久附件（Inbound Context v2）

#### A1. 服务端结构化历史与引用上下文（`apps/api` + `packages/chat-client`）
1. **`BotTurnRequestedEvent` 与附件归属扩展（向后兼容，不改动 DB `MessageAttachment`）**：
   - 保持 `packages/db` 与 `packages/chat-client` 的基础 `MessageAttachment` 结构不变，新增 `BotTurnAttachment = MessageAttachment & { sourceMessageId?: string; sourceIndex?: number }` 用于 `BotTurnRequestedEvent['triggerMessage']['attachments']` 与 `BotTurnReplyTo['attachments']`；
   - `triggerMessage.createdAt?: number`（由 `TurnDispatchService` 以毫秒时间戳填充，覆盖 dispatch 与 retry 链路）；
   - `triggerMessage.replyTo?: { id: string; sender: string; senderId?: string; role: 'human' | 'agent'; content: string; createdAt?: number; attachments?: BotTurnAttachment[] }`（`replyTo.attachments` 每项标注 `sourceMessageId: replyToRow.id` 与 `sourceIndex`）；
   - `history` 单项扩展：
     ```ts
     export interface BotTurnHistoryItem {
       id?: string;
       sender: string;
       senderId?: string;
       role: 'human' | 'agent';
       content: string;
       createdAt?: number;
       replyToId?: string | null;
       messageKind?: 'final' | 'auxiliary' | 'progress';
       attachments?: Array<{ id: string; name: string; mimeType: string; size: number; url: string; sourceMessageId?: string }>;
     }
     ```
2. **Conversation-Only 历史投影**（`TurnContextBuilderService`）：
   - 过滤无对话价值的系统/运行态噪音：
     - `adapterMeta.messageKind === 'progress'` 的旧版纯进度消息不进入历史（纵深防御）；
     - 无实质内容的异常/占位消息（`card.status` 为 `timeout` / `dispatch_failed` / `interrupted` 且正文仅为默认兜底错误，如 `等待回复超时`、`本地 CLI 进程因重启已中断`、`Turn timed out...`）不进入历史；
     - `card.status === 'running'` 仅保留轻量 `[正在处理「...」，尚未完成]` hint（不带脏内容）。
   - 保留结构化 `attachments` 元数据及 `id`，不再把裸 `/api/uploads/...` URL 拼进 `content` 干扰正文（文本中保留简洁 `[附件: name (mimeType)]` 提示或由 CLI 渲染层统一渲染）。
3. **引用回复（`replyToId`）与按真实归属去重合并附件**：
   - 若 `saved.replyToId` 指向同频道未删除消息，填充 `triggerMessage.replyTo`（含 `createdAt` 与带 `sourceMessageId: replyToRow.id` 的 `attachments`）；
   - `mergeContextAttachments` 按真实归属分组 `priorityGroups: Array<{ sourceMessageId: string; attachments: MessageAttachment[] }>`（当前消息 `saved.id` → `replyToRow.id` → `bareMention` 继承 `request.id` → 桥接 `contextAttachmentMessageIds` 各源消息 `row.id`，上限 `MAX_TRIGGER_ATTACHMENTS = 8`，按 `att.id || att.url` 去重），合并输出的每项均携带真实 `sourceMessageId`，并继续保留 `attachmentSourceId` 兼容旧端。
   - 占位卡全生命周期保留 `attachmentSourceId`（`packages/db/src/types.ts` `MessageCardData.attachmentSourceId?: string`，同步覆盖 `turn-dispatch` / `turn-retry` / `turn-settlement` / `bot-messages`）。
4. **只读 Bot API & 附件鉴权闭环**：
   - 新增 `GET /api/bot/messages/:messageId`（`BotApiController` + `BotMessagesService`）：校验 `botAuth` 与 `isBotChannelMember(msg.channelId, botId)`，返回单条消息全文、发送者、`threadId`、`replyToId`、`card` 摘要与 `attachments`。
   - 增强 `GET /api/bot/channels/:channelId/messages`：支持 `scope=current|ambient|channel`、`threadId`、`before`、`limit`，过滤纯 `progress` 与空运行态占位卡，返回结构化对话列表。
   - `TurnUploadAuthGuard`：
     - 放行条件 1（真实归属直放）：`X-Bubai-Turn` 活跃且 `X-Bubai-Source: <ownerMessageId>`（含 `<replyTo.id>` 或按需读取的 `<historyMessageId>`）指向同频道未删除消息且文件名精确匹配该消息附件（由 `matchesFile(source)` 直接命中）；严格校验 `source.channelId === turn.channelId`、`deletedAt === null` 与 `upload.organizationId === org`，跨频道/软删/跨组织/无关文件名一律 **HTTP 403**；
     - 放行条件 2（兼容旧端回退）：旧客户端仍以 `X-Bubai-Source: <triggerMessage.id>` 请求时，继续支持 `turn.attachmentSourceId`、`source.replyToId` 及 `contextAttachmentMessageIds`（同频道同线程未删除）的兼容回退。

#### A2. Gateway 持久本地附件桶与按归属零重复落盘（`packages/bot-adapters`）
1. 路径布局：`<stateDir>/attachments/<channelId>/<ownerMessageId>/<ownerIndex>/<safeName>`（v2.2 起升级为子目录布局，使 `path.basename(localPath)` 天然等于原始文件名、彻底消除 `0-` 前缀泄露；同时保留对旧版 `<ownerIndex>-<safeName>` 的只读缓存兼容；当未提供 `stateDir` 时回退临时目录 `<root>/<index>/<safeName>`）。
2. **真实归属落盘与零重复下载**：
   - `withTurnFiles` 下载 `event.triggerMessage.attachments` 时，按真实归属 `ownerMessageId = item.sourceMessageId || event.triggerMessage.id` 落盘，且请求头 `X-Bubai-Source` 传 `ownerMessageId`；
   - 若 `ownerMessageId === event.triggerMessage.replyTo?.id` 且存在 `replyTo.attachments`，优先取该附件在 `replyTo.attachments` 中的原始索引（按 `id || url` 匹配，兜底按 per-source 计数器）；其他源按 per-source 计数器从 0 编号；
   - 效果：已持久化的 `replyTo` 附件直接命中复用（0 重复下载），绝不在 `attachments/<channelId>/<triggerMessage.id>/` 下产生重复脏文件；冷缓存时直接落盘到正确的 `<replyTo.id>/` 目录。
3. **生命周期**：
   - 入站附件原子写入持久桶（若目标文件已存在且大小一致则直接复用），turn 结束后**绝不删除**；
   - Bot 本轮产出上传成功后（`uploadArtifacts`），同步将产物复制到 `<stateDir>/attachments/<channelId>/<replyMessageId>/`；
   - 仅清理单轮临时输出目录 `files.output`；
   - 启动时非阻塞运行 `pruneAttachmentStore(stateDir, maxAgeMs = 14 天)`，按目录 `mtime` 回收超龄目录（包括 `attachments/_delegate/<turnId>/`）。

#### A3. 差集增量游标、24KB 历史预算与不可信数据围栏（`packages/bot-adapters`）
1. `SessionBindingEntry` 升级：
   ```ts
   export interface SessionBindingEntry {
     session: string;
     revision?: string;
     lastMessageId?: string;
     seenMessageIds?: string[]; // 有界保留最近 256 条本原生会话已消费/已发布消息 ID
   }
   ```
2. **差集过滤增量游标（并发多 Bot 乱序完成不吞消息）**：
   - 先过滤 `messageKind !== 'progress'` 得 `allEligibleHistory`，并提取全部可见消息 ID `eligibleHistoryIds`；
   - `resume === true` 且 `seenMessageIds` 非空时：构造 `seenSet`（合并 `seenMessageIds` 与 `lastSeenMessageId`），**仅按差集过滤** `allEligibleHistory.filter((item) => !(item.id && seenSet.has(item.id)))`——不再按 `latestSeenIdx + 1` 一刀切，避免先创建占位卡、后结算完成的并发 Bot 回复被裁掉；
   - 仅当 `seenMessageIds` 为空且存在旧版 `lastSeenMessageId` 时，回退 `slice(latestSeenIdx + 1)` 兼容历史 v1 session 文件；
   - 回合结束写入 `sessions.set` / `sessions.recordSeen` 时记录 `eligibleHistoryIds`（预算裁剪前的全部可见消息 ID）+ `triggerMessage.id` + `ledgerPostedIds` + `finalId`，保证被预算裁掉的旧消息不会在下一轮反复冒出，而之前运行中（无 `id`）的并发 Bot 完成后在下一轮被准确注入。
3. **24KB UTF-8 字节预算、`createdAt` 与防逃逸数据围栏**：
   - 默认单条历史正文上限 `MAX_HISTORY_ITEM_CONTENT_CHARS = 4_000`，超出时截断并附 `… [已截断，完整内容请运行 bub chat read <id> --json]`（无 `id` 时附 `… [已截断]`）；
   - 默认 `<quoted_channel_history>` 总大小按 UTF-8 字节严格受 `HISTORY_MAX_BYTES = 24 * 1024`（24KB）预算约束，采用从新到旧保留策略（最终按从旧到新输出，至少保留最新 1 条必要时按 UTF-8 字节二分截断其正文且不拆断 UTF-16 代理对）；若有较早条目被省略，在围栏前提示省略条数并引导 `bub chat history`；
   - `serializedHistory` 保留 ISO-8601 `createdAt`，附件未命中 `stateDir` 缓存且属于 `replyTo` 或匹配 `sourceMessageId` 时回退填入本轮 `inputPathByAttKey`；
   - 触发消息头携带 `id` 与 ISO-8601 `time`（`用户 <sender> 发送了消息 (id=<id>, time=<iso>)：`），且正文尾部**只附加触发消息自身或非 `replyTo` 继承的附件**（过滤 `sourceMessageId === replyTo.id` 或旧数据命中 `replyTo.attachments` 的项），杜绝同一张被引用图重复贴出；
   - `replyToBlock` 在历史预算裁剪**之后**生成：
     - 若 `replyTo.id` 已出现在最终 `serializedHistory` 中：只输出 1 行轻指针引用上方历史条目，不再重复粘贴正文与附件；
     - 若 `replyTo.id` 不在最终 `serializedHistory` 中：将其结构化 JSON（含 `id`/`sender`/`role`/`createdAt`/截断后 `content`/`attachments` 本地路径或 `readHint`）包裹在不可信数据围栏 `<quoted_reply>...</quoted_reply>` 内；
   - `<quoted_channel_history>` 与 `<quoted_reply>` 内所有 JSON 字符串统一执行 `</` → `<\/` 转义，防止不可信正文注入闭合标签逃逸围栏。

#### A4. 可选上下文审计轨迹（零默认开销）
- 当设置 `BUBAI_CONTEXT_TRACE_FILE=<path>` 或 `BUBAI_CONTEXT_TRACE_DIR=<dir>` 时，Direct provider 每轮追加写入一行脱敏 NDJSON 审计记录（不含任何 token/secret），记录：
  - `ts`, `botId`, `botName`, `cliId`, `channelId`, `threadId`, `turnId`, `triggerMessageId`, `replyTargetMessageId`
  - `resume`, `sessionId`, `lastSeenMessageId`, `seenMessageIdsCount`
  - `rawHistoryCount`, `injectedHistoryCount`, `injectedHistory`（含可选 `createdAt`）, `historyChars`, `historyTruncatedCount`, `replyToInHistory`, `replyTo`, `triggerAttachments`, `localInputPaths`
  - `prompt`, `outboundMode`, `suppressedByLedger`, `ledgerKind`, `finalContent`, `uploadedAttachments`, `persistedOutputPaths`

---

### 2.2 Pillar B：Bot 出站消息与发布围栏（Outbound Messaging v2）

#### B1. Commentary 与 Final Prose 严格分离
- 借鉴 Orca `structuredAgentSessionTurnReply`：工具调用（tool call / command execution / file change）之前的过渡文字仅进入可折叠进度轨（`narrative`），**不拼入最终对外发布的 `content`**；只保留最后一个工具调用之后的正式答复（若无工具调用或工具后无文本，则回退最后一段有效正文）。
- 覆盖 `antigravity.ts`、`codex.ts`、`codex-app.ts`、`claude.ts` 与 `execute.ts`，并固化单测。

#### B2. CLI 聊天读取与显式发布命令（`apps/cli` + `packages/chat-client`）
1. **`bub chat history [--limit N] [--scope current|ambient|channel] [--before <id>] [--json]`**：
   - 通过 daemon IPC（验证 `BUBAI_POST_TOKEN`）查询当前会话所在频道/话题的洁净对话历史。
2. **`bub chat read <messageId> [--json]`**：
   - 通过 daemon IPC 拉取同频道任意可见消息的全文，并自动鉴权下载其全部附件到 `<stateDir>/attachments/<channelId>/<messageId>/`，返回 `{ message, localAttachments: [{ id, name, mimeType, localPath }] }`。
3. **`bub chat post --text "<msg>" [--file <path>...] [--kind progress|auxiliary|final] [--top-level] [--reply-to <messageId>] [--stdin] [--json]`**：
   - `--kind progress`：**严禁发独立聊天气泡**（不调用 `sdk.sendBotMessage`，携带 `--file` 或 `--top-level` 时明确报错并引导改用 `--kind auxiliary`）；通过 `bridge.reportExplicitProgress(turnId, text)` 合并写入当前 Turn 占位卡的进度轨（保留活跃工具步骤，追加 `kind: 'phase'` 的 narrative 与 step，刷新 `activeLabel` 与 `idleGuard.touch()`；当 turn 不在本地活跃表时回退调用 `sdk.sendBotProgress(..., { merge: true })`，服务端 `BotTurnUpdatesService` 使用 `mergeProgressSnapshots` 合并而非覆盖已有步骤，对 404/409 温和降级，401/403/5xx 正常抛错），同时写入 `TurnSendLedger`（`inPlace: true`），响应返回 `{ ok: true, kind: 'progress', inPlace: true, deliveredVia: 'progress_track', messageId: claims.turnId }`；服务端 `ConversationHistoryPolicy` 仍保留对旧版 `messageKind === 'progress'` 消息的过滤作纵深防御；
   - `--kind auxiliary`（默认）：独立补充消息（进入历史、不占 final 围栏、`deliveredVia: 'message'`）；
   - `--kind final`：通过 **`TurnSendLedger`**（`<stateDir>/turn-send-ledger/<turnId>.json`）落盘幂等围栏，直接原地结算当前 turn 占位卡（或发布为本轮唯一最终答复），记录 `finalMessageId` 与 `fingerprint`：
     - 同 turn 重复调用 `--kind final` 幂等返回已有 `messageId`（`replayed: true`），绝不双发；
     - 回合结束时，Gateway/Direct provider 命中 `TurnSendLedger.hasFinal(turnId)` 则自动静默收口（返回空/静默状态且不再发第二条消息），同时将 `finalMessageId` 写入该 session 的 `seenMessageIds`。
4. **运行时配置 `responseStyle` / `delegateVisibility` 与 `bub agent delegate` 静默默认 + 产物持久化**：
   - 全链路（`chat-client` / `bot-adapters` `options.ts` + `runtime-schema.ts` / `apps/api` `UpdateAgentRuntimeSchema` / `apps/cli` `direct-preset` + `desktop` + `index` + `daemon`）对所有 CLI 开放两项通用运行时配置：
     - `responseStyle?: 'concise' | 'balanced' | 'detailed'`（默认 `'balanced'`）：在 `provider.ts` `directInstructions` 中注入 `[回复风格]` 指令并参与 `revision` 计算，支持热更新即时生效（`concise` 明确强调不减思考深度，日常结论先行 5~8 行内，仅按需或遇重大分歧/复盘时详述）；
     - `delegateVisibility?: 'progress-only' | 'thread'`（默认 `'progress-only'`）：控制 `bub agent delegate` 的默认对话流可见性。
   - `bub agent delegate` 新增 `--mirror`（强制镜像到 Thread）与 `--copy-outputs`（显式允许拷入父 `$BUBAI_OUTPUT_DIR`）；可见性解析优先级：`--silent` → `'progress-only'`；`--mirror` → `'thread'`；其次父 Agent `runtime.delegateVisibility`；缺省 `'progress-only'`（默认静默不污染对话流，仅冒泡父进度卡）。
   - 每次委派均落盘紧凑执行记录至 `<stateDir>/delegate-runs/<subId>.json`，并将子产物持久化至 `<stateDir>/delegate-outputs/<subId>/`（默认不再盲拷进父 `$BUBAI_OUTPUT_DIR`，除非显式传 `--copy-outputs` 或 `--output-dir <dir>`），返回清晰路径由父 Bot 自主决策；daemon 启动及后台定时器自动执行 `pruneDelegateArtifacts`（14 天 TTL + 条数上限）防止堆积。

---

## 2.5 v2.1 修订要点汇总

1. **[P0-1] 附件类型隔离与引用防重**：`BotTurnAttachment` 与 DB `MessageAttachment` 解耦；`replyTo` 与 `triggerMessage` 透传 `createdAt`；按真实 `sourceMessageId` / `sourceIndex` 归属落盘与复用；历史内引用输出单行轻指针，历史外引用纳入 `<quoted_reply>` 不可信围栏并转义 `</`。
2. **[P0-2] `--kind progress` 原地进度轨**：彻底禁止生成独立聊天气泡；拒绝 `--file` 与 `--top-level`；支持 `inPlace: true` 回执与 Ledger 标记，并提供服务端 `mergeProgressSnapshots` 合并保底不覆盖活跃工具步骤。
3. **[P1-1] 差集增量游标**：`MAX_SEEN_MESSAGE_IDS = 256`，`resume` 阶段按 `seenSet` 差集过滤，并发乱序完成的同行 Bot 回复 100% 送达且 0 自回声。
4. **[P1-2] 24KB UTF-8 预算与单条截断**：`HISTORY_MAX_BYTES = 24 * 1024` 严格按 UTF-8 字节计数，单条超 4000 字符截断并引导 `bub chat read <id> --json`。
5. **[P1-3] `responseStyle` / `delegateVisibility` 与委派静默默认**：所有 CLI 支持运行时配置与热更新；`bub agent delegate` 默认 `progress-only` 静默冒泡进度卡，新增 `--mirror` / `--copy-outputs`，落盘 `delegate-runs/<subId>.json` 与 `delegate-outputs/<subId>/` 并定时清理。

---

## 3. v2.2 上下文与出站收口升级（对齐 Botmux + Orca 范式）

围绕实测中暴露的出站死链、`0-` 前缀泄露、Thread 与主频道双向可发现性、并发慢任务滑窗/时间线倒置、裸 `@mention` 附件双写与单轮防重并发边界，v2.2 落盘以下 5 项收口：

1. **[P0-1] 出站死链重写 + 消除 `0-` 前缀泄露 + 无冲突指引**：
   - `rewriteInlineMarkdownImageUrls` 在保留 `![alt](target)` 图片匹配（`byLocalPath → byNameExact → byNameLower`）基础上，新增普通 Markdown 链接 `[label](target)` 重写：对全部上传产物（不限 `image/*`）注册规范化路径、`/private` 双向变体与 `realpathSync` 变体，仅当目标**精确匹配**本次上传产物本地路径时重写为服务端上传 URL，绝不误伤工作区代码链接；
   - 持久附件桶升级为 `<stateDir>/attachments/<channelId>/<messageId>/<index>/<safeName>`，并在 `resolveCachedAttachmentPaths` 与 `downloadSingleAttachmentAtomic` 保留旧版 `<index>-<safeName>` 只读回退，统一缓存命中判据为 `attachment.size > 0 && existing.size === attachment.size`，`pruneAttachmentStore` 扫描 `<msgId>` 下 1 层 `<index>/` 子目录计算最新 `mtimeMs`；`withTurnFiles` 优先读取 `item.sourceIndex` 并回退查 `replyTo.attachments` / `event.history` 原始下标，消除非 `replyTo` 继承附件索引漂移；
   - `attachmentInstructions` + `proactivePostInstructions` 重构为清晰无冲突的分条指引：严禁聊天正文输出 `file:///` / `$BUBAI_OUTPUT_DIR` / 本地缓存路径，说明 `bub chat history` 各 scope 与 `--thread <id>` 语义，统一 `bub chat read <messageId> --json` 写法，消除 `--kind progress` 禁用与介绍的矛盾。
2. **[P0-2] Thread ↔ 主频道双向轻量可发现性 + 根图预拉（严格遵循 Botmux Scope 隔离）**：
   - 保持主频道与 Thread 严格隔离（不向 Thread 灌入分叉后主频道正文，也不向主频道灌入 Thread 正文）；
   - `TurnContextBuilderService.loadRawHistory` 在 Thread 内拉取 `threadAncestorHistoryLimit * 2 + 1` 条祖先并过滤噪音后计算 `omittedAncestorCount`，用轻量 `prisma.message.count` 统计分叉后主频道新增消息数 `postForkMainCount`，为各段标注 `scope: 'ancestor' | 'thread_root' | 'thread_reply'`，并将 `threadRootRow.attachments` 以最低优先级纳入 `priorityGroups` 预拉取；
   - 主频道历史通过 1 次 `groupBy`（或回退 `findMany`）批量统计未删除子回复数，仅 `> 0` 时附带 `threadReplyCount`；
   - `bub chat history` 新增 `--thread <threadId>` 选项（默认 `scope=current`）；`provider.ts` 在 Thread 存在非零 `postForkMainCount` / `omittedAncestorCount` 时于 `<quoted_channel_history>` 前输出 1 行轻量提示；
   - 替换 `prisma.user.findMany()` 全表扫描为按涉及 `userIds` 定向查询；`replyToRow.card?.status === 'running'` 使用 `ConversationHistoryPolicy.formatInFlightHint(...)` 替代空字符串。
3. **[P0-3] 并发慢任务滑窗防丢 + `effectiveSourceTime` 因果排序 + 排队刷新修复**：
   - `loadRawHistory` 主窗口扩为 `contextLimit * 2 + 1`，当命中窗口上限时补充查询同频道/同线程内 `createdAt < oldestWindowCreatedAt` 且 `updatedAt >= oldestWindowCreatedAt` 的近期已结算 Agent 回复，合并去重后过滤噪音并按 `effectiveTime = Math.max(createdAt, completedAt)` 保留最近 `contextLimit` 条并升序输出（保持 `ancestors → origin → threadRoot → threadReplies` 大段顺序不变）；
   - in-flight 占位项统一使用 `triggerId = row.card?.triggerMessageId ?? row.agentRequestId` 并输出 `status: 'running'`、`triggerMessageId`、`createdAt`；慢结算 Agent 消息（`completedAt > createdAt + 1000`）附带 `completedAt` 与可选 `triggerMessageId`；
   - `BotTurnUpdatesService.getTurnHistory` 使用 `excludeMessageId: row.card?.triggerMessageId ?? row.agentRequestId ?? undefined` 修复 Thread 与裸 `@mention` 排队刷新错位。
4. **[P1-1 & P1-3] 消除裸 `@mention` 附件双写 + 3 处边界修复 + Prompt 结构化收口**：
   - `bareMention` 增加 `!replyToRow` 约束、跳过 `isConversationNoiseRow` / `progress` / `running` 行、Thread 首条回退 `threadRootRow`，并增加 `5 * 60_000` ms 时间窗约束；`mergeContextAttachments` 为合并附件标注真实 `sourceIndex`；`TurnDispatchService` 填充 `triggerMessage.senderRole` 与 `historyMeta`；
   - `provider.ts` 将触发附件渲染后移至 `serializedHistory` 与 `replyToBlock` 之后，已出现在历史或 `<quoted_reply>`（含 `localPath`）中的继承附件不再重复输出，剩余附件统一以 `<attachments>` 结构化围栏列出；仅纯 `@mention`（`/^@\S+$/`）触发时附带接续前问提示；`[会话上下文]` 补全当前 Bot 身份并剥离围栏外 `\r\n`；触发消息头输出 `senderRole` + `senderId` + `msg` + `time`；`serializedHistory` 保留 `completedAt` / `triggerMessageId` / `status` / `scope` / `threadReplyCount` 并统一 `readHint` 为 `bub chat read <id> --json`；`context-trace.ts` 对齐字段并移除死枚举 `'explicit_final'`。
5. **[P1-2 & P1-4 & P2] `TurnSendLedger` 并发围栏 + `bub chat read` 频道隔离 + `replyToId` 校验**：
   - `daemon.ts` 为 `--kind final` 增加 per-`turnId` 异步互斥锁；`--kind progress` 在 `turnSendLedger.hasFinal(turnId)` 后直接拒绝；`completeBotTurn` 返回 HTTP 200 且 `settled === false` 带 `message` 时直接复用写入 Ledger 并返回 `replayed: true`，绝不降级 `sendBotMessage` 双发；`--kind final` 的 `adapterMeta` 补齐 `adapter: 'bubai-cli-direct'` 与 `cliId`，并将 `persistedOutputPaths` 写入 `TurnSendLedgerFinalRecord` 供 `gateway.ts` 透出至 `ContextTraceRecord`；
   - `TurnSendLedger.recordPost` 对 `progress` 按 `fingerprint` 去重，不再按 `messageId` 吞掉同 Turn 第 2..N 条进度；
   - `daemon.ts` `handleRead` 强校验 `msg.channelId === claims.channelId`；
   - `BotMessagesService.postMessage` 参照 `MessagesService` 校验 `replyToId` 存在于同频道且未软删除。

---

## 4. 验收标准

1. **自动化单测与类型检查全绿**：覆盖 `TurnContextBuilderService`、`TurnUploadAuthGuard`、`BotMessagesService`、持久附件桶与 14 天 TTL 回收、`DirectSession` 精确增量游标、`Commentary vs Final Prose` 切分、`TurnSendLedger` 幂等防重、`bub chat history / read / post --kind`。
2. **多语言校验门禁**：`pnpm i18n:check` 0 报错（本次为纯协议/CLI/服务端重构，无新增面向用户的 UI 静态文案则标注 `i18n-exempt`；若涉及 UI 提示词则交由 `bubai-team-i18n` 补齐 10 语种）。
3. **真实端到端工作流验收（Todo 项目落地 + 录屏 + 逐轮上下文审计 HTML）**：
   - 在隔离 Preview 环境中挂起多角色本地真实 Bot，跑通一个包含**需求文档/参考图附件 → 多 Agent 协作与 Thread 讨论 → 引用回复（replyTo）→ `bub chat read <msgId>` 按需读历史图 → 显式 `bub chat post --kind progress/final` → 多轮 Resume 迭代**的真实 Todo Web 应用落地流程；
   - 全程录屏（视频文件输出至 `$BUBAI_OUTPUT_DIR`）；
   - 基于 `BUBAI_CONTEXT_TRACE_FILE` 采集的每一轮真实上下文字段，生成独立的交互式 HTML 审计报告（输出至 `$BUBAI_OUTPUT_DIR`），逐轮核验每条断言（PASS/FAIL）。
