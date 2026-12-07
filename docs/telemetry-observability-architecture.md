# BubAI 全端埋点、日志与可观测性架构设计

> **状态**：设计草案（待评审确认）  
> **覆盖范围**：Web (`apps/web`) · Mobile (`apps/mobile`) · PC Desktop (`apps/desktop`) & CLI (`apps/cli`) · Server (`apps/api`) · Edge (`apps/cf-cdn-worker`)  
> **核心原则**：**协议严格对齐业界事实标准（Sentry / PostHog / OTel），存储优先复用已有 GCP Cloud Logging（50 GiB/月免费）+ 私有 R2，做到今天 $0 落地、未来零改造平滑切换。**

---

## 1. 背景与核心设计原则

BubAI 当前覆盖浏览器 Web、iOS/Android 移动端、macOS/Windows/Linux Tauri 桌面端、本地 CLI Daemon 以及 GCE 上的 NestJS 服务端，但各端尚未建立统一的埋点、异常捕获与结构化日志体系。为避免后期维护多套私有协议或被高额 SaaS 账单绑定，本方案确立以下五条底线原则：

1. **三类信号严格分离**：
   - **错误与崩溃（Errors & Crashes）**：100% 全量采集，服务于线上止血与 Bug 排查。
   - **用户行为埋点（Product Events）**：核心业务动作 100% 采集，服务于 DAU/留存、Onboarding 漏斗与功能使用分析。
   - **服务端日志与链路追踪（Server Logs & Traces）**：结构化 JSON + 全链路 Trace ID，服务于 502、慢 SQL、WS 断连、Agent Turn 超时排查。
2. **绝不发明私有数据协议**：
   - **错误协议**严格遵循 **Sentry Event Payload (v7)** 规范；
   - **行为埋点协议**严格遵循 **PostHog Capture / Batch API** 规范；
   - **服务端日志与追踪**严格遵循 **GCP Cloud Logging Structured JSON + W3C Trace Context (`traceparent`) + OpenTelemetry Semantic Conventions**。
3. **第一方统一收口，客户端零外部密钥**：
   - 所有客户端只向自有域名 `https://bubai.app/api/telemetry/*` 上报，国内/海外直连稳定、绕开 AdBlock、不在前端暴露任何云厂商或三方 Key。
4. **存储与采集解耦（Sink 可插拔）**：
   - 当前由 `apps/api` 统一接收校验后，以结构化 JSON 输出到 `stdout`，经 GCE Docker `gcplogs` / Ops Agent 自动入库 **GCP Cloud Logging**（每月前 50 GiB 免费），并利用免费的 **GCP Cloud Error Reporting** 自动聚合报错、**Log Analytics** 跑 SQL 报表。
   - 未来流量超过免费额度或需要更强分析能力时，**四端客户端代码与协议一行不动**，仅在服务端增加 Sink 转发到 Sentry / PostHog / 腾讯云 CLS / ClickHouse 即可。
5. **隐私与安全红线**：
   - 严禁采集聊天正文、Prompt 内容、附件内容、密码、Cookie、Authorization Token、AK/SK；本地路径统一脱敏为 `~`。

---

## 2. 整体架构与数据流

```mermaid
flowchart TD
  subgraph Clients["四端客户端 (共享 @bubai/telemetry)"]
    Web["Web (apps/web)"]
    Mob["Mobile (apps/mobile · Expo)"]
    Desk["Desktop (apps/desktop · WebView + Rust)"]
    Cli["CLI Daemon (apps/cli · ~/.bubai/logs)"]
  end

  subgraph Gateway["第一方收口网关 (apps/api · NestJS)"]
    EpErr["POST /api/telemetry/errors<br/>(Sentry Event 协议)"]
    EpCap["POST /api/telemetry/capture<br/>(PostHog Batch 协议)"]
    EpDiag["POST /api/telemetry/diagnostics<br/>(PC/CLI 脱敏诊断包)"]
    Pino["nestjs-pino Structured Logger<br/>(X-Request-Id / traceparent / turnId)"]
  end

  subgraph GCP["GCP Observability (50 GiB/月免费)"]
    Log["GCP Cloud Logging<br/>(Docker gcplogs / Ops Agent)"]
    ErrRep["Cloud Error Reporting<br/>(自动堆栈指纹聚合 + 告警)"]
    LogSQL["Log Analytics<br/>(免费 SQL 漏斗/留存/P95)"]
    BQ["BigQuery Sink (可选)<br/>(>30天长期埋点归档)"]
  end

  subgraph R2["Cloudflare R2 (私有桶)"]
    SM["sourcemaps/&lt;release&gt;/<br/>(Web/RN SourceMap)"]
    DiagR2["diagnostics/&lt;date&gt;/&lt;ticket&gt;.tar.gz<br/>(PC/CLI 诊断日志包)"]
  end

  subgraph Future["未来可选 Sink (服务端单点分流, 客户端零改动)"]
    Ext["Sentry / PostHog / 腾讯云 CLS / ClickHouse"]
  end

  Web --> EpErr & EpCap
  Mob --> EpErr & EpCap
  Desk --> EpErr & EpCap & EpDiag
  Cli --> EpErr & EpCap & EpDiag

  EpErr -->|"映射 ReportedErrorEvent"| Pino
  EpCap -->|"stream=posthog_event"| Pino
  EpDiag --> DiagR2
  EpDiag -->|"写入索引日志"| Pino

  Pino -->|"stdout JSON"| Log
  Log --> ErrRep
  Log --> LogSQL
  Log -.->|"超过30天按需开启"| BQ
  Pino -.->|"可插拔 TelemetrySink"| Ext
```

