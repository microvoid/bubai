# 官方 DeepSeek Provider 默认 Bot 与 Better Auth 可拓展 LLM 网关规划

> **状态**：需求与核心口径已拍板，架构与 Better Auth 插件方案待最终审阅后进入隔离 worktree 分阶段研发
> **范围**：`packages/better-auth-llm-gateway` · `packages/auth` · `packages/db` · `packages/bub-agent` · `packages/bot-adapters` · `packages/chat-client` · `packages/i18n` · `apps/api` · `apps/cli` · `apps/desktop` · `apps/web`

---

## 1. 已拍板核心决策

1. **纯 Token 双窗口配额（不做次数控制）**：按工作区（`organizationId`）计量官方 LLM 的 **小时 + 月** Token 额度（`total_tokens = prompt + completion`），不设请求次数上限；仅保留单工作区并发流上限防瞬时打穿。
2. **全线扩充 Workspace 成员席位（含人类 + 活跃 Agent + 待处理邀请）**：
   - **Free**：`maxMembers` 从 `3 → 10`（覆盖 1~3 人 + 官方默认 Bot + 多机/本地 CLI Bot，无需为官方 Bot 开豁免特例）
   - **Pro**：`maxMembers` 从 `15 → 50`
   - **Ultra**：`maxMembers` 从 `50 → 200`
   - 同步更新 `apps/api/src/modules/quotas/quota-plans.policy.ts`、测试、`apps/web/src/features/home/HomePage.tsx` 及多语言文案。
3. **官方默认 Bot 具备高权限本地执行能力**：默认 `permissionMode: 'workspace-write'`（支持切换 `read-only` / `workspace-write` / `full-access`），内置文件读写搜索、本机命令执行、产物回传与交互确认工具，开箱即可完成真实研发与本机任务（严守零密钥环境变量泄漏与零 OS Keychain 红线）。
4. **CLI 与 Desktop 登录后自动创建并上线**：`bub login`、`bub setup` 与 Desktop 登录后，只要服务端启用官方 Provider 且用户未主动移除，即幂等创建 1 个 `BubAI Official (DeepSeek)` 本地 Pi Bot 并自动拉起/热激活共享 daemon；同机 CLI 与 Desktop 共用 `~/.bubai/config.json` 零重复。
5. **Gateway + 配额收敛为独立可拓展 Better Auth 插件**：新建 `packages/better-auth-llm-gateway`（`@bubai/better-auth-llm-gateway`），对标 `packages/better-auth-bot`，零 NestJS 耦合，可独立测试与复用。

---

## 2. Better Auth 可拓展插件方案（`@bubai/better-auth-llm-gateway`）

### 2.1 包结构与定位（对标 `@bubai/better-auth-bot`）

```text
packages/better-auth-llm-gateway/
├── src/
│   ├── index.ts                 # llmGateway(options) 插件入口（BetterAuthPlugin）
│   ├── types.ts                 # Provider / Principal / QuotaPolicy / QuotaStore / Hooks 契约
│   ├── providers/
│   │   ├── openai-compatible.ts # 通用 OpenAI Chat Completions (SSE + JSON) 适配底座
│   │   └── deepseek.ts          # DeepSeek 预置工厂（逻辑模型别名 + include_usage + 错误映射）
│   ├── stores/
│   │   ├── better-auth-store.ts # 默认零外部依赖实现（基于 Better Auth adapter + plugin.schema）
│   │   └── postgres-store.ts    # PG / PGlite 单语句原子 SQL 实现（零竞态 Reserve/Settle/Refund）
│   ├── streaming.ts             # SSE 逐块透传 + 尾包 usage 提取 + 客户端断连保守估算
│   └── client.ts                # llmGatewayClient() Better Auth Client 插件
└── test/
    ├── gateway.test.ts          # 独立 memoryAdapter 单元测试（不依赖 NestJS）
    └── postgres-store.test.ts   # 真 PGlite 并发预占/回滚/窗口重置集成测试
```

### 2.2 四大可拓展抽象点（接口契约）

