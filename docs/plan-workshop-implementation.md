# 创意工坊（Workshop）工程落地清单

- **关联 RFC**:
  - 总纲：[rfc-workshop-plugin-platform.md](./rfc-workshop-plugin-platform.md)
  - 子 RFC 1（`bot-template`）：[rfc-workshop-cli-bot-templates.md](./rfc-workshop-cli-bot-templates.md)
  - 子 RFC 2（`remote-bot` + 飞书/Slack/Telegram 桥接）：[rfc-workshop-remote-bot.md](./rfc-workshop-remote-bot.md)
- **目标**：按 5 个可独立合入、可灰度验证的 Milestone（M0 → M4）完成 Workshop 底座、CLI 工具模板、统一无状态 Webhook 引擎、Web/Desktop/CLI 入口与官方 IM 桥接示例。

---

## M0：数据模型与安全底座（Core Foundation）

> 目标：在 `packages/db` 与 `apps/api` 沉淀凭证加密、插件目录与安装实例、投递日志和外部会话映射的基础表与服务。

### 任务清单
- [ ] **M0.1 Prisma Schema 扩展**（`packages/db/prisma/schema.prisma` + Migration）
  - 新增 `WorkshopPlugin`（工作区可见的自定义/导入 Manifest 缓存）
  - 新增 `WorkshopInstallation`（`workspaceId`, `pluginId`, `version`, `kind`, `enabled`, `configJson`, `secretRefs`, `botId`, `status`, `lastError`, `createdBy`）
  - 新增 `WorkshopSecret`（`id`, `workspaceId`, `installationId`, `key`, `ciphertext`, `iv`, `authTag`, `keyVersion`, `rotatedAt`）
  - 新增 `WorkshopDeliveryLog`（`id`, `installationId`, `direction` (`inbound`|`outbound`), `eventType`, `deliveryId`, `turnId`, `httpStatus`, `latencyMs`, `error`, `createdAt`）
  - 新增 `ExternalChannelBinding`（`workspaceId`, `installationId`, `platform`, `externalChatId`, `externalThreadId`, `bubChannelId`, `botId`, `syncMode`）
- [ ] **M0.2 `SecretVaultService`**（`apps/api/src/modules/workshop/secret-vault.service.ts`）
  - 实现 AES-256-GCM 加解密（读取 `BUBAI_VAULT_MASTER_KEY`），支持 `put / get / rotate / revoke / mask`
  - 确保所有 API 响应与日志仅输出掩码（如 `****1234`），且轮换支持短时间双密钥过渡窗口
- [ ] **M0.3 `SafeOutboundHttpClient`（SSRF 防护）**（`apps/api/src/modules/workshop/safe-http.service.ts`）
  - 默认强制 HTTPS（仅 `BUBAI_ALLOW_PRIVATE_WEBHOOKS=true` 时允许内网/HTTP）
  - DNS 解析后校验禁止环回、私网、云元数据 IP（防 DNS Rebinding），禁用自动跳转 `redirect: 'manual'`
- [ ] **M0.4 统一 Manifest 类型包与校验器**（`packages/bot-adapters/src/workshop/` 或 `packages/workshop-spec/`）
  - 导出 `WorkshopPluginManifest`（`kind: 'bot-template' | 'remote-bot'`）、Schema 校验与内置官方插件清单（Builtin Registry）

### 验收标准
- Prisma migration 在 PGlite / PostgreSQL 上均通过
- 单元测试覆盖：`SecretVaultService` 加解密/轮换/掩码、`SafeOutboundHttpClient` 拦截 `127.0.0.1` / `169.254.169.254` / `10.0.0.1` / `::1`

---

## M1：统一无状态 Webhook 引擎 + Remote Bot 后端（`WorkshopWebhookEngine`）

> 目标：落地一套无状态 Webhook 收发引擎，同时支撑 Cloudflare Worker / VPS Remote Bot 与后续所有外部 IM 桥接。

### 任务清单
- [ ] **M1.1 Workshop Registry & Installation CRUD API**（`apps/api/src/modules/workshop/`）
  - `GET /api/workshop/catalog`（合并 Builtin + 工作区自定义插件）
  - `POST /api/workshop/catalog/import`（导入 `workshop.json` / Git URL，仅接受声明式 `bot-template` 与 `remote-bot`）
  - `GET / POST / PATCH / DELETE /api/workshop/installations`（创建时自动 provision Bot + 签发 Scoped `bot_*` Token + 生成 `signingSecret` 并一次性返回）
  - `POST /api/workshop/installations/:id/rotate-secret`（密钥轮换）
  - `POST /api/workshop/installations/:id/test`（发送 `X-Bub-Event: workshop.ping` 并返回结构化诊断结果）
  - `GET /api/workshop/installations/:id/deliveries`（Delivery Inspector 日志查询）& `POST .../replay`
