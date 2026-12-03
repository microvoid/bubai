# RFC: BubAI Workshop（创意工坊）插件平台与内核开放架构

- **状态**: Draft（架构总纲，由三大首批落地子 RFC 驱动演进）
- **范围**: `apps/api`、`apps/web`、`apps/desktop`、`apps/cli`、`packages/bot-adapters`、`packages/db`
- **子 RFC（首批驱动场景）**:
  1. [rfc-workshop-cli-bot-templates.md](./rfc-workshop-cli-bot-templates.md) — `bot-template`：CLI 工具型 Bot 模板（即梦 CLI / LibTV CLI 等）
  2. [rfc-workshop-remote-bot.md](./rfc-workshop-remote-bot.md) — `remote-bot`：统一远程 Bot 与外部 IM 桥接（Cloudflare Worker / VPS，含飞书 / Slack / Telegram 接入示例）
- **关联文档**:
  - [rfc-bot-cli-server-communication.md](./rfc-bot-cli-server-communication.md)
  - [rfc-bot-adapter-hydration.md](./rfc-bot-adapter-hydration.md)
  - [rfc-bot-proactive-messaging-and-schedules.md](./rfc-bot-proactive-messaging-and-schedules.md)
  - [rfc-server-nestjs-migration.md](./rfc-server-nestjs-migration.md)

---

## 1. 背景与设计目标

随着 BubAI 从单一的本地编码 Agent 聊天工具演进为多端协作与多模态 Agent 平台，越来越多定制需求涌现：
- 把垂直创作/工具 CLI（如即梦 `dreamina-canvas`、LibTV `libtv`、ffmpeg、团队内部脚本）一键封装成可协作 Bot；
- 把 Bub 的 Bot 能力直连到外部 IM（飞书、Slack、Discord、Telegram）；
- 把部署在 Cloudflare Workers、VPS 或第三方云平台上的自定义逻辑接入为 Remote Bot；
- 让社区和团队成员可以贡献、分享、一键安装自己的模板、连接器与运行时扩展。

如果每个需求都直接硬编码进 BubAI Core（`apps/api` / `apps/web` / `apps/cli`），内核会迅速膨胀且难以维护。因此我们引入 **创意工坊（Workshop）** 作为统一的开放平台与插件机制，核心目标有二：

1. **做薄做稳 Bub 内核（Core）**：将身份鉴权、消息路由、运行态广播、凭证加密、附件中转、配置表单引擎与诊断观测下沉为稳定基础设施；
2. **做厚做活 Workshop 生态（Extensions）**：把业务模板、外部渠道桥接、远程执行后端和界面扩展槽位抽象为声明式插件，既支撑官方内置能力，也支持用户/社区持续贡献。

---

## 2. 内核（Bub Core）与开放层（Workshop）的边界划分

架构总原则：**Core 只关心「标准化事件、安全边界与通用生命周期」，绝不耦合具体工具 CLI、具体外部 IM 协议或具体云厂商。**

| 维度 | Bub Core（必须沉淀并完善的基础能力） | Workshop Plugins（开放给官方/社区定制） |
| --- | --- | --- |
| **身份与凭证** | 多租户工作区、`bot_*` 单 Bot 隔离凭证、`SecretVault` 加密存储、环境变量剥离 | 插件声明所需 `secrets` Schema（如飞书 `appSecret`、Webhook Secret） |
| **消息与路由** | 频道/话题持久化、结构化 `@mention` 路由、`StandardTurnEvent` 协议、`ExternalBinding` 通用路由表 | 具体渠道事件解析与回写（如飞书卡片渲染、Slack Block Kit） |
| **执行与传输** | `/ws/bot` Gateway、**统一无状态 Webhook 引擎**（Inbound Ingress + Outbound Dispatcher，含验签、幂等去重、SSRF 防护、重试熔断）、`TurnJournal` 恢复 | 具体 CLI 预设（即梦 / LibTV）、Cloudflare Worker / VPS 业务处理器、飞书/Slack 协议翻译层 |
| **运行态与媒体** | `activeWorkingTurns`、`AgentProgressSnapshot`、`/api/uploads` 鉴权附件管线 | 工具产物识别、外部 IM 附件转存、自定义进度文案 |
| **配置与界面** | Workshop 目录页、JSON Schema 动态表单引擎、`preflight` / `testConnection` 诊断框架 | 插件图标/简介、表单 Schema、Agent 详情页扩展 Tab（未来） |
| **主动与调度** | Schedules 定时任务内核、Proactive Messaging API | 巡检/日报/创作自动化工作流模板 |

