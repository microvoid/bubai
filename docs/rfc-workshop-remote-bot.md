# RFC: Workshop 创意工坊 — Remote Bot 与外部 IM 桥接（Cloudflare Worker / VPS / 飞书 / Slack / Telegram）

- **状态**: Draft（已合并外部 IM 桥接，统一为单一 `remote-bot` Webhook 机制）
- **父 RFC**: [rfc-workshop-plugin-platform.md](./rfc-workshop-plugin-platform.md)（扩展点：`kind: "remote-bot"`）
- **关联实现**:
  - `packages/bot-adapters/src/transports/webhook/`（`createWebhookHandler`、`verifyWebhookSignature`、`createWebhookOutboundClient`）
  - `packages/bot-adapters/src/transports/gateway/`（Outbound `/ws/bot` Socket Mode）
  - `references/botmux/src/im/lark/`（飞书桥接模板参考：卡片节流、幂等去重、附件与审批回调）
  - [rfc-bot-cli-server-communication.md](./rfc-bot-cli-server-communication.md)
- **范围**: `apps/api`、`apps/web`、`packages/bot-adapters`、`packages/db`

---

## 1. 背景与目标

除了运行在用户本机的 CLI Bot，大量高价值 Bot 天然适合部署在云端或独立服务器上：
- **Cloudflare Workers / Edge Serverless**：全球低延迟、零运维、按需付费，适合调用 LLM API、检索外部系统、Webhook 自动化、轻量工具代理；
- **VPS / 云主机 / Docker 容器**：7×24 在线、可挂载私有数据库/GPU/持久化文件系统，适合团队共享的常驻 Agent 服务。

BubAI 已经在 `packages/bot-adapters/src/transports/webhook/` 中实现了兼容 Cloudflare Workers `ctx.waitUntil` 的 `createWebhookHandler` 和 `StandardTurnEvent` 协议，但目前缺少：
1. **Web / Workshop 可视化配置与凭证签发入口**（Webhook URL、Signing Secret、Scoped `bot_*` Token）；
2. **服务端生产级 Webhook 投递器**（SSRF 防护、HMAC 签名、超时/重试、熔断与投递日志）；
3. **一键连通性诊断（Test Ping）与脚手架模板**（Cloudflare Worker / VPS Docker 开箱即用模板）。

本 RFC 定义 Workshop 的 **`remote-bot`** 扩展点，让用户 2 分钟内把任意 Cloudflare Worker / VPS 服务或外部 IM 桥接（飞书 / Slack / Telegram）接入 BubAI 工作区。

---

## 2. 两种标准接入模式

Workshop 的 Remote Bot 支持两种互补传输模式，共用同一套 `StandardTurnEvent` 载荷与 `bot_*` 出站回调权限：

| 维度 | 模式 A：Webhook Push（推荐 Cloudflare Workers） | 模式 B：Outbound Gateway WS（推荐 VPS / 内网服务器） |
| --- | --- | --- |
| **连接方向** | Bub Server → `POST <endpointUrl>` | VPS 进程 → `wss://<bub>/ws/bot` |
| **公网要求** | 需要 HTTPS 公网 URL（CF Worker 天然自带） | 无需公网 IP、域名或端口暴露 |
| **执行模型** | 立即返回 `202 Accepted`，在 `ctx.waitUntil()` 中异步回调 `outboundApi` | 常驻长连接接收 `turn.requested`，通过 HTTP 回调进度与完成 |
| **在线状态** | 按最近投递健康度 / 周期探活显示 `Online` / `Degraded` | 实时长连接心跳显示 `Online` / `Offline` |
| **适用场景** | Serverless / Edge / 第三方 HTTP Agent | VPS 常驻 Agent / 内网数据访问 / 长耗时 GPU 任务 |