---

## 3. 标准数据协议规范（不造私有轮子）

所有客户端通过共享包 `packages/telemetry` 构造并校验以下三套标准协议。

### 3.1 错误与崩溃协议（严格对齐 Sentry Event v7）

接口：`POST /api/telemetry/errors`  
Content-Type：`application/json`（单条或 `{ events: SentryEvent[] }` 批量，单请求上限 256 KB，最多 20 条）

字段定义直接对齐 [Sentry Event Payloads](https://develop.sentry.dev/sdk/data-model/event-payloads/)：

```json
{
  "event_id": "9ec79c33ec9942ab8353589fcb2e04dc",
  "timestamp": 1733540400.123,
  "platform": "javascript",
  "level": "error",
  "release": "bubai-desktop@0.1.14",
  "environment": "production",
  "logger": "web.error_boundary",
  "transaction": "/channels/:channelId",
  "tags": {
    "app": "desktop",
    "channel_type": "public",
    "bridge_state": "running"
  },
  "user": {
    "id": "usr_01J...",
    "segment": "org_01J..."
  },
  "contexts": {
    "app": {
      "app_name": "BubAI Desktop",
      "app_version": "0.1.14",
      "app_build": "14"
    },
    "os": {
      "name": "macOS",
      "version": "15.2"
    },
    "device": {
      "family": "MacBookPro",
      "arch": "arm64"
    },
    "runtime": {
      "name": "tauri-webview",
      "version": "2.4.0"
    },
    "trace": {
      "trace_id": "4bf92f3577b34da6a3ce929d0e0e4736",
      "span_id": "00f067aa0ba902b7",
      "op": "ui.action"
    }
  },
  "exception": {
    "values": [
      {
        "type": "TypeError",
        "value": "Cannot read properties of undefined (reading 'id')",
        "mechanism": {
          "type": "onerror",
          "handled": false
        },
        "stacktrace": {
          "frames": [
            {
              "filename": "assets/index-C8bnAa6g.js",
              "function": "handleSend",
              "lineno": 1,
              "colno": 42819,
              "in_app": true
            }
          ]
        }
      }
    ]
  },
  "breadcrumbs": [
    {
      "timestamp": 1733540398.4,
      "type": "navigation",
      "category": "navigation",
      "data": { "from": "/channels/general", "to": "/channels/bubai" }
    },
    {
      "timestamp": 1733540399.8,
      "type": "http",
      "category": "fetch",
      "data": { "method": "POST", "url": "/api/messages", "status_code": 502 }
    }
  ],
  "fingerprint": ["{{ default }}"],
  "extra": {
    "request_id": "req_01J...",
    "turn_id": "turn_01J..."
  }
}
```

#### 字段约束与平台枚举
| 字段 | 规范要求 |
| :--- | :--- |
| `event_id` | 32 位小写无连字符 UUID v4（Sentry 规范），用于幂等去重 |
| `platform` | `javascript`（Web/Desktop WebView/RN JS）· `rust`（Tauri Core）· `node`（API/CLI）· `cocoa`（iOS Native）· `android`（Android Native） |
| `release` | 固定格式 `<product>@<semver>`，例如 `bubai-web@2026.12.07-2`、`bubai-desktop@0.1.14`、`bubai-mobile@1.0.0+24`、`bubai-cli@0.1.17` |
| `user` | 仅传 `id`（内部 `userId`）与 `segment`（`organizationId`），**不传 email、username、IP** |
| `breadcrumbs` | 最多保留最近 30 条（导航、HTTP 状态码、WS 断连、UI 点击），URL 剔除 query 中的 `sign`/`token` |

#### 服务端映射到 GCP Cloud Error Reporting（免费自动聚合）
`apps/api` 收到 Sentry Event 后，输出到 `stdout` 时自动附加 GCP 原生 Error Reporting 结构，无需任何额外费用即可获得按错误指纹聚合与趋势告警：

```json
{
  "severity": "ERROR",
  "stream": "client_error",
  "@type": "type.googleapis.com/google.devtools.clouderrorreporting.v1beta1.ReportedErrorEvent",
  "serviceContext": {
    "service": "bubai-desktop",
    "version": "0.1.14"
  },
  "message": "TypeError: Cannot read properties of undefined (reading 'id')\n    at handleSend (assets/index-C8bnAa6g.js:1:42819)",
  "context": {
    "user": "usr_01J...",
    "reportLocation": {
      "filePath": "assets/index-C8bnAa6g.js",
      "lineNumber": 1,
      "functionName": "handleSend"
    }
  },
  "sentry": { "...原始脱敏后的 SentryEvent..." }
}
```

---

### 3.2 用户行为埋点协议（严格对齐 PostHog Capture / Batch API）

接口：`POST /api/telemetry/capture`  
Content-Type：`application/json`（对齐 PostHog `/batch` 协议，单请求上限 256 KB，最多 50 条）

```json
{
  "sent_at": "2026-12-07T04:30:00.000Z",
  "batch": [
    {
      "event": "message_sent",
      "distinct_id": "usr_01J...",
      "timestamp": "2026-12-07T04:29:58.210Z",
      "uuid": "0193a8c1-7b4d-7f2a-9a10-2e3f4a5b6c7d",
      "properties": {
        "$lib": "bubai-desktop",
        "$lib_version": "0.1.14",
        "$os": "macOS",
        "$os_version": "15.2",
        "$device_type": "Desktop",
        "$device_id": "dev_8f2a9c...",
        "$session_id": "0193a8b0-...",
        "$current_url": "https://bubai.app/#channel=bubai",
        "$pathname": "/channels",
        "$groups": {
          "organization": "org_01J..."
        },
        "channel_visibility": "public",
        "has_attachments": true,
        "attachment_count": 2,
        "mentions_agent": true,
        "rtt_ms": 84
      }
    }
  ]
}
```

#### PostHog 标准系统事件与属性约束
1. **匿名 → 登录身份合并**：完全复用 PostHog `$identify` 事件：
   ```json
   {
     "event": "$identify",
     "distinct_id": "usr_01J...",
     "properties": {
       "$anon_distinct_id": "dev_8f2a9c...",
       "$set": { "plan": "free", "has_desktop": true },
       "$set_once": { "first_app": "desktop", "first_version": "0.1.14" }
     }
   }
   ```
2. **页面与屏幕浏览**：
   - Web / Desktop WebView：`$pageview`（带 `$current_url`、`$pathname`）
   - Mobile（Expo）：`$screen`（带 `$screen_name`）
3. **业务事件命名规范**：统一 `object_verb` 小写蛇形（如 `agent_created`、`message_sent`），禁止驼峰、空格或中文；布尔字段用 `is_` / `has_` 前缀，耗时字段统一 `_ms` 后缀。

#### BubAI 核心业务事件字典（v1）

| 分类 | `event` 名称 | 触发端 | 关键业务 `properties` |
| :--- | :--- | :--- | :--- |
| **启动与登录** | `app_opened` | 全端 | `cold_start_ms`, `is_authenticated` |
| | `$identify` | 全端 | `$anon_distinct_id`, `auth_method` (`email \| oauth \| qr`) |
| **Onboarding** | `onboarding_started` | Desktop / Web | `source` (`first_launch \| replay`) |
| | `onboarding_step_completed` | Desktop | `step` (`import \| create`), `imported_count`, `duration_ms` |
| | `onboarding_skipped` | Desktop | `step` |
| **聊天与媒体** | `message_sent` | Web / Mobile / Desktop | `channel_visibility`, `has_attachments`, `attachment_count`, `mentions_agent`, `rtt_ms` |
| | `media_upload_completed` | Web / Mobile / Desktop | `mime_group` (`image \| video \| audio \| file`), `size_bytes`, `duration_ms`, `ok`, `error_code` |
| **Agent 交互** | `agent_turn_started` | Server / CLI | `turn_id`, `cli_id`, `adapter_type`, `trigger_mode` |
| | `agent_turn_finished` | Server / CLI | `turn_id`, `cli_id`, `status` (`completed \| failed \| timeout \| cancelled`), `duration_ms`, `artifact_count` |
| **桌面与桥接** | `local_agent_added` | Desktop / CLI | `cli_id`, `has_channel_binding` |
| | `local_agent_removed` | Desktop / CLI | `cli_id` |
| | `bridge_state_changed` | Desktop / CLI | `from_state`, `to_state`, `online_agents`, `reconnect_attempt` |
| | `desktop_update_checked` | Desktop | `current_version`, `latest_version`, `available` |
| | `desktop_update_installed` | Desktop | `from_version`, `to_version`, `duration_ms`, `ok` |
| **移动端** | `push_notification_opened` | Mobile | `notification_type` (`mention \| dm \| reminder`) |

---

### 3.3 服务端日志与全链路追踪（GCP Structured JSON + OTel + W3C `traceparent`）

`apps/api` 使用 `nestjs-pino` 直接将结构化 JSON 输出到 `stdout`，遵循 GCP Cloud Logging 与 OTel 语义约定：

```json
{
  "severity": "INFO",
  "timestamp": "2026-12-07T04:30:01.045Z",
  "message": "POST /api/messages 201 42ms",
  "stream": "server",
  "logging.googleapis.com/trace": "projects/<GCP_PROJECT_ID>/traces/4bf92f3577b34da6a3ce929d0e0e4736",
  "logging.googleapis.com/spanId": "00f067aa0ba902b7",
  "service.name": "bubai-api",
  "service.version": "2026.12.07-2",
  "req_id": "req_01J...",
  "user_id": "usr_01J...",
  "org_id": "org_01J...",
  "httpRequest": {
    "requestMethod": "POST",
    "requestUrl": "/api/messages",
    "status": 201,
    "latency": "0.042s",
    "userAgent": "BubAI-Desktop/0.1.14"
  },
  "bubai.channel_id": "chn_01J...",
  "bubai.turn_id": "turn_01J..."
}
```

#### 全链路串联规范
1. **HTTP 请求**：客户端生成或透传 `X-Request-Id` 与 W3C `traceparent`（`00-<32hex traceId>-<16hex spanId>-01`）；API 响应头原样回传 `X-Request-Id`。
2. **WS 与本地 Agent Turn**：触发 Agent 回复时，服务端生成 `turn_id` 并写入 `gateway` 事件 → 本地 `apps/cli` Daemon 与 `apps/desktop` 日志统一打印 `turn_id` → 排障时按一个 `turn_id` 即可串起 **前端发送 → API → Gateway → CLI Daemon → Agent 回调** 完整链路。

---

## 4. 四端接入细则

### 4.1 共享基础包：`packages/telemetry`
零重型依赖，提供给 Web / Mobile / Desktop / CLI / Server 共用：
- `schemas/sentry.ts`：Sentry Event v7 TypeScript 类型 + Zod 校验。
- `schemas/posthog.ts`：PostHog Capture / Batch TypeScript 类型 + Zod 校验。
- `redact.ts`：统一脱敏器（剥离 `authorization/cookie/token/secret/password`、将 `/Users/<name>` 和 `/home/<name>` 替换为 `~`、清理 URL query 敏感参数）。
- `queue.ts`：通用内存/持久化批量缓冲队列（默认 `flushIntervalMs: 5000`、`maxBatchSize: 20`、指数退避重试、队列满丢弃最旧事件防 OOM）。
- `trace.ts`：W3C `traceparent` & `event_id` 生成工具。

### 4.2 Web（`apps/web`）
- **错误捕获**：挂载 `window.addEventListener('error')`、`unhandledrejection` 与根级 React `ErrorBoundary`，自动收集最近 30 条 `breadcrumbs`（路由切换、非 2xx fetch、WS 状态变化）。
- **性能指标**：采集核心 Web Vitals（`LCP / INP / CLS`）及 WS 首次建连耗时，按 20% 采样上报 `$web_vitals` 事件（对齐 PostHog）。
- **退场防丢**：`visibilitychange (hidden)` / `pagehide` 触发时，使用 `navigator.sendBeacon` 或 `fetch({ keepalive: true })` 立即刷出队列。
- **SourceMap 还原**：生产构建时 `vite.config.ts` 开启 `build.sourcemap: 'hidden'`，CI 将 `.map` 文件上传至私有 R2 `sourcemaps/bubai-web@<tag>/`（不发布到公网 CDN），排查报错时通过本地脚本 `pnpm telemetry:symbolicate` 用 `source-map-js` 一键还原 TS 源码行号。

### 4.3 移动端（`apps/mobile`，Expo / React Native）
- **JS 异常**：接入 `ErrorUtils.setGlobalHandler` + Promise rejection hook + React `ErrorBoundary`，上报 Sentry 格式到 `/api/telemetry/errors`。
- **Native Crash（iOS / Android）**：
  - iOS TestFlight / App Store 直接使用 Apple 原生 **App Store Connect / Xcode Organizer Crash Reports**（$0，自动用构建归档的 dSYM 符号化）。
  - 后续若需实时崩溃推送，只需启用 Sentry 免费档（5,000 errors/月，$0，**仅开启 Native Crash，关闭 Performance/Replay**），走 `/api/telemetry/errors` Tunnel 即可。
- **离线队列**：缓冲落盘到 `AsyncStorage`（上限 200 条），App 切后台或网络恢复时批量上报，省电省流量。

### 4.4 PC 桌面端 & CLI（`apps/desktop` Tauri + `apps/cli`）
- **WebView 层**：直接复用 Web 埋点初始化，仅覆盖 `$lib: 'bubai-desktop'`、`release: 'bubai-desktop@<tauriVersion>'`。
- **Rust 层 & CLI Daemon 层**：
  - 本地结构化 JSONL 滚动落盘到 `~/.bubai/logs/`：`desktop.log`（Rust `tracing-appender`）与 `bridge.log`（CLI Daemon），单文件上限 `10 MB`，最多保留 `7` 天。
  - Rust Panic Hook：捕获 panic 信息写入本地日志，并在下次启动或在线时上报一条 `platform: "rust", level: "fatal"` 的 Sentry Event。
- **Settings 一键「上传诊断日志」**：
  - 在 Settings「桌面与更新」页提供按钮，一键将脱敏后的最近 `2 MB`（`desktop.log` + `bridge.log` + 最近 50 条 WebView breadcrumbs + 系统/运行时版本摘要）压缩打包上传至 `POST /api/telemetry/diagnostics` → 落入私有 R2 `diagnostics/<YYYY-MM-DD>/<6位工单号>.tar.gz`（7 天生命周期自动过期），同时向 GCP Logging 写入一条 `stream: "diagnostic_index"` 记录。

### 4.5 服务端（`apps/api` NestJS）与 GCE 部署
- **日志引擎**：替换 `console.log` 为 `nestjs-pino`，统一配置 `redact` 白名单、GCP `severity` 级别映射（`info→INFO`, `warn→WARNING`, `error→ERROR`, `fatal→CRITICAL`）。
- **全局异常过滤**：`AllExceptionsFilter` 对所有 `5xx` 构造标准 `ReportedErrorEvent` JSON，自动触发 GCP Cloud Error Reporting。
- **慢查询观测**：Prisma middleware/extension 记录耗时 `> 200ms` 的 SQL（仅记模型、操作名与耗时，**不记录参数值**）。
- **GCE Docker 日志采集**：在 `/opt/bubai/docker-compose.yml` 为 `bubai` 服务配置 `logging: { driver: gcplogs }`（或安装 GCE Ops Agent 采集 Docker JSON 日志），确保 `stdout` 零丢失、异步无阻塞进入 GCP Cloud Logging。

---

## 5. 安全、隐私与成本护栏

| 维度 | 具体措施 |
| :--- | :--- |
| **隐私脱敏** | 服务端与客户端双端脱敏：剥离 `authorization`、`cookie`、`set-cookie`、`password`、`token`、`sign`、`secret`；本地路径 `/Users/<name>` → `~`；**绝不上报消息正文、Prompt、附件字节**。 |
| **防刷限流** | `/api/telemetry/capture` 与 `/api/telemetry/errors` 按 IP + User 限流（例如每分钟 60 次请求，单包上限 256 KB）；鉴权可选（未登录匿名事件允许上报，但仅接受白名单事件名与更严 IP 限流）。 |
| **50 GiB 免费额度护栏** | 1) GCP Log Router 配置 **Exclusion Filter** 丢弃 `/api/healthz`、`OPTIONS` 与正常静态资源日志；<br>2) 客户端高频性能事件（Web Vitals / WS Ping）默认 10%～20% 采样；<br>3) 在 GCP Billing / Monitoring 配置 **35 GiB/月写入告警**（推 Webhook 到 BubAI 频道），严防异常死循环打爆免费额度。 |
| **长期留存** | GCP Logging 默认保留 30 天免费；若未来需要跨季度看产品埋点趋势，在 GCP 控制台加一条针对 `jsonPayload.stream="posthog_event"` 的 **Log Router Sink → BigQuery**（每月 10 GB 存储 + 1 TB 查询免费），代码零改动。 |