```mermaid
flowchart TB
  subgraph UI["Web / Desktop / Mobile UI"]
    WPage["Workshop 目录页 (浏览 / 搜索 / 安装 / 贡献)"]
    SchemaForm["动态配置表单 + 连通性诊断面板"]
    AgentsUI["Agents 页面 & 详情面板"]
  end

  subgraph Core["BubAI Core (apps/api + packages/bot-adapters/core)"]
    Registry["Workshop Registry & Lifecycle Manager"]
    Vault["SecretVault (AES-256-GCM 加密凭证托管)"]
    EventBus["StandardTurnEvent / Outbound API / ExternalBinding"]
    Media["Attachment Pipeline (/api/uploads)"]
    Webhook["Unified Webhook Engine\n(Inbound Ingress + Outbound Dispatcher + Delivery Log)"]
    Gateway["/ws/bot Gateway (本机 CLI / VPS 常驻)"]
  end

  subgraph Plugins["Workshop 插件生态 (Official + Community)"]
    P1["bot-template\n(即梦 CLI / LibTV CLI / Skill Bot)"]
    P2["remote-bot\n(CF Worker / VPS / 飞书·Slack·Telegram 桥接示例)"]
    P3["ui-extension (Phase 3)\n(自定义详情 Tab / 卡片渲染器)"]
  end

  WPage --> Registry
  SchemaForm --> Registry
  SchemaForm --> Vault
  Registry --> P1
  Registry --> P2
  Registry --> P3
  P1 --> Gateway
  P2 <--> Webhook
  P2 -.->|"VPS 可选长连"| Gateway
  Webhook <--> EventBus
  Webhook <--> Media
  Gateway <--> EventBus
```

---

## 3. Workshop 插件机制设计

### 3.1 扩展点分类（Plugin Kinds）

为了做到极简内核、避免过度抽象，v1 只收敛为 **2 类核心扩展点**，并预留 UI 扩展点：

1. **`bot-template`（本机 / CLI 工具型 Bot 模板）** — 纯声明式（JSON/YAML），零任意代码执行风险。
   - 典型场景：即梦 CLI、LibTV CLI、团队代码评审 Skill Bot、文案创作 Bot。
   - 本质：提供预填的 `Driver × Hydration Spec`（`bin` / `skills` / `instructions` / `preflight` / 默认头像与表单 Schema）。
   - 详见 [子 RFC 1](./rfc-workshop-cli-bot-templates.md)。

2. **`remote-bot`（统一远程 Bot 与外部 IM 桥接）** — 基于同一套无状态 Webhook 引擎（及可选 `/ws/bot` Gateway）。
   - 典型场景：
     - **远程执行型 Bot**：部署在 Cloudflare Workers / VPS / Dify / Coze 上的自定义 Bot；
     - **外部 IM 桥接示例**：飞书（参考 Botmux）、Slack、Telegram、Discord 等均作为 `remote-bot` 模板落地（部署为 CF Worker 或 VPS 轻量服务，通过 Bub 标准入站代理 API + 出站事件流 Webhook 完成双向桥接，**Bub Core 零侵入、不引入任何平台 SDK**）。
   - 详见 [子 RFC 2](./rfc-workshop-remote-bot.md)。

3. **`ui-extension`（界面扩展槽位，Phase 3 预留）**
   - 借鉴 Buzz 的插件贡献模型（`references/buzz-app/src/plugins/`），允许插件向 Agent 详情页注入只读/受限交互 Tab（如创作画布预览、Webhook 投递日志）。

### 3.2 统一插件清单元数据（`workshop.json`）

所有官方内置与社区贡献的插件共享同一份标准 Manifest：

```ts
export type WorkshopPluginKind = 'bot-template' | 'remote-bot';

export interface WorkshopPluginManifest {
  /** 反向域名或 scoped 唯一标识，如 "bub.dreamina-cli"、"bub.feishu-bridge"、"community.cf-worker" */
  id: string;
  /** SemVer 版本号 */
  version: string;
  kind: WorkshopPluginKind;
  name: string;
  tagline: string;
  description?: string;
  icon?: {
    type: 'emoji' | 'url' | 'harness';
    value: string;
    background?: string;
  };
  author: {
    name: string;
    url?: string;
  };
  source: {
    type: 'builtin' | 'git' | 'registry' | 'local';
    repository?: string;
    path?: string;
    ref?: string;
  };
  /** 声明插件所需权限，安装前向用户明示 */
  permissions: Array<
    | 'bot:provision'
    | 'bot:credentials'
    | 'channel:read'
    | 'channel:write'
    | 'media:upload'
    | 'network:outbound'
    | 'local:exec'
  >;
  /** JSON Schema (Draft 2020-12)，用于 Web/Desktop 自动渲染配置表单 */
  configSchema: Record<string, unknown>;
  /** 需要加密存入 SecretVault 的字段路径列表 */
  secretFields?: string[];
  /** 按 kind 特化的声明式载荷（template / connector / remote） */
  spec: Record<string, unknown>;
}
```