```mermaid
sequenceDiagram
  actor User as 频道用户
  participant API as BubAI API (Webhook Dispatcher)
  participant Worker as Cloudflare Worker / VPS HTTP

  User->>API: @MyWorkerBot 总结今天的部署日志
  API->>API: 生成 StandardTurnEvent + HMAC-SHA256 签名 + SSRF 校验
  API->>Worker: POST /bub/webhook (X-Bub-Signature-256, X-Bub-Timestamp, X-Bub-Delivery-Id)
  Worker->>Worker: verifyWebhookSignature() 校验签名与防重放
  Worker-->>API: HTTP 202 Accepted (毫秒级响应，进入 ctx.waitUntil)
  loop 异步执行期间
    Worker->>API: POST /api/bot/messages/:id/progress (Bearer bot_xxx)
  end
  Worker->>API: POST /api/bot/messages/:id/complete (最终正文 + 附件)
  API-->>User: 实时推送最终回复
```

---

## 3. 协议、安全与可靠性设计

### 3.1 Webhook 请求头与签名（复用 `verify.ts`）
Bub Server 每次发往远端 Endpoint 的请求固定携带：
- `Content-Type: application/json`
- `X-Bub-Event`: `turn.requested` | `workshop.ping`
- `X-Bub-Delivery-Id`: 唯一投递 UUID（供远端幂等去重）
- `X-Bub-Timestamp`: Unix 秒级时间戳（远端校验偏差 ≤ 300s 防重放）
- `X-Bub-Signature-256`: `sha256=<HMAC-SHA256(signingSecret, timestamp + "." + rawBody)>`