```ts
/** 1) 多模型/多上游 Provider 注册表（后续扩 OpenAI / Anthropic / 火山方舟 / OpenRouter 零改核心） */
export interface LlmProviderAdapter {
  id: string; // e.g. 'deepseek'
  models: ReadonlyArray<{
    id: string;                 // 对外逻辑模型名，如 'bubai-default'
    upstreamModel: string;      // 真实上游模型，如 'deepseek-chat'
    displayName?: string;
    contextWindow?: number;
    maxOutputTokens?: number;
    capabilities?: { vision?: boolean; tools?: boolean; reasoning?: boolean };
  }>;
  buildUpstreamRequest(ctx: {
    logicalModel: string;
    upstreamModel: string;
    body: Record<string, unknown>;
    maxOutputTokens?: number;
    signal: AbortSignal;
  }): { url: string; headers: Record<string, string>; body: string };
  extractStreamUsage?(sseDataJson: Record<string, unknown>): TokenUsage | null;
  extractJsonUsage?(responseJson: Record<string, unknown>): TokenUsage | null;
}

/** 2) 可插拔身份与租户解析（默认支持 Better Auth Session/Bearer；宿主可注入 Bot Key + Turn 绑定） */
export interface LlmPrincipal {
  scopeId: string;              // 计费与限流主体（如 organizationId 或 userId）
  scopeKind: 'organization' | 'user';
  actorId: string;              // 发起者（botId 或 userId）
  ownerUserId?: string | null;
  planHint?: string;
  metadata?: Record<string, unknown>;
}
export type PrincipalResolver = (ctx: {
  request: Request;
  headers: Headers;
  authContext: AuthContext;
}) => Promise<LlmPrincipal | null>;

/** 3) 可插拔配额策略 + 存储后端 + Token 计费权重 */
export interface QuotaWindowRule {
  kind: 'hour' | 'month' | string;
  maxTokens: number;            // 纯 Token 上限（不限制请求次数）
  align: 'utc_hour' | 'utc_month' | { rollingSeconds: number };
}
export interface ResolvedLlmQuotaPolicy {
  mode: 'off' | 'shadow' | 'enforce';
  plan: string;                 // 'free' | 'pro' | 'ultra'
  windows: QuotaWindowRule[];
  maxConcurrentStreams?: number;
  maxOutputTokens?: number;
  maxRequestBytes?: number;
}
export interface QuotaStore {
  reserve(input: ReserveInput): Promise<ReserveResult>;   // 原子校验多窗口 + 预占 estimatedTokens
  settle(input: SettleInput): Promise<void>;              // 释预占 + 落真实 prompt/completion/total
  refund(input: RefundInput): Promise<void>;              // 上游 5xx 零输出全额退回预占
  getUsage(scopeId: string, windows: QuotaWindowRule[], now?: Date): Promise<WindowUsageSnapshot[]>;
}
export type TokenWeightFn = (usage: TokenUsage, ctx: { providerId: string; model: string }) => number;

/** 4) 生命周期钩子（无侵入接入 Telemetry / 审计 / 熔断） */
export interface LlmGatewayHooks {
  beforeProxy?: (ctx: { principal: LlmPrincipal; model: string; estimatedTokens: number }) => Promise<void> | void;
  onQuotaExceeded?: (ctx: { principal: LlmPrincipal; violation: QuotaViolation; shadow: boolean }) => Promise<void> | void;
  afterSettle?: (ctx: { principal: LlmPrincipal; providerId: string; model: string; usage: TokenUsage; durationMs: number; aborted: boolean }) => Promise<void> | void;
  onUpstreamError?: (ctx: { principal: LlmPrincipal; providerId: string; status?: number; error: string }) => Promise<void> | void;
}
```

### 2.3 插件 Schema、Endpoints 与 `auth.api.*`