---

## 6. GCP Log Analytics 常用 SQL 示例（开箱即用）

开启默认日志桶的 **Log Analytics** 后，可直接在 GCP 控制台运行标准 SQL：

```sql
-- 1. 按端统计近 7 天 DAU（PostHog 协议事件）
SELECT
  DATE(timestamp, 'Asia/Shanghai') AS day,
  JSON_VALUE(json_payload.properties['$lib']) AS app,
  COUNT(DISTINCT JSON_VALUE(json_payload.distinct_id)) AS dau
FROM `bubai._Default._AllLogs`
WHERE JSON_VALUE(json_payload.stream) = 'posthog_event'
  AND timestamp >= TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 7 DAY)
GROUP BY 1, 2
ORDER BY 1 DESC, 3 DESC;

-- 2. 近 24 小时客户端报错 Top 10（Sentry 协议事件）
SELECT
  JSON_VALUE(json_payload.serviceContext.service) AS app,
  JSON_VALUE(json_payload.serviceContext.version) AS release,
  JSON_VALUE(json_payload.sentry.exception.values[0].type) AS err_type,
  JSON_VALUE(json_payload.sentry.exception.values[0].value) AS err_msg,
  COUNT(*) AS occurrences
FROM `bubai._Default._AllLogs`
WHERE JSON_VALUE(json_payload.stream) = 'client_error'
  AND timestamp >= TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 24 HOUR)
GROUP BY 1, 2, 3, 4
ORDER BY occurrences DESC
LIMIT 10;

-- 3. 按 turn_id 串查一次 Agent 对话全链路日志
SELECT timestamp, severity, JSON_VALUE(json_payload.message) AS msg
FROM `bubai._Default._AllLogs`
WHERE JSON_VALUE(json_payload['bubai.turn_id']) = 'turn_01J...'
ORDER BY timestamp ASC;
```