### 3.3 插件来源与信任分层（参考 Buzz `plugins/types.ts`）

| 信任等级 | 来源 | 允许的 Kind | 执行与安全策略 |
| --- | --- | --- | --- |
| **Tier 0: Builtin（官方内置）** | 随 BubAI 仓库发布 | 全部 | 直接启用，免审批 |
| **Tier 1: Verified（社区精选）** | 官方 Workshop Index（Git PR 审核 + SHA 校验） | `bot-template`、`remote-bot` | 展示发布者签名与权限清单，支持一键更新与回滚 |
| **Tier 2: Custom / Unverified（用户自定义）** | 用户粘贴 Git URL / 导入 `workshop.json` / 工作区私有创建 | `bot-template`、`remote-bot` | 明确提示未验证风险；禁止在云端 Server 进程内 `eval`/加载任意外部代码 |

> **关键安全决策**：因为全部扩展收敛为声明式 `bot-template` 与 Out-of-process 协议的 `remote-bot`，**`apps/api` 进程内永远不需要加载或执行任何第三方 JS 代码**，天然满足多租户云端安全与社区自由贡献。

---

## 4. 需要完善的 Bub Core 基础能力（跨子 RFC 共性抽象）

落地三个子 RFC 时，必须在 Bub Core 补齐以下 **6 项基础能力**，避免每个需求各自造轮子：

### 4.1 统一凭证托管（`SecretVault`）
- **现状**：目前仅有 `bot_*` API Key 的哈希校验，缺少面向第三方凭据（飞书 `appSecret`、Webhook `signingSecret`、远端 `bearerToken`）的加密落库能力。
- **方案**：在 `apps/api` 新增 `SecretVaultService`（AES-256-GCM，主密钥来自环境变量 `BUBAI_VAULT_MASTER_KEY`，支持密钥版本轮换 `keyVersion`），提供 `putSecret / getSecret / rotateSecret / revokeSecret`。前端永远只看到掩码（`****1234`），且子进程/日志自动脱敏。

### 4.2 Workshop 安装实例与配置存储（Prisma Schema）
在 `packages/db/prisma/schema.prisma` 新增 3 张核心表：
- `WorkshopPlugin`：工作区可见的插件目录缓存（含内置 + 自定义导入 Manifest）。
- `WorkshopInstallation`：某工作区安装的插件实例（`workspaceId`、`pluginId`、`version`、`enabled`、`configJson`、`secretRefs`、`status`、`lastError`、`createdBy`）。
- `ExternalChannelBinding`：外部渠道与 Bub 实体（Bot / Channel / Thread）的通用映射表（供飞书及未来 Slack/Discord 复用）。

### 4.3 通用配置表单与诊断契约（`preflight` / `testConnection`）
- Web / Desktop 提供统一的 `WorkshopConfigForm`（根据 `configSchema` 渲染输入、密钥框、下拉框与帮助文案）。
- 每个插件实例统一暴露两类诊断动作：
  - `POST /api/workshop/installations/:id/test`：对 Remote Bot 发 `ping` 测试、对飞书检验 `tenant_access_token` 与权限范围、对 CLI Bot 下发本机 `bin` 探测。
  - 统一返回 `{ ok: boolean, checks: Array<{ name, status: 'pass'|'warn'|'fail', detail, remediation? }> }`。

### 4.4 标准 `StandardTurnEvent` v1.1 与附件/媒体能力扩展
- 统一 `packages/bot-adapters/src/core/types.ts` 中的 `StandardTurnEvent`，补充：
  - `source`: `{ platform: 'bub' | 'feishu' | string, externalChatId?, externalMessageId? }`（让 Bot 知道来源渠道，但业务逻辑无需耦合渠道细节）；
  - `mediaOutput`: 统一约定本机/远端 Bot 回传图片/视频/音频附件的标准接口（已支持 `/api/uploads` + `attachments[]`，补齐远端 URL 抓取转存与大小限制策略）。