- **Better Auth `plugin.schema`**（表名 `llm_usage_bucket`，同步写入 `packages/auth/src/ddl.ts`、`packages/db/prisma/schema.prisma` 与 `packages/db/src/index.ts`）：
  - 主键 `id`（确定性复合键 `${scopeId}:${windowKind}:${windowStartIso}`，单条 `ON CONFLICT (id) DO UPDATE` 即可原子锁行）；
  - 字段：`scope_id text`、`window_kind text`（`'hour' | 'month'`）、`window_start timestamptz`、`prompt_tokens bigint`、`completion_tokens bigint`、`total_tokens bigint`、`reserved_tokens bigint`、`request_count integer`（仅作被动观测，不限流）、`updated_at timestamptz`；
  - 索引：`(scope_id, window_kind, window_start)` 唯一索引 + `(updated_at)` 索引（便于定期清理过期小时桶）。
- **HTTP Endpoints（挂载在 `/api/auth/llm/...`）**：
  - `POST /api/auth/llm/v1/chat/completions`：OpenAI Chat Completions 兼容端点（支持 `stream: true` SSE 与非流式 JSON）；校验通过后走 `reserve → stream proxy → settle/refund`；超限返回 `429` + `Retry-After` + 结构化体：
    ```json
    {
      "error": {
        "code": "WORKSPACE_QUOTA_EXCEEDED",
        "resource": "llm_tokens_hourly",
        "plan": "free",
        "used": 100420,
        "limit": 100000,
        "resetAt": "2026-12-21T05:00:00.000Z",
        "message": "Hourly official AI token quota exceeded"
      }
    }
    ```
  - `GET /api/auth/llm/v1/models`：返回已注册逻辑模型列表与能力（供 CLI/Desktop/第三方校验）。
  - `GET /api/auth/llm/quota`：返回当前主体的小时/月 Token 用量、限额与 `resetAt`。
- **Server-only `auth.api.*` 方法**：
  - `auth.api.getLlmQuota({ query: { scopeId } })`：供 BubAI `WorkspaceQuotaService.getQuotaSnapshot(orgId)` 直接聚合，前端仍统一调 `GET /api/workspaces/quota` 获取全量工作区配额。
  - `auth.api.listLlmModels()`：供 `HealthService.getInstance()` 填充 `/api/instance` 的 `officialLlm` 能力块。

### 2.4 PG 并发安全 Reserve → Stream → Settle 协议

1. **保守估算预占**：进入上游前按 `estimatedTokens = clamp(ceil(inputChars / 3) + min(requestedMaxTokens, policy.maxOutputTokens), 256, 32768)`；在单个 PG 事务内按固定字典序（先 `'hour'` 后 `'month'`，杜绝交叉死锁）执行原子 `INSERT ... ON CONFLICT (id) DO UPDATE SET reserved_tokens = reserved_tokens + $est WHERE total_tokens + reserved_tokens + $est <= $limit`（`shadow` / `off` 模式跳过 `WHERE` 拦截、仅写日志或记账）。
2. **并发流保护**：进程内（或 Store 层）按 `scopeId` 限制最大同时在途流数（Free `2` / Pro `5` / Ultra `10`），超限时返 `429 LLM_CONCURRENCY_LIMIT`。
3. **真实结算与断流防逃逸**：
   - DeepSeek 请求体自动注入 `stream_options: { include_usage: true }`，流式透传时解析最后一个含 `usage` 的 SSE 帧；
   - `finally` 必然释放 `reserved_tokens` 并累加真实 `prompt_tokens + completion_tokens`（支持 `TokenWeightFn`）；若客户端中途断连且未收到上游 `usage`，按已发送 prompt 估算 + 已输出字符数/3 保守记账；若上游 `5xx`/网络失败且 0 字节输出，全额 `refund` 预占。
   - **异常崩溃兜底**：`reserved_tokens` 附带 `reserved_at`（或单独轻量内存/TTL 回收），若服务意外重启残留陈旧预占（超过单次最大流超时 15 分钟），新事务自动清零陈旧预占避免工作区永久卡死。

### 2.5 BubAI 宿主接入关键改造（已实码核验）