- [ ] **M1.2 出站 Webhook 投递器（Outbound Dispatcher）**（`apps/api/src/modules/workshop/webhook-dispatcher.service.ts`）
  - 接入现有 `MentionsRouter` / `BotApiModule`：当目标 Bot 为 `remote-bot (webhook)` 时，生成 `StandardTurnEvent` + HMAC-SHA256 签名头（`X-Bub-Signature-256`, `X-Bub-Timestamp`, `X-Bub-Delivery-Id`）经 `SafeOutboundHttpClient` 投递
  - 实现握手超时（`background` 10s / `sync` 30s）、有限指数退避重试（`429`/`5xx`/网络错误最多 2 次）、连续 5 次失败自动熔断为 `Degraded` 并记录 `WorkshopDeliveryLog`
- [ ] **M1.3 桥接通用原语（支撑飞书 / Slack / Telegram 零 Core 侵入）**
  - 入站代理发消息：`POST /api/bridge/messages`（带 Scoped Token + `externalSource`，查/建 `ExternalChannelBinding`，基于 `externalMessageId` 幂等去重，转存附件并路由给目标 Bot）
  - 出站事件流订阅：被绑定的 Bot 产生 `turn.progress` / `turn.completed` / `ask.created` 时，复用 `WebhookDispatcherService` 推送给对应桥接 Endpoint
  - 审批回调接口：`POST /api/bridge/asks/:askId/resolve`
- [ ] **M1.4 SDK 增强**（`packages/bot-adapters/src/transports/webhook/handler.ts`）
  - `createWebhookHandler` 原生支持 `X-Bub-Event: workshop.ping` 验签并返回 `200 OK { ok: true }`

### 验收标准
- 集成测试：模拟本地 CF Worker（`createWebhookHandler` `mode: 'background'`）跑通 `ping → turn.requested → 202 → progress → complete` 全链路 + 重试/熔断/DeliveryLog 断言
- 集成测试：跑通 `POST /api/bridge/messages` 幂等去重 + 自动建镜像频道 + 出站事件流 Webhook 推送

---

## M2：CLI 工具型 Bot 模板与本机同步（即梦 CLI / LibTV CLI）

> 目标：把 `dreamina` / `libtv` 等工具型 CLI 收敛为 Workshop 声明式 `bot-template`，打通本机安装、Preflight 探测与大媒体回传。

### 任务清单
- [ ] **M2.1 内置官方 `bot-template` 清单**（`packages/workshop-spec/builtin/`）
  - `bub.dreamina-cli/workshop.json`（即梦 `dreamina-canvas` 模板：画幅比例、积分确认、600s 超时、preflight 检查 `dreamina-canvas` 与 `whoami`）
  - `bub.libtv-cli/workshop.json`（LibTV `libtv` 模板）
  - `bub.skill-bot/workshop.json`（通用自定义 Skill Bot 模板）
- [ ] **M2.2 本机能力上报与 Preflight 引擎**（`packages/bot-adapters/src/transports/gateway/` + `apps/cli/src/`）
  - `bot.hello` 上报本机已就绪的 `drivers[]`（如 `codex`, `claude`, `antigravity`, `opencode`, `pi`）
  - 新增 `bub workshop list`、`bub workshop apply <installationId>`、`bub workshop doctor <installationId>`：
    - 拉取安装实例配置与模板附带 `SKILL.md` 缓存至 `~/.bubai/workshop/skills/`
    - 执行 `preflight` 检查（`binary` / `command` / `env`）并回传检查结果
    - 生成标准 `CliAgent`（`Driver × Hydration Spec`）写入本机配置并接入 `/ws/bot`
- [ ] **M2.3 清理 `apps/cli` 硬编码 profile**
  - 移除 `apps/cli/src/pi-profiles.ts` / `direct-preset.ts` 中硬编码的 `dreamina` / `libtv` 特判分支，统一从 Builtin `bot-template` 加载
- [ ] **M2.4 Desktop 本地一键部署桥接**（`apps/desktop/src-tauri/` + `apps/web/src/features/desktop/`）
  - 在 Desktop 端检测到本机 `bridge_supervisor` 在线时，支持点击「一键安装并启动」免复制终端命令

### 验收标准
- `bub workshop apply <id>` 单元测试与 E2E：成功拉取 `bub.dreamina-cli` 配置、运行 `preflight`、驱动模拟 CLI 产出图片写入 `$BUBAI_OUTPUT_DIR` 并自动作为附件回传频道

---

## M3：Web / Desktop 创意工坊（Workshop）界面与交互

> 目标：按 Buzz 设计系统语言在 Web/Desktop 新增 Workshop 入口，并与 `AgentsPage` 的 `New agent` 联动。

### 任务清单
- [ ] **M3.1 左侧 Dock 新增 Workshop 入口 & URL 路由**
  - `apps/web/src/features/channel-navigation/use-workspace-history.ts` 扩展 `WorkspacePage` 支持 `'workshop'`（`#page=workshop&plugin=<id>`）
  - `apps/web/src/App.tsx` 左侧 Dock 新增 Workshop 图标入口；`AgentsPage` 点击 `+ New agent` 引导进入 Workshop