### 3.2 SSRF 安全防护（Bub Server 必须内置）
因为 `endpointUrl` 由工作区用户填写，Bub Server 出站前必须经过 `SafeOutboundHttpClient`：
1. 生产环境默认强制 `https://`（仅在自托管且显式开启 `BUBAI_ALLOW_PRIVATE_WEBHOOKS=true` 时允许内网/HTTP）；
2. 对目标域名执行 DNS 解析，校验所有解析 IP **不属于** 环回（`127.0.0.0/8`, `::1`）、私网（`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `fc00::/7`）、链路本地/云元数据（`169.254.0.0/16`, `fe80::/10`）；
3. 禁止自动跟随重定向到未校验地址（`redirect: 'manual'`）。

### 3.3 超时、重试与熔断
- **握手超时**：`background` 模式下，远端须在 **10 秒** 内返回 `2xx`（推荐 `202 Accepted`）；`sync` 模式最长等待 **30 秒**。
- **失败重试**：仅对网络错误、`429`、`5xx` 执行有限指数退避重试（如 1s → 3s，最多 2 次），携带相同 `X-Bub-Delivery-Id`。
- **自动熔断**：若连续 5 次投递失败，Bot 状态降级为 `Degraded` 并在 Workshop 实例卡片提示错误摘要，用户修复后点「Send Test Ping」即刻恢复。

### 3.4 开发者开箱即用 SDK（Cloudflare Worker 20 行示例）
直接基于已有的 `@bubx/bot-adapters/transports/webhook`：

```ts
import { createWebhookHandler } from '@bubx/bot-adapters/transports/webhook';

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const handler = createWebhookHandler({
      secret: env.BUB_WEBHOOK_SECRET,
      botToken: env.BUB_BOT_TOKEN,
      mode: 'background',
      async onTurn({ event, progress, reply }) {
        await progress({ phase: 'thinking', summary: '正在处理请求…' });
        const answer = await runMyLogic(event.triggerMessage.content, event.history);
        await reply(answer);
      },
    });
    return handler(request, ctx);
  },
};
```

> 同步补充处理 `X-Bub-Event: workshop.ping`：验签通过后直接返回 `200 OK { "ok": true, "runtime": "cloudflare-worker" }`，供 Workshop 连通性探针使用。

---

## 4. Workshop Manifest 声明

首批内置 `remote-bot` 预设模板：

### 4.1 Cloudflare Worker Bot（`bub.remote-cf-worker`）

```json
{
  "id": "bub.remote-cf-worker",
  "version": "1.0.0",
  "kind": "remote-bot",
  "name": "Cloudflare Worker Bot",
  "tagline": "通过 HTTPS Webhook + waitUntil 接入部署在 Cloudflare Workers 上的无服务器 Bot",
  "icon": { "type": "emoji", "value": "☁️", "background": "#F97316" },
  "author": { "name": "BubAI Official" },
  "source": { "type": "builtin" },
  "permissions": ["bot:provision", "bot:credentials", "network:outbound"],
  "secretFields": ["signingSecret", "customAuthHeader"],
  "configSchema": {
    "type": "object",
    "required": ["displayName", "endpointUrl", "mode"],
    "properties": {
      "displayName": { "type": "string", "title": "Bot 名称", "default": "Worker Bot" },
      "description": { "type": "string", "title": "简介" },
      "endpointUrl": {
        "type": "string",
        "format": "uri",
        "title": "Worker Webhook URL",
        "placeholder": "https://my-bot.workers.dev/bub/webhook"
      },
      "mode": {
        "type": "string",
        "title": "响应模式",
        "enum": ["background", "sync"],
        "default": "background"
      },
      "timeoutMs": {
        "type": "number",
        "title": "单轮最大超时 (ms)",
        "default": 120000
      }
    }
  },
  "spec": {
    "transport": "webhook",
    "autoGenerateSigningSecret": true,
    "autoIssueBotToken": true,
    "starterRepo": "templates/cf-worker-bot"
  }
}
```

### 4.2 VPS Remote Bot（`bub.remote-vps`）
支持用户在配置表单中选择 `transport: "gateway_ws" | "webhook"`：
- 选 `gateway_ws` 时，无需填写 URL，Workshop 自动签发 `BUB_BOT_TOKEN`（`bot_*`）与 `BUB_SERVER_URL`，并生成可直接复制的 `docker run` / `systemd` / `npx @bubx/cli` 启动命令；
- 选 `webhook` 时，与 Cloudflare Worker 走同一套签名、SSRF 校验与投递日志管线。

---

## 5. 外部 IM 桥接示例：飞书 / Slack / Telegram（复用同一套 `remote-bot` 方案）

外部 IM（飞书、Slack、Telegram、Discord）不需要在 Bub Core 里另起一套重型 `channel-connector` 架构——它们**本质上都是部署在 Cloudflare Worker 或 VPS 上的 `remote-bot` 桥接实例**，完全复用同一套无状态 Webhook 协议与凭证体系：

### 5.1 统一桥接模型（Bub Core 只需额外提供 2 个通用原语）
1. **入站代理发消息 API**：`POST /api/bridge/messages`（带 Scoped Token 与 `externalSource: { platform, externalChatId, externalThreadId, externalMessageId }`），由 Core 查/建 `ExternalChannelBinding` 镜像频道并做 `externalMessageId` 幂等去重，再路由给目标 Bub Bot（本机 Codex、即梦 CLI 或任意其他 Remote Bot）。
2. **出站事件流 Webhook 订阅**：沿用同一套 `WorkshopWebhookEngine`（含 HMAC 签名、SSRF 防护、重试与 Delivery Inspector），当被绑定的 Bub Bot 产生 `turn.progress` / `turn.completed` / `ask.created` 事件时，推送给桥接 Worker。

```mermaid
flowchart LR
  IM["飞书 / Slack / Telegram\n(Webhook Event / Button Callback)"]
  Worker["桥接 Worker (CF Worker / VPS)\n薄协议翻译层"]
  Bub["BubAI Core (WorkshopWebhookEngine)\nPOST /api/bridge/messages + Outbound Webhook"]
  Bot["任意 Bub Bot (Codex / 即梦 CLI / Worker)"]

  IM -->|"1. 外部 IM Webhook"| Worker
  Worker -->|"2. 幂等入站 + 附件转存"| Bub
  Bub -->|"3. StandardTurnEvent"| Bot
  Bot -->|"4. progress / ask / complete"| Bub
  Bub -->|"5. 出站事件 Webhook (HMAC)"| Worker
  Worker -->|"6. 更新飞书卡片 / Slack Block / TG 消息"| IM