1. **`packages/auth/src/index.ts` 注册插件**：在 `createAuth()` 中可选挂载 `llmGateway({ providers: [deepseekProvider(...)], resolvePrincipal, resolvePolicy, store: createPostgresQuotaStore(prisma), hooks })`；当 `BUBAI_OFFICIAL_LLM_API_KEY` 未配置（Self-Host 默认）时 `enabled: false`，不暴露上游代理。
2. **BubAI 定制 `resolvePrincipal` 防白嫖代理**：
   - 优先校验 `Authorization: Bearer bot_...`（复用 `AuthService.verifyBotRequest` / `botCredentials.verifyBotKey`）→ 查 `AgentProfile` 锁定唯一 `organizationId`（不受人类 Web 切工作区影响）；
   - 同时校验请求头 `X-Bubai-Turn-Id` 必须对应当前 `botId` 在 `async_agent_turns` 中活跃运行中的 Turn（拒绝脱离 BubAI 对话流直连蹭免费 DeepSeek）；
   - `GET /api/auth/llm/quota` 与 `GET /api/auth/llm/v1/models` 放行常规人类 Session / Bearer。
3. **`apps/api/src/auth/better-auth.middleware.ts` 真流式透传改造（关键）**：
   - 现行代码第 236 行 `Buffer.from(await webRes.arrayBuffer())` 会缓冲整个响应体，**必须**对 `text/event-stream` 响应改为 `res.status(webRes.status)` + 写入 headers + `res.flushHeaders()` + `Readable.fromWeb(webRes.body).pipe(res)`；
   - 绑定 `req.on('close', () => abortController.abort())` 传入 `new Request(..., { signal })`，客户端断开瞬间中止上游 DeepSeek 连接并触发 `finally` 结算。
   - 实码确认 `RateLimitMiddleware` 仅对登录/注册/OTP 敏感路径走 `20/min`，`/api/auth/llm/*` 自然走正常 `600/min` API 桶，零冲突。

---

## 3. 套餐额度默认值与席位升级

| 计划 | 成员席位 `maxMembers`（现 → 新） | 官方 AI 小时 Token 限额 | 官方 AI 月 Token 限额 | 单次输出上限 `max_tokens` | 并发流上限 |
|---|---|---|---|---|---|
| **Free** | `3` → **`10`** | **`100,000` (100K)** | **`2,000,000` (2M)** | `4,096` | `2` |
| **Pro** | `15` → **`50`** | **`500,000` (500K)** | **`15,000,000` (15M)** | `8,192` | `5` |
| **Ultra** | `50` → **`200`** | **`2,000,000` (2M)** | **`60,000,000` (60M)** | `8,192` | `10` |

> 注：按 DeepSeek-V3 官方定价估算，单个满额活跃 Free 工作区（2M tokens/月）成本封顶约 **$0.6~$1.0/月**；所有限额均纳入 `WORKSPACE_PLAN_LIMITS` 与 `WorkspacePlan.overrides`，管理员可随时通过既有 `PATCH /api/admin/workspaces/:organizationId/plan` 热调单个工作区额度。当服务端配置了 `BUBAI_OFFICIAL_LLM_API_KEY` 时，官方 LLM 配额默认按 `BUBAI_OFFICIAL_LLM_QUOTA_MODE`（默认 `'enforce'`，可显式设 `'shadow'` / `'off'` 用于本地开发）生效，避免忘记开全局 `BUBAI_QUOTA_MODE` 导致线上账单失控。

---

## 4. 官方默认 Bot 能力、权限与 CLI/Desktop 登录流

### 4.1 `@bubx/agent` 高权限内置工具集与安全红线

- **模型鉴权升级（`packages/bub-agent/src/config.ts` & `runner.ts`）**：
  - 沿用既有 `auth: 'bub-login'` 同源强校验（`new URL(baseUrl).origin === new URL(serverUrl).origin`），`baseUrl` 指向 `<serverUrl>/api/auth/llm/v1`；
  - `createBubAgentRunner` 支持按 Turn 注入动态凭证（`getApiKey` 返回该 Bot 的 `bot_...` Key）与自定义头 `X-Bubai-Turn-Id: <turnId>`；
  - 识别服务端 `429 WORKSPACE_QUOTA_EXCEEDED` 与 `429 LLM_CONCURRENCY_LIMIT`，回显人话提示（含重置时间与切 BYOK 引导），不吐原始错误栈；遇到图片附件且当前模型 `vision: false` 时显式提示并给出文字/本地脚本替代路径。