---

## 7. 分阶段落地清单

### Phase 1：协议包 + 服务端基础设施（优先闭环排障）
- [ ] 新建 `packages/telemetry`：Sentry Event v7 Schema、PostHog Batch Schema、脱敏器、批量缓冲队列、W3C `traceparent` 工具 + 单测。
- [ ] `apps/api` 接入 `nestjs-pino`（GCP `severity` + `trace` + `req_id` + 自动脱敏）与 Prisma 慢查询日志（`>200ms`）。
- [ ] `apps/api` 新增 `TelemetryModule`：`POST /api/telemetry/errors`（Sentry 协议 → GCP `ReportedErrorEvent`）、`POST /api/telemetry/capture`（PostHog 协议 → `stream=posthog_event`），配好限流、Zod 校验与 OpenAPI。
- [ ] GCE `/opt/bubai/docker-compose.yml` 确认 `gcplogs` 驱动 + GCP 控制台开启 Log Analytics、配置 `/api/healthz` Exclusion Filter 与 35 GiB 告警。

### Phase 2：Web + Desktop + CLI 全链路接入
- [ ] `apps/web` 接入 `@bubai/telemetry`（全局错误、`ErrorBoundary`、Breadcrumbs、核心事件、`sendBeacon` 退场刷新）。
- [ ] CI 构建开启 `hidden` SourceMap 上传私有 R2 + 提供 `scripts/symbolicate.mjs` 堆栈还原脚本。
- [ ] `apps/desktop` & `apps/cli`：补齐 `~/.bubai/logs/` 滚动落盘、Rust panic 上报、Settings 一键「上传诊断日志」→ 私有 R2（`POST /api/telemetry/diagnostics`）。

### Phase 3：移动端接入与长期看板
- [ ] `apps/mobile` 接入 `@bubai/telemetry`（JS 异常、离线 `AsyncStorage` 队列、冷启动 / Push / 上传核心事件）。
- [ ] 在 GCP Log Analytics 固化 3 张核心看板：**服务端健康与 5xx**、**全端崩溃与 Bridge 稳定性**、**产品 DAU 与 Onboarding 漏斗**；按需开启 `posthog_event` → BigQuery Sink。