### 4.5 统一无状态 Webhook 引擎与观测（`WorkshopWebhookEngine` + Delivery Inspector）
- **飞书直连与 Remote Bot 共享同一套底层逻辑**，彻底消除服务端常驻长连接状态管理与多副本抢锁复杂度：
  - **Inbound Webhook Ingress**（`POST /api/workshop/webhooks/:installationId`）：统一承担路由解析、签名/加密校验（HMAC-SHA256 / 飞书 EncryptKey）、`event_id` 幂等去重与入站日志落库；
  - **Outbound Webhook Dispatcher**（`SafeOutboundHttpClient`）：统一承担 SSRF 防护、凭证解密注入、节流/重试/熔断与出站日志落库；
  - **Delivery Inspector**（`WorkshopDeliveryLog`）：统一记录入站与出站最近 N 次投递的 `deliveryId`、`turnId`、HTTP 状态码、耗时与错误摘要，支持一键测试与失败重放。

### 4.6 Workshop 入口与信息架构（Web / Desktop / CLI）
- **左侧 Dock 入口**：继 `Messages`、`Agents` 之后新增 **Workshop（创意工坊）** 入口（`#page=workshop`），风格与刚对齐的 Buzz `AgentsPage` 保持一致（`PanelHeader` + `Tabs variant="panel"` 分类：`Discover` / `Installed` / `Submit` + 卡片网格 + 右侧配置/详情侧栏）。
- **与 `AgentsPage` 联动**：`AgentsPage` 点击 `New agent` 时，直接引导进入 Workshop（选「本地 CLI 模板」/「远程 Bot」/「外部渠道连接器」），彻底替代现在简陋的纯命令弹窗！
- **CLI 对称能力**：`bub workshop list / install <id> / doctor / publish`。

---

## 5. 两大子 RFC 对 Workshop 架构的反哺矩阵

| 子 RFC | 对应扩展点 | 验证的核心机制 | 反哺给 Bub Core 的基础能力 |
| --- | --- | --- | --- |
| **1. 即梦 CLI / LibTV CLI** | `bot-template` | `Driver × Hydration Spec` 声明式模板、动态表单、本机安装下发 | `bot.hello` 上报本机可用 Driver 与 CLI 探测结果；媒体大文件上传与超时策略；Desktop/CLI 一键下发配置 |
| **2. Remote Bot（CF Worker / VPS + 飞书/Slack/Telegram 示例）** | `remote-bot` | 统一无状态 Webhook 引擎（`202` + `waitUntil`）、出站事件流订阅、入站代理发消息、Outbound WS 双模式 | `WorkshopWebhookEngine`（Inbound Ingress + `SafeOutboundHttpClient` SSRF 防护 + 幂等去重 + `WorkshopDeliveryLog`）；`ExternalChannelBinding` 通用映射；`SecretVault`；Scoped `bot_*` 令牌签发与轮换 |

---

## 6. 社区贡献模型（让用户能持续贡献）

用户贡献一个新插件只需提交一个目录（支持 Git 仓库或单文件 `workshop.json`）：

```text
plugins/<plugin-id>/
├── workshop.json        # 清单 + configSchema + spec
├── README.md            # 使用说明与前置条件
├── icon.png / icon.svg  # 可选图标
└── skills/              # 可选：随 bot-template 附带的 SKILL.md
```

- **贡献零门槛**：对于 `bot-template`（如新增一个 `ffmpeg-bot`、`midjourney-cli`）和 `remote-bot` 预设（如 `cf-worker-starter`、`feishu-bridge`、`slack-bridge`），贡献者**一行 TypeScript 都不用写**，只需写一份 `workshop.json` + 可选 `SKILL.md`。
- **一键导入与分享**：任何工作区管理员都可以在 Workshop 点击「Import from Git / JSON」先在自己工作区试用，成熟后提 PR 进官方 `workshop-registry` 即可向所有用户开放。

---

## 7. 分阶段实施路线图

- **Phase 1（底座 + 统一 Webhook 引擎 + 首批能力）**：
  - 落地 `SecretVault`、`WorkshopInstallation` / `ExternalChannelBinding` 表、`WorkshopWebhookEngine`（Inbound/Outbound + Delivery Inspector）、Workshop 目录页与动态表单引擎；
  - 落地 **子 RFC 1（即梦/LibTV CLI 模板）** 与 **子 RFC 2（Remote Bot: CF Worker / VPS）**；
  - `AgentsPage` 的 `New agent` 接入 Workshop。
- **Phase 2（官方 IM 桥接示例模板）**：
  - 基于同一套 `remote-bot` 协议发布 **飞书（参考 Botmux）**、**Slack**、**Telegram** 官方 Cloudflare Worker / VPS 桥接模板，验证零 Core 侵入扩展能力。
- **Phase 3（社区生态与 UI 扩展）**：
  - 开放 Git URL / JSON 一键导入、社区 Registry 索引、版本更新与回滚；
  - 开放 Agent 详情页的声明式扩展 Tab（Delivery Logs / 飞书绑定群管理 / 创作画廊）。