- **高权限默认工具（`permissionMode` 默认 `'workspace-write'`，支持 `'read-only' | 'workspace-write' | 'full-access'`）**：
  - 文件与检索：`read_file`、`list_dir`、`grep_search`、`write_file`、`edit_file`（`workspace-write` 限定在 `workingDir` 内且 `realpath` 防 symlink 逃逸；`full-access` 放开路径限制）；
  - 本机命令：`shell_exec`（独立进程组 + `stopProcessGroup` 可中断、超时守卫、输出截断至 32KB；可自然调用 `git`、`node`、`python`、`bub` 等命令）；
  - BubAI 协作原生：`artifact_emit`（自动回传本机产物）、`send_notice`、`ask_user`、`cli_exec`（兼容已封装的 `dreamina`/`libtv`/自定义 Skill）。
- **永久不可关闭安全红线**：
  - 子进程环境强制剥离 `BUBAI_TOKEN`、`BUBAI_BOT_TOKEN`、`BOTMUX_TOKEN`、`BUBAI_LLM_API_KEY`；
  - 严禁触碰操作系统钥匙串（`security` / `keyring` / `keytar`）；
  - `workspace-write` 模式下对高危命令（如根目录/家目录 `rm -rf`、读取 `~/.ssh` 或 `~/.bubai/config.json`）触发 `ask_user` 确认或拦截。

### 4.2 CLI & Desktop 登录后自动创建与多工作区防重

1. **统一幂等函数 `ensureOfficialBot()`（`apps/cli/src/official-bot.ts`）**：
   - 探测 `GET <serverUrl>/api/instance` → 若 `!officialLlm?.enabled` 直接跳过（Self-Host 无噪降级）；
   - 读取 `~/.bubai/config.json`：若用户已显式删除过（`officialBotOptOut === true`）或传了 `--no-default-bot`，则跳过；
   - 若尚未配置 BYOK `piModel`，写入 `{ auth: 'bub-login', provider: 'bubai', model: officialLlm.defaultModel, baseUrl: '<serverUrl>/api/auth/llm/v1' }`（**绝不覆盖用户已配的 BYOK Key**）；
   - 若 `piAgents` 中尚无 `origin === 'official-default'` 条目，写入 1 条默认官方 Bot（名称 `BubAI Assistant`、默认权限 `workspace-write`、CLI 默认当前 `cwd` / Desktop 默认 `$HOME`）；
   - CLI `bub agent remove <id>` 删除官方 Bot 时写入 `officialBotOptOut: true`，避免下次登录复活。
2. **两大入口联动**：
   - **CLI**：`bub login`（设备登录 + 选定/唯一社区激活后）与 `bub setup` 均调用 `ensureOfficialBot()`，若未传 `--no-start` 则自动启动或热激活（`activateOnDaemon`）本地 bridge daemon 让官方 Bot 立刻在线；`bub setup` 在无第三方 CLI 时不再退出码 1，直接上线官方 Bot。
   - **Desktop**：`syncDesktopBridgeSession()` 在 `auth_save_token` 后调用 `bub _desktop ensure-official-bot`（或并入 `_desktop start` 幂等前置）并以 `--include-pi` 拉起守护进程；因为共享 `~/.bubai/config.json`（且 `auth.rs` 的 `SERVER_SCOPED_AGENT_KEYS` 已包含 `piAgents`），**同机装过 CLI 再装 Desktop 零重复**。
3. **修复多工作区 `AGENT_WORKSPACE_MISMATCH` 隐患**：
   - `packages/bot-adapters/src/transports/gateway/gateway.ts` 为官方 Pi Bot 注册时，仅传 org 隔离的 `externalId`（或将 `agentId` 派生为 `pi_official_<orgShort>_<machineShort>`），避免切换工作区时撞上全局 `agentId` 归属冲突。