- [ ] **M3.2 Workshop 目录页**（`apps/web/src/features/workshop/WorkshopPage.tsx`）
  - 对齐 Buzz `AgentsPage` 视觉规范：`PanelHeader` + `Tabs variant="panel"`（`Discover` / `Installed` / `Import`）+ 分类筛选（`All` / `CLI Templates` / `Remote & IM Bridges`）+ 卡片网格
- [ ] **M3.3 动态配置表单与详情侧栏**（`apps/web/src/features/workshop/WorkshopConfigPanel.tsx`）
  - 通用 JSON Schema 动态表单渲染器（支持文本、下拉、开关、密钥掩码框 `x-secret`、工作区 Bot 选择器 `x-widget: "bot-picker"`、本机 Driver 状态高亮）
  - **一次性凭证面板**：创建 Remote Bot 后展示 `BUB_BOT_TOKEN` / `BUB_WEBHOOK_SECRET` 与一键复制 `.dev.vars` / `wrangler secret put` / `bub workshop apply` 命令
  - **连通性诊断 & Delivery Inspector 面板**：内置「Send Test Ping」/「Run Preflight」按钮与最近 50 条投递日志列表（含状态码、耗时、错误与 Replay 按钮）
- [ ] **M3.4 社区贡献导入弹窗**（`ImportWorkshopDialog.tsx`）
  - 支持粘贴 `workshop.json` 或 Git URL 导入工作区私有插件，安装前明示 `permissions` 清单与未验证提示

### 验收标准
- `pnpm --filter @buzz-botmux/web typecheck && pnpm --filter @buzz-botmux/web lint && pnpm --filter @buzz-botmux/web build` 全通过
- 新增 `tests/e2e/workshop.e2e.test.ts`：覆盖浏览目录、按表单配置 `bub.dreamina-cli` 与 `bub.remote-cf-worker`、触发 Test Ping、查看 Delivery Inspector 与导入自定义 JSON（0 console errors）

---

## M4：官方示例模板与开发者脚手架（CF Worker / VPS / 飞书 / Slack / Telegram）

> 目标：提供开箱即用的官方 Remote Bot 与外部 IM 桥接模板，验证「零 Core 侵入」扩展能力。

### 任务清单
- [ ] **M4.1 Cloudflare Worker Remote Bot 模板**（`templates/cf-worker-bot/` + `bub.remote-cf-worker` 内置清单）
  - 基于 `createWebhookHandler`（`mode: 'background'` + `ctx.waitUntil`）的最小 `wrangler` 工程，含一键部署文档
- [ ] **M4.2 VPS Remote Bot 模板**（`templates/vps-bot/` + `bub.remote-vps` 内置清单）
  - 支持 Outbound `/ws/bot`（无公网 IP）与 Webhook 双模式，附带 `Dockerfile` 与 `systemd` 示例
- [ ] **M4.3 飞书直连桥接模板（核心示例，参考 Botmux）**（`templates/feishu-bridge-worker/` + `bub.feishu-bridge` 内置清单）
  - 可直接部署至 Cloudflare Workers 或 VPS：
    - 处理 `url_verification`、`im.message.receive_v1`、`card.action.trigger`
    - 复用 Botmux `im/lark/` 经验：消息/附件解析、流式卡片 ≥600ms 节流 PATCH 更新、`ask-card` 审批回调
    - 附带 `bub bridge feishu-ws --forward <localUrl>` 轻量 CLI 转发命令供纯本地调试
- [ ] **M4.4 Slack & Telegram 桥接示例模板**（`templates/slack-bridge-worker/`、`templates/telegram-bridge-worker/`）
  - 复用同一套 `POST /api/bridge/messages` + 出站事件流 Webhook，验证跨平台扩展零 Core 改动

### 验收标准
- Cloudflare Worker 模板通过 `wrangler dev` + 本地 BubAI API 完成端到端对话与 `workshop.ping` 验收
- 飞书桥接模板通过模拟飞书 `url_verification` + `im.message.receive_v1` + `card.action.trigger` 完整集成测试

---

## 执行建议与并行策略

```text
M0 (DB + SecretVault + SafeHTTP)
 ├──► M1 (Webhook Engine + Bridge APIs) ──► M4 (CF Worker / VPS / 飞书 / Slack / TG 模板)
 ├──► M2 (CLI Templates + bub workshop apply)
 └──► M3 (Web/Desktop Workshop UI + SchemaForm + Delivery Inspector)
```

- **M0** 为唯一强前置（约 1–2 个 PR）；
- **M0 完成后，M1（后端）、M2（CLI）、M3（前端）可三线并行推进**；
- **M4** 在 M1 完成后即可独立并行交付各平台示例模板。