```

### 5.2 三大平台示例对照（同一套协议，零 Core 侵入）

| 外部 IM | 入站事件（IM → Worker → Bub） | 出站渲染（Bub Webhook → Worker → IM） | 审批回调（Ask） |
| --- | --- | --- | --- |
| **飞书 / Lark**（参考 Botmux `im/lark/`） | `url_verification` + `im.message.receive_v1`（解析 `text`/`post`/图片/文件，`event_id` 幂等） | 参考 `turn-reply-card.ts`：先发「思考中」卡片，按 ≥600ms 节流 PATCH 更新进度，完成落最终态；附件走 `im/v1/images` & `files` | 参考 `ask-card.ts`：`card.action.trigger` 回调 Bub 审批 API |
| **Slack** | `url_verification` + Events API (`app_mention` / `message.im`)，校验 `X-Slack-Signature` | `chat.postMessage` 发占位消息，`chat.update` 节流刷新 Block Kit 进度，附件走 `files.uploadV2` | Interactivity Payload 回调 Bub 审批 API |
| **Telegram** | Bot Webhook (`message` / `callback_query`)，校验 `X-Telegram-Bot-Api-Secret-Token` | `sendMessage` 发占位，`editMessageText` 节流刷新进度，附件走 `sendPhoto` / `sendDocument` | `InlineKeyboard` 按钮 `callback_query` 回调 Bub 审批 API |

> **本地开发无公网域名兜底**：如果仅在本地调试飞书，可使用 Cloudflare Tunnel 或 `bub bridge feishu-ws` 将飞书长连接事件转发给本地 Worker，完全不改变云端无状态架构。

---

## 6. Workshop 配置与调试体验

1. **创建即签发凭证（一次性展示）**：提交表单后，系统自动创建 Bot、生成随机 `signingSecret` 并签发独立 `bot_*` Token（存入 `SecretVault`），向用户展示一次性复制面板（支持直接复制 `.dev.vars` / `wrangler secret put` 命令或 `.env`），支持后续一键轮换（Rotate Secret）。
2. **Send Test Ping 一键连通性测试**：点击按钮立刻发送 `X-Bub-Event: workshop.ping`，实时展示：DNS/SSRF 校验结果 → TLS 握手耗时 → HTTP 状态码 → 签名校验是否通过。
3. **Delivery Inspector（投递历史面板）**：在 Workshop 实例详情页（及未来 Agent 详情页 `Activity` Tab）查看最近 50 次 Webhook 投递记录（`deliveryId`、`turnId`、状态码、耗时、错误详情），支持一键重放失败投递（Replay）。

---

## 7. 对 Workshop Core 的反哺与完善

在落地本 RFC 过程中，向总 RFC（[rfc-workshop-plugin-platform.md](./rfc-workshop-plugin-platform.md)）反哺以下核心能力：

1. **统一 `WorkshopWebhookEngine` + `SafeOutboundHttpClient`（SSRF 防护）**：作为 `apps/api` 公共无状态 Webhook 基础设施，同时驱动 Remote Bot 与飞书/外部 IM 渠道连接器，避免维护两套收发与重试逻辑。
2. **Delivery Inspector（`WorkshopDeliveryLog`）**：统一记录 Remote Bot 出站投递与飞书入/出站 Webhook 的状态、延迟与错误摘要，支持一键排障与重放。
3. **Scoped `bot_*` Token + `signingSecret` 轮换生命周期**：在 Workshop Core 统一支持凭证签发、掩码展示与无缝轮换（支持短时间双密钥过渡期，避免 CF Worker 更新密钥时中断服务）。
4. **反哺 `createWebhookHandler`**：在 `packages/bot-adapters/src/transports/webhook/handler.ts` 中原生内置 `X-Bub-Event: workshop.ping` 响应处理，让所有基于官方 SDK 的 Remote Bot 自动支持 Workshop 一键探活。