### 4.3 Web / Desktop 界面触点（全部必过 `impeccable` + Tier-1 `en`/`zh-CN`）

- **`apps/cli/src/desktop.ts` + `LocalAgentsPanel.tsx`**：`_desktop list` 返回 `piAgents`（附 `provider: 'bubai' | 'byok'`、`permission`、`cwd`）；面板统一展示官方 Bot（标注 `BubAI Official · DeepSeek`），支持修改工作目录/权限、切换 BYOK 或移除。
- **`DesktopOnboardingWizard.tsx`**：首登检测到官方 Bot 已上线时直接展示「BubAI 助手已就绪（官方 DeepSeek）」，将「导入/新增本地 CLI（Claude / Codex 等）」收敛为可选下一步，无阻断零空白态。
- **`WorkspaceQuotaPanel.tsx`**：在现有 `Members (x / 10)`、`Schedules`、`File storage` 下方新增 `Official AI (Hourly)` 与 `Official AI (Monthly)` 两条克制 Token 进度条（附重置倒计时/时间，零装饰噪音），并更新 `HomePage.tsx` 席位文案（`10 / 50 / 200`）。

---

## 5. 10 行边界清单、分期排期与对抗性反例

- **不动区**：Better Auth 既有 11 张核心表结构、既有 Direct CLI 适配器协议、`/api/uploads/*` 安全头与防钥匙串测试。
- **门禁**：API 单文件 ≤ 400 非空行 + `depcruise` 零循环；`pnpm i18n:check`；零钥匙串访问；全部 Web/Desktop UI 变动合入前必过 `impeccable` 真实视口审视；每次迭代必跑 `pnpm check:ship`。
- **分期落地**：
  - **Phase 1（Better Auth 插件 + 席位升级 + `@bubx/agent`）**：落盘 `packages/better-auth-llm-gateway`（DeepSeek Provider + Adapter/PG 双 Store + Client 插件）、`BetterAuthMiddleware` SSE 真流式透传、席位升至 `10/50/200`、`@bubx/agent` 高权限工具集与 `bot_`+`turnId` 鉴权 + 全套真 PGlite 集成测试。
  - **Phase 2（CLI & Desktop 自动创建上线）**：`/api/instance` 能力探测、`ensureOfficialBot()`、`bub login / setup / _desktop` 自动拉起与 `officialBotOptOut`、多工作区 `externalId` 安全注册 + 真 CLI 子进程 E2E。
  - **Phase 3（Web/Desktop UI + i18n + 真 Chrome 验收）**：`LocalAgentsPanel`、`DesktopOnboardingWizard`、`WorkspaceQuotaPanel`、`HomePage` 席位文案（过 `impeccable` + Tier-1 `en`/`zh-CN` + `bubai-team-test` 真 Chrome 明暗双端验收）。
- **核心对抗性反例（真 PGlite + 真 CLI 子进程 + 真 Chrome）**：
  1. **并发击穿反例**：10 个并发流同时请求 Free 剩余 `10K` tokens 工作区，PG 原子预占严格阻断超额请求（绝不超发），流结束后精确释放预占并落真实 `usage`。
  2. **断连逃逸 & 5xx 退回反例**：客户端在生成一半断开连接，上游立即被 `AbortSignal` 取消且按保守估算扣费（不白嫖）；上游返回 `502` 零输出时预占 100% 退回。
  3. **防白嫖代理 & 跨租户反例**：脱离活跃 Turn 伪造/省略 `X-Bubai-Turn-Id`、使用已停用 Bot Key、或跨 org 伪造请求全部返 `403`；人类在 Web 切工作区不影响运行中官方 Bot 的归属记账。
  4. **登录幂等 & 权限安全反例**：同机先 `bub login` 再开 Desktop 仅存在 1 个官方 Bot；删除后重登不复活；用户已有 BYOK `piModel` 不被覆盖；`shell_exec` 子进程内读取 `BUBAI_TOKEN` / `BUBAI_LLM_API_KEY` 均为空且不触碰 Keychain。
