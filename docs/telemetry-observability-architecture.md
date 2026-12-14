# BubAI 全端埋点、日志与可观测性架构设计（v3 · 纯 Cloudflare Serverless）

> **状态**：主生产已升级为**纯 Cloudflare Serverless 三层栈**（`TELEMETRY_SINK = "cf"`：**Workers Analytics Engine + D1 v2 + R2 冷归档 / 可选 Basin Pipelines**，零 GCP 默认依赖）；保留 `d1` / `gcp-api` / `d1+gcp-api` / `console` 与 NestJS Docker 自托管兼容模式。  
> **覆盖范围**：Web (`apps/web`) · Mobile (`apps/mobile`) · PC Desktop (`apps/desktop`) & CLI (`apps/cli`) · Server (`apps/api`) · Telemetry Gateway (`apps/telemetry`) · Edge (`apps/cf-cdn-worker`)  
> **核心原则**：**客户端绝不重复造轮子（直接复用官方 MIT 开源 Sentry / PostHog SDK，只指向自有 `apps/telemetry` 网关）；后端以单一 Cloudflare Worker 统一承载采集、SourceMap 在线反解、内置查询接口与分批 R2 冷归档，四端代码零改动即可插拔升级。**

---

## 1. 架构取舍：什么不要重复造轮子，什么果断舍弃

开源版 Sentry 与 PostHog 自建动辄需要 ClickHouse + Kafka + Redis + Postgres + 32 GB 内存，本质原因是它们把「采集协议」和「重型分析/录屏/实验后端」绑在了一起。

BubAI 的解法是 **「官方客户端 SDK（精简配置） + 独立无状态采集网关 `apps/telemetry`（CF Worker） + 纯 Cloudflare 三层观测底座（Analytics Engine + D1 v2 + R2）」**：

### 1.1 坚决不要重复造轮子（直接复用现成开源组件）

| 环节 | 直接复用的开源组件 | 为什么绝不手写 |
| :--- | :--- | :--- |
| **Web / Desktop WebView 异常** | `@sentry/react`（仅错误核心，不引 Replay/Tracing） | 跨浏览器堆栈解析（V8/WebKit/Gecko）、React `ErrorBoundary`、fetch/navigation Breadcrumbs、退避重试、`beforeSend` 脱敏钩子 |
| **Mobile (Expo / RN) 异常与闪退** | `@sentry/react-native` | 自动捕获 **JS 异常 + Hermes 堆栈 + iOS/Android Native Crash + 离线落盘重启补传**；手写 `ErrorUtils` 根本抓不到原生闪退 |
| **Desktop Rust Core Panic** | `sentry` Rust crate | 自动接管 `panic_hook` + backtrace + 异步发送标准 Sentry Envelope |
| **Web / Desktop 行为埋点** | `posthog-js/dist/module.no-external`（无外部脚本精简包） | 自带 `$device_id` 持久化、`$session_id` 30 分钟滚动会话、匿名→登录 `$identify` 合并、批量缓冲、`gzip-js` 压缩、`sendBeacon` 退场防丢 |
| **Mobile 行为埋点** | `posthog-react-native` | 自带本地离线持久化队列、弱网补传与 App 生命周期事件 |
| **CLI 行为埋点** | `posthog-node` | 短命 CLI 进程自带内存批处理与 `shutdown()` 退出前刷盘防丢点 |
| **JS SourceMap 还原** | `@jridgewell/trace-mapping` | Vite/Rollup 官方底层库，零 WASM、`apps/telemetry` 带 LRU 缓存从 R2 拉 `.map` 实时反解 TS 源码行号 |
| **服务端结构化日志** | `nestjs-pino` + `pino` | 高性能 JSON stdout + `redact` 自动脱敏 + GCP `severity` 级别映射 |
| **日志检索 / 报错聚合 / 时序看板** | **CF Workers Analytics Engine + D1 v2 + R2** | 高频时序走 Analytics Engine，热索引与跨 release SHA-256 错误聚合走 D1 v2（`/v1/query/{dau,top-errors,turn,trace,summary}`），过期分批 gzip 归档 R2（可选 Basin Pipelines Iceberg/Parquet） |

> **关键原理**：Sentry SDK 与 PostHog SDK 均为 MIT 开源，**不绑定官方收费 SaaS**。只要把 Sentry `dsn` 指向 `https://<key>@telemetry.bubai.app/<projectId>`、把 PostHog `api_host` 指向 `https://telemetry.bubai.app`，全部流量就会按标准协议进入我们自己的 `apps/telemetry`。

### 1.2 果断舍弃的功能（SDK 侧关闭 + `apps/telemetry` 网关侧兜底丢弃）

| 来源 | 果断舍弃的能力 | 舍弃原因 / 轻量替代方案 |
| :--- | :--- | :--- |
| **Sentry** | ❌ **Session Replay（录屏回放）** | 单条几十 KB~MB，隐私风险高，极易打爆 50 GiB 免费额度 |
| **Sentry** | ❌ **APM Tracing / Transactions / Profiling（全量 Span 与火焰图）** | 数据量是 Error 的 100 倍；小团队用 `X-Request-Id` / `traceparent` + `bubai.turn_id` 串查日志 + Prisma 慢 SQL 日志足够 |
| **Sentry** | ❌ **Release Health `session` 心跳** | 关掉 `autoSessionTracking: false`，活跃会话由 PostHog `$session_id` 统一覆盖，避免重复计费 |
| **Sentry** | ❌ **User Feedback / Cron Monitors / Metrics / Envelope Attachments** | PC/CLI 大体积诊断日志包走独立 `POST /v1/diagnostics` 直传 R2，不塞进 Sentry Envelope |
| **Sentry** | ❌ **自建 iOS/Android 原生 dSYM 符号化服务（`symbolic`/Relay）** | 维护成本极高；iOS 原生 C++/ObjC 闪退直接免费看 **App Store Connect / Xcode Organizer**（自动 dSYM 还原），`apps/telemetry` 专注反解 Web/RN 的 **JS & Hermes SourceMap** |
| **Sentry** | ❌ **自建 Sentry 后端全家桶（Relay/Snuba/ClickHouse/Kafka/Issue UI）** | 报错聚类与告警直接交由免费的 **GCP Cloud Error Reporting** |
| **PostHog** | ❌ **Autocapture（无埋点全量 DOM 点击）** | 噪音大、可能误抓聊天正文文本、浪费额度；只上报显式核心业务事件 + `$pageview`/`$screen` |
| **PostHog** | ❌ **Session Recording / Heatmaps / Dead Clicks / Rage Clicks** | 重且有隐私风险，彻底关闭 |
| **PostHog** | ❌ **Feature Flags / A/B Experiments / Surveys / `/decide` 远程配置** | 减少启动额外 RTT 与状态复杂度；SDK 配 `advanced_disable_decide: true`，网关 `/decide/` 与 `/flags/` 返回静态空 JSON 兜底 |
| **PostHog** | ❌ **自建 PostHog 后端全家桶（ClickHouse/Kafka/Temporal/Django）** | 报表直接用 **GCP Log Analytics 免费 SQL**（需跨 30 天留存时一键配 BigQuery Sink，零代码） |
| **OTel** | ❌ **完整 OpenTelemetry Collector 与全自动埋点 SDK** | 过重；仅借用 W3C `traceparent` 请求头与语义字段命名 |

---

## 2. 整体架构：独立 `apps/telemetry` + 极薄 `packages/telemetry`

### 2.1 为什么要独立新开 `apps/telemetry`（而不是塞进 `apps/api`）

1. **故障隔离（核心价值）**：当 `apps/api` 发版重启、OOM、数据库连接池打满或返回 502 时，独立的 `apps/telemetry` 依然 100% 在线，前端 502 / WS 断连报错不会丢失。
2. **零主库耦合、纯 Cloudflare Serverless、超低成本**：不依赖 Prisma/PostgreSQL 或 GCP 账号，主生产形态为 **Cloudflare Worker（`bubai-telemetry-worker`，纯 Web 标准、零 Node 依赖，直绑 `TELEMETRY_AE` + `TELEMETRY_DB` D1 v2 + 私有 R2 `cyber-express`，配置位于 `apps/deploy-cloudflare/bubai-telemetry-worker.toml`）+ GCE `bubai-app` Caddy 反向代理入口（`telemetry.bubai.app` + `X-Origin-Secret` 防绕过）**；同时完整保留现有 NestJS 11 Node 服务与 `apps/deploy-docker/telemetry/Dockerfile` 作为可选自托管兼容模式。
3. **安全与流控隔离**：埋点网关面向未登录匿名客户端高频写入，独立限流、独立体积校验与**日流量软熔断**，即使某版本客户端死循环狂刷也不会拖垮主业务 API。
4. **单点 Sink 解耦 + 在线 SourceMap 反解**：所有存储/转发策略收口在 `apps/telemetry`，未来从 GCP Logging 切到腾讯云 CLS / ClickHouse / 真 Sentry / 真 PostHog，四端代码一行不改。

### 2.2 数据流拓扑

```mermaid
flowchart TD
  subgraph Clients["四端客户端 (官方 SDK + 极薄 @bubai/telemetry 封装)"]
    Web["Web (apps/web)<br/>@sentry/react + posthog-js"]
    Mob["Mobile (apps/mobile · Expo)<br/>@sentry/react-native + posthog-react-native"]
    Desk["Desktop (apps/desktop)<br/>WebView SDK + sentry-rust + 本地滚动日志"]
    Cli["CLI Daemon (apps/cli)<br/>posthog-node + ~/.bubai/logs"]
  end

  subgraph Telemetry["独立无状态网关 apps/telemetry (telemetry.bubai.app → GCE Caddy → CF Worker)"]
    SentryEp["POST /api/:projectId/envelope/<br/>(Sentry Envelope · 仅保留 event)"]
    PhEp["POST /e/ · /i/v0/e/ · /batch/ · /capture/<br/>(PostHog Ingest · /decide 返回空配置)"]
    DiagEp["POST /v1/diagnostics · /v1/sourcemaps<br/>(诊断包 & CI SourceMap 上传)"]
    Pipe["Pipeline: 鉴权/限流/熔断 → 二次脱敏 → R2 SourceMap 反解 → Sink 分发"]
  end

  subgraph MainApi["主业务服务 apps/api (bubai.app · Port 4000)"]
    ApiPino["nestjs-pino Structured Logger<br/>(X-Request-Id / traceparent / turn_id / 慢 SQL)"]
  end

  subgraph Storage["纯 Cloudflare Serverless 三层观测底座 (TELEMETRY_SINK=cf)"]
    AE["Workers Analytics Engine (TELEMETRY_AE)<br/>高频时序点 + 可选 ANALYTICS_SQL 直查 DAU"]
    D1["Cloudflare D1 v2 (TELEMETRY_DB)<br/>统一宽表 telemetry_events (4 克制索引)<br/>+ telemetry_error_issues + diagnostic_index"]
    R2["Cloudflare R2 (私有桶)<br/>sourcemaps/ · diagnostics/ · archive/dt=YYYY-MM-DD/*.ndjson.gz"]
    PipeCF["可选 Basin Pipelines (TELEMETRY_PIPELINE)<br/>Paid 套餐流式落 R2 Iceberg/Parquet"]
  end

  subgraph Legacy["向后兼容 / 可选 Sink (零客户端改动)"]
    Ext["d1 / gcp-api / d1+gcp-api / console / NestJS Docker"]
  end

  Web & Mob & Desk --> SentryEp & PhEp
  Cli --> PhEp
  Desk & Cli --> DiagEp

  SentryEp & PhEp --> Pipe
  DiagEp --> R2
  DiagEp -->|"写诊断索引 + 事件标记"| Pipe
  Pipe <-->|"LRU 缓存按需拉取 .map"| R2

  Pipe -->|"Promise.allSettled 并行扇出"| AE & D1
  Pipe -.->|"绑定后自动开启"| PipeCF
  D1 -->|"Cron 分批 gzip 归档后清理"| R2
  ApiPino -->|"POST /v1/server-logs"| Pipe
  Pipe -.->|"兼容模式按需切换"| Ext
```

---

## 3. `apps/telemetry` 服务设计（Cloudflare Worker 主生产形态 + NestJS 11 自托管兼容）

`apps/telemetry` 采用**双形态共享同一协议契约**的设计：
- **主生产形态（Cloudflare Worker · `bubai-telemetry-worker`）**：位于 `apps/telemetry/src/worker/`，100% 纯 Web 标准，默认 `TELEMETRY_SINK = "cf"` 通过 `Promise.allSettled` 隔离并行扇出到 **Workers Analytics Engine（`TELEMETRY_AE`，校验 250 dp/req、index<=96B、blobs<=16KB）+ D1 v2（`TELEMETRY_DB`，`telemetry_events` 统一宽表 + 4 克制索引 + `telemetry_error_issues` 跨 release 指纹汇总 + `telemetry_diagnostic_index`）+ 可选 Basin Pipelines（`TELEMETRY_PIPELINE`）**；`scheduled()` Cron 按批（默认 `5000 × 10`，仅 3 绑定参数防 D1 100 参数上限）将过期行 gzip 压缩成 NDJSON 上传 `R2_BUCKET`（`archive/dt=YYYY-MM-DD/...ndjson.gz`），上传成功才删 D1 行，PUT 失败零删除防丢；同时完整向下兼容 `d1` / `gcp-api` / `d1+gcp-api` / `console` Sink。
- **可选自托管兼容形态（NestJS 11 + Node 22）**：保留现有 `apps/telemetry/src/main.ts`、`apps/deploy-docker/telemetry/Dockerfile` 与 `apps/deploy-docker/telemetry/docker-compose.telemetry.yml` 不破坏，便于离线/私有化 Docker 自托管。详细全仓库目录结构见 [telemetry-acceptance-checklist.md](./telemetry-acceptance-checklist.md#二全仓库目录结构划分)。

### 3.1 目录结构

```text
apps/telemetry/
├── migrations/
│   ├── 0001_telemetry.sql            # v1 初始四表迁移（保留历史）
│   └── 0002_cf_telemetry_v2.sql      # v2 零停机增量 + 幂等回填迁移（telemetry_events + telemetry_error_issues）
├── scripts/
│   └── drop-legacy-v1-tables.sql     # Worker v2 上线验证后手动清理旧 v1 三张表（保留 telemetry_diagnostic_index）
├── package.json                      # @bubai/telemetry-server（含 worker:dev / worker:dry-run / worker:deploy / worker:test）
├── tsconfig.json
└── src/
    ├── worker/                       # [主生产] 100% 纯 Web 标准 Cloudflare Worker（零 Node 专有依赖）
    │   ├── index.ts                  # 全协议路由、/v1/query/{dau,top-errors,turn,trace,summary}、/v1/server-logs、scheduled Cron
    │   ├── types.ts                  # 内联 R2 / D1 / Analytics Engine / Analytics SQL / Pipeline / Env 类型定义
    │   ├── cf-sinks.ts               # 纯 CF 归一化、OTel severity_num、SHA-256 跨 release 错误指纹、AE/SQL/Pipeline 适配器
    │   ├── d1-sink.ts                # D1 v2 写入、extra_json 32 KiB 瘦身、分批清理+R2 NDJSON.gz 冷归档、单表查询 SQL
    │   ├── crypto-utils.ts           # WebCrypto SHA-256 / RS256（兼容 WIF/SA）、DecompressionStream 防 zip-bomb、常量时间比较
    │   ├── sentry-envelope.ts        # 纯 Uint8Array Sentry Envelope 解析与噪音过滤
    │   ├── posthog-decoder.ts        # PostHog v0 / Capture V1 解码（gzip-js/base64/form/Bearer）与脱敏剥离
    │   ├── gcp-mapper.ts             # Sentry / PostHog → 统一结构化 Telemetry 记录映射
    │   ├── symbolicate.ts            # R2 Binding 拉取 .map + 小容量 LRU（max=3 / 16 MiB 上限防 OOM）在线反解
    │   ├── budget-guard.ts           # 滑窗限流 + 日写入字节软熔断（丢埋点保报错）
    │   ├── gcp-logging.ts            # 多模式 Sink 编排（默认 cf，兼容 d1 / gcp-api / d1+gcp-api / console）
    │   ├── d1-sink.spec.ts           # D1 v2、纯 CF 三层栈、分批 R2 归档防丢、真实 sqlite3 迁移与查询计划测试
    │   └── worker.spec.ts            # Worker 全协议、安全护栏与历史 GCP WIF 兼容单测
    ├── main.ts                       # [自托管兼容] NestJS 11 + rawBody + gzip 解压 + 端口 4100
    ├── app.module.ts
    ├── config/
    │   └── env.schema.ts             # Zod 环境变量校验
    ├── ingest/                       # NestJS Controller 层（Sentry / PostHog / Diagnostics / Sourcemaps / Health）
    ├── pipeline/                     # NestJS 管道（Sanitize / Symbolicate / BudgetGuard / GcpMapper）
    ├── storage/                      # NestJS S3/R2 适配器
    └── sinks/                        # NestJS Sink（gcp-stdout / gcp-api / console）

apps/deploy-cloudflare/
└── bubai-telemetry-worker.toml       # Cloudflare Worker 主生产配置（TELEMETRY_SINK="cf" + AE + D1 v2 + R2 + Cron）

apps/deploy-docker/
├── telemetry/
│   ├── Dockerfile                    # 可选自托管多阶段轻量镜像，端口 4100，内置 /healthz
│   └── docker-compose.telemetry.yml  # 可选自托管 Compose 编排
└── gce/
    ├── Caddyfile.telemetry.snippet   # GCE Caddy 反代配置（telemetry.bubai.app）
    └── gcp-guardrails.md             # GCP Cloud Logging 成本护栏与 Log Analytics SQL
```

### 3.2 API 路由与协议兼容清单

#### 1) Sentry Envelope Ingest
- **路由**：`POST /api/:projectId/envelope/`（兼容旧版 `POST /api/:projectId/store/`）
- **Project ID 划分**：`1 = web` · `2 = mobile` · `3 = desktop` · `4 = cli`（支持按端独立限流或熔断开关）。
- **鉴权**：校验 `X-Sentry-Auth` 头或 `?sentry_key=` query 中的公开项目 Key（公开 Key 仅具备写权限，类似 Sentry Public DSN）。
- **压缩与大小限制**：支持 `Content-Encoding: gzip` / `deflate` / raw；解压后单包上限 `256 KB`。
- **过滤规则（严格防膨胀）**：
  - ✅ 处理 `item.type === "event"`（错误、异常、Rust panic、Native crash 摘要）；
  - 🗑️ 静默丢弃并返回 `200 { "id": event_id }`：`transaction`、`session`、`sessions`、`replay_event`、`replay_recording`、`profile`、`check_in`、`attachment`、`client_report`。
- **在线 SourceMap 反解（高性价比亮点）**：
  - 仅对 `platform === "javascript"` 且存在 `release` + `stacktrace.frames` 的错误触发（QPS 极低）；
  - 按 `sourcemaps/<release>/<filename>.map` 查内存 LRU 缓存（例如最多缓存 64 份 `.map` / 30 分钟 TTL），未命中时从私有 R2 拉取并用 `@jridgewell/trace-mapping` 把压缩行列号原地还原为 TS 源码路径、行号与函数名；
  - 还原失败时优雅降级保留原始堆栈，绝不阻断入库。
- **输出格式（自动触发 GCP Cloud Error Reporting 免费聚合）**：

```json
{
  "severity": "ERROR",
  "stream": "client_error",
  "@type": "type.googleapis.com/google.devtools.clouderrorreporting.v1beta1.ReportedErrorEvent",
  "serviceContext": {
    "service": "bubai-desktop",
    "version": "0.1.17"
  },
  "message": "TypeError: Cannot read properties of undefined (reading 'id')\n    at handleSend (src/features/chat/Composer.tsx:142:18)",
  "context": {
    "user": "usr_01J...",
    "reportLocation": {
      "filePath": "src/features/chat/Composer.tsx",
      "lineNumber": 142,
      "functionName": "handleSend"
    }
  },
  "sentry": {
    "event_id": "9ec79c33ec9942ab8353589fcb2e04dc",
    "platform": "javascript",
    "release": "bubai-desktop@0.1.17",
    "tags": { "app": "desktop", "bridge_state": "running" },
    "breadcrumbs": [],
    "extra": { "request_id": "req_01J...", "turn_id": "turn_01J..." }
  }
}
```

#### 2) PostHog Capture / Batch Ingest
- **路由**：`POST /e/` · `POST /i/v0/e/` · `POST /batch/` · `POST /capture/` · `POST /i/v1/analytics/events`（兼容 `posthog-node@6.x` Capture V1：`Authorization: Bearer <api_key>` + gzip batch，返回 `{ "results": { "<uuid>": { "result": "ok" } } }`）
- **兜底静态路由**：
  - `POST /decide/` & `POST /flags/` → 返回 `200 OK`：
    ```json
    {
      "config": { "enable_collect_everything": false },
      "featureFlags": {},
      "sessionRecording": false,
      "autocaptureExceptions": false,
      "surveys": false,
      "heatmaps": false
    }
    ```
  - `POST /s/`（误发 Session Recording）→ 直接返回 `200 { "status": 1 }` 静默丢弃。
- **解码兼容**：兼容 PostHog SDK 的 `compression=gzip-js`、`compression=base64`、`application/json`、以及单事件 / 数组 / `{ api_key, batch: [...] }` 包装。
- **鉴权与防垃圾**：校验 `api_key`（公开写入 Token）；单包上限 `256 KB`、最多 `50` 条；自动丢弃 `$autocapture`、`$rageclick`、`$dead_click`、`$snapshot` 等高噪事件。
- **输出格式**：

```json
{
  "severity": "INFO",
  "stream": "posthog_event",
  "event": "message_sent",
  "distinct_id": "usr_01J...",
  "timestamp": "2026-12-07T04:29:58.210Z",
  "uuid": "0193a8c1-7b4d-7f2a-9a10-2e3f4a5b6c7d",
  "properties": {
    "$lib": "bubai-desktop",
    "$lib_version": "0.1.17",
    "$os": "macOS",
    "$device_id": "dev_8f2a9c...",
    "$session_id": "0193a8b0-...",
    "$groups": { "organization": "org_01J..." },
    "channel_visibility": "public",
    "has_attachments": true,
    "attachment_count": 2,
    "mentions_agent": true,
    "rtt_ms": 84
  }
}
```

#### 3) 诊断包与 SourceMap 接口
- `POST /v1/diagnostics`：接收 Desktop / CLI Settings 一键「上传诊断日志」打包（`<= 5 MB` gzip，需带用户会话校验或一次性签名），写入私有 R2 `diagnostics/<YYYY-MM-DD>/<6位工单号>.tar.gz`（7 天生命周期自动清理），同时写一条 `stream: "diagnostic_index"` 日志返回工单号。
- `POST /v1/sourcemaps`：CI 凭 `Authorization: Bearer <TELEMETRY_CI_TOKEN>` 上传 `release` + 相对路径 + `.map` 文件到私有 R2 `sourcemaps/<release>/<filename>.map`（保留 90 天）。

#### 4) 纯 Cloudflare 默认 Sink 与内置查询接口（`TELEMETRY_SINK=cf` + 兼容模式）
- `TELEMETRY_SINK=cf`（**Worker 默认生产模式**）：经 `Promise.allSettled` 隔离并行写入：
  - `TELEMETRY_AE`（Workers Analytics Engine）：全流高频时序写入，强约束 250 dp/req、index <= 96B、blobs 总计 <= 16 KiB；
  - `TELEMETRY_DB`（D1 v2）：统一宽表 `telemetry_events`（`seq INTEGER PRIMARY KEY` 复用 rowid + 4 克制索引 + `extra_json` 剥离提升列且 <= 32 KiB）+ `telemetry_error_issues`（跨 release 确定性 SHA-256 指纹汇总）+ `telemetry_diagnostic_index`；受 `TELEMETRY_D1_POSTHOG_MODE`（`all` | `correlated` | `off`）控制，未显式配置且 `TELEMETRY_AE` + `ANALYTICS_SQL` 均绑定时自动切 `correlated`，否则默认 `all` 避免 `/v1/query/dau` 静默返回 0；
  - `TELEMETRY_PIPELINE`（可选 Basin Pipelines）：绑定后自动 `send()` 供 Paid 套餐流式落盘 R2 Iceberg/Parquet，未绑定自动跳过；
  - Cron `scheduled()` 分批清理（`5000 × 10` + 5 绑定参数 `WHERE stream = ? AND ts_ms <= ? AND (ts_ms < ? OR seq <= ?) AND seq <= ?`，按 `(ts_ms, seq)` 顺序零 temp B-tree 扫描），开启 `TELEMETRY_R2_ARCHIVE_ON_PRUNE !== '0'` 且绑定 `R2_BUCKET` 时先 gzip NDJSON 落盘 `${r2Prefix}/archive/dt=YYYY-MM-DD/${stream}-${minSeq}-${maxSeq}.ndjson.gz`，PUT 失败严禁删库。
- **内置查询与服务端日志接口**（Bearer `TELEMETRY_ADMIN_TOKEN` / `TELEMETRY_SERVER_TOKEN` 鉴权）：
  - `POST /v1/server-logs`：接收服务端结构化日志（单批 <= 100，ERROR/CRITICAL 绕过日字节熔断）；
  - `GET /v1/query/dau?days=7`：若绑定 `ANALYTICS_SQL` + `TELEMETRY_AE` 优先走 Analytics Engine SQL（严格 dataset 标识符白名单防 SQLi），失败或未绑定自动回退 D1 `telemetry_events`；
  - `GET /v1/query/top-errors?hours=24&limit=10`：`telemetry_events JOIN telemetry_error_issues` 跨 release 指纹聚类；
  - `GET /v1/query/turn?turnId=...&limit=500`：单表 `telemetry_events`（命中 `idx_events_turn_ts`，消灭 4 表 `UNION ALL`）；
  - `GET /v1/query/trace?traceId=<32-hex>&limit=500`：校验非全零 32 位 hex，命中 `idx_events_trace_ts`；
  - `GET /v1/query/summary?hours=24`：按流汇总（服务端错误以 `severity_num >= 17` 统计）。
- **向后兼容模式**：保留 `d1`、`gcp-api`、`d1+gcp-api`、`console` 以及 NestJS 自托管 Docker `gcp-stdout`。

---

## 4. 极薄共享包 `packages/telemetry` 与各端接入规范

既然底层采集全部由官方 SDK 负责，`packages/telemetry`（`@bubai/telemetry`）彻底瘦身，**不再手写队列、离线存储、堆栈解析或 Beacon 传输**，仅包含 4 个轻量模块：

1. `events.ts`：BubAI 核心业务事件字典的 TypeScript 强类型定义（见 4.1）。
2. `sanitize.ts`：统一脱敏函数，挂载进 Sentry `beforeSend` / `beforeBreadcrumb` 与 PostHog `before_send`。
3. `trace.ts`：W3C `traceparent` 与 `X-Request-Id` 轻量生成器。
4. `presets.ts`：统一导出关掉所有重功能的官方 SDK 推荐配置模板（防漏配）。

### 4.1 BubAI 核心业务事件字典（PostHog 标准命名）

命名规范：系统事件沿用 PostHog 标准（`$identify`、`$pageview`、`$screen`）；业务事件统一 `object_verb` 小写蛇形，布尔用 `is_`/`has_` 前缀，耗时用 `_ms` 后缀。

| 分类 | `event` 名称 | 触发端 | 关键 `properties` |
| :--- | :--- | :--- | :--- |
| **启动与登录** | `app_opened` | 全端 | `cold_start_ms`, `is_authenticated` |
| | `$identify` | 全端 | `$anon_distinct_id`, `auth_method` (`email \| oauth \| qr`), `$set`, `$set_once` |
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

### 4.2 Web（`apps/web`）与 Desktop WebView
- **Sentry（`@sentry/react`）精简初始化**：
  - `dsn`: `https://<web_or_desktop_key>@telemetry.bubai.app/1`（Desktop 用 `/3`）
  - `release`: `bubai-web@<tag>` / `bubai-desktop@<tauriVersion>`
  - `tracesSampleRate: 0`、`autoSessionTracking: false`、`sendClientReports: false`（不引入 `replayIntegration`）
  - `beforeSend` / `beforeBreadcrumb` 挂载 `@bubai/telemetry` 脱敏器（剥离 URL query `token`/`sign`、剥离 `/Users/<name>`、严禁采集聊天正文）。
- **PostHog（`posthog-js/dist/module.no-external`）精简初始化**：
  - `api_host: 'https://telemetry.bubai.app'`
  - 强制关闭重功能：`autocapture: false`、`disable_session_recording: true`、`disable_surveys: true`、`disable_external_dependency_loading: true`、`advanced_disable_decide: true`、`advanced_disable_feature_flags: true`、`advanced_disable_feature_flags_on_first_load: true`、`enable_heatmaps: false`、`capture_dead_clicks: false`、`capture_performance: false`、`capture_pageleave: false`。
- **SourceMap**：`vite.config.ts` 开启 `build.sourcemap: 'hidden'`，CI 构建后上传 `.map` 到 `POST https://telemetry.bubai.app/v1/sourcemaps`，公网 CDN 不暴露 `.map`。

### 4.3 Mobile（`apps/mobile`，Expo SDK 53 / RN 0.79）
- **Sentry（`@sentry/react-native`）**：
  - 指向 `https://<mobile_key>@telemetry.bubai.app/2`，关闭 `tracesSampleRate: 0`、`enableAutoSessionTracking: false`、不开启 Replay。
  - JS 异常 + Hermes 堆栈通过 CI 上传的 `.map` 在 `apps/telemetry` 实时还原；iOS 原生 C++/ObjC 闪退的完整符号表分析免费使用 **App Store Connect / Xcode Organizer**（不自建 dSYM 符号化服务）。
- **PostHog（`posthog-react-native`）**：
  - 指向 `https://telemetry.bubai.app`，配置 `preloadFeatureFlags: false`、`sendFeatureFlagEvent: false`、`captureNativeAppLifecycleEvents: true`，离线存储复用 Expo 本地文件系统或 AsyncStorage。

### 4.4 Desktop Rust Core（`apps/desktop`）& CLI Daemon（`apps/cli`）
- **Rust Core**：引入官方 `sentry` crate，指向 `https://<desktop_key>@telemetry.bubai.app/3`，自动捕获 Panic + Backtrace；同时用本地滚动文件写结构化 JSONL 到 `~/.bubai/logs/desktop.log`（单文件 `10 MB`，最多 7 天）。
- **CLI Daemon**：结构化 JSONL 滚动写入 `~/.bubai/logs/bridge.log`（所有日志带 `turn_id`），关键事件（`bridge_state_changed`、`agent_turn_finished`）用 `posthog-node` 轻量上报（支持 `BUBAI_TELEMETRY_DISABLED=1` 退出开关）。
- **Settings 一键「上传诊断日志」**：将脱敏后的最近 `2 MB`（`desktop.log` + `bridge.log` + 系统/运行时摘要）打包直传 `POST https://telemetry.bubai.app/v1/diagnostics`，返回 6 位工单号。

### 4.5 主服务端（`apps/api` NestJS）
- 不经 HTTP 回环发给 `apps/telemetry`，直接接入 `nestjs-pino` 将结构化 JSON（含 GCP `severity`、`logging.googleapis.com/trace`、`req_id`、`user_id`、`org_id`、`bubai.turn_id`）写入同一 GCP Cloud Logging 项目（与 `apps/telemetry` 共用一套 Sink 逻辑）。
- `AllExceptionsFilter` 对 5xx 输出标准 GCP `ReportedErrorEvent`，自动进入 Cloud Error Reporting。
- Prisma 慢查询日志（`> 200ms`，仅记模型、操作名与耗时，不记录参数值）。
- 所有 HTTP 请求透传 `X-Request-Id` 与 W3C `traceparent`，所有 Agent 触发链路透传 `bubai.turn_id`。

---

## 5. 安全、隐私与 50 GiB 免费额度护栏

| 维度 | 具体措施 |
| :--- | :--- |
| **隐私红线** | 客户端（`beforeSend`）+ 服务端（`SanitizeService`）**双端脱敏**：剥离 `authorization`、`cookie`、`set-cookie`、`password`、`token`、`sign`、`secret`；本地路径 `/Users/<name>` 与 `/home/<name>` 统一替换为 `~`；**绝不采集消息正文、Prompt、附件字节**。 |
| **防刷限流** | `apps/telemetry` 按 `IP + projectId` 限流（例如 60 req/min），单包上限 `256 KB`（诊断包 `5 MB`），拒绝非白名单事件与未知 `project_key`。 |
| **50 GiB 额度护栏** | 1) `apps/telemetry` 内置 **日写入字节软熔断**（默认每日 `1.2 GiB`，超过后丢弃 `posthog_event` 但保留 `client_error`，防止某版本客户端死循环一夜打爆月度额度）；<br>2) GCP Log Router 配置 Exclusion Filter 丢弃 `/healthz`、`OPTIONS` 与静态资源噪音；<br>3) GCP Billing/Monitoring 配置 **35 GiB/月写入告警**（Webhook 推 BubAI 运维频道）。 |
| **长期留存** | GCP Cloud Logging 免费保留 30 天；后续需要跨季度留存分析时，在 GCP 控制台加一条 `jsonPayload.stream="posthog_event"` 的 **Log Router Sink → BigQuery**（10 GB 存储 + 1 TB 查询/月免费），零代码改动。 |

---

## 6. GCP Log Analytics 常用 SQL（开箱即用）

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

-- 2. 近 24 小时客户端报错 Top 10（已由 apps/telemetry 反解为 TS 源码位置）
SELECT
  JSON_VALUE(json_payload.serviceContext.service) AS app,
  JSON_VALUE(json_payload.serviceContext.version) AS release,
  JSON_VALUE(json_payload.context.reportLocation.filePath) AS source_file,
  JSON_VALUE(json_payload.context.reportLocation.lineNumber) AS source_line,
  COUNT(*) AS occurrences
FROM `bubai._Default._AllLogs`
WHERE JSON_VALUE(json_payload.stream) = 'client_error'
  AND timestamp >= TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 24 HOUR)
GROUP BY 1, 2, 3, 4
ORDER BY occurrences DESC
LIMIT 10;

-- 3. 按 turn_id 串查单次 Agent 对话全链路日志
SELECT timestamp, severity, JSON_VALUE(json_payload.message) AS msg
FROM `bubai._Default._AllLogs`
WHERE JSON_VALUE(json_payload['bubai.turn_id']) = 'turn_01J...'
ORDER BY timestamp ASC;
```

---

## 7. 分阶段落地清单

### Phase 1：搭建独立 `apps/telemetry` + 极薄 `packages/telemetry`
- [x] 新建 `packages/telemetry`（强类型业务事件字典、双端复用脱敏器、W3C `traceparent` 工具、官方 SDK 精简配置预设）。
- [x] 新建 `apps/telemetry`（NestJS 11 无状态服务 + `apps/deploy-docker/telemetry/Dockerfile`）：
  - `POST /api/:projectId/envelope/`（标准 Sentry Envelope 解析 + 过滤 + R2 SourceMap 反解 + GCP `ReportedErrorEvent` 映射）；
  - `POST /e/` · `/i/v0/e/` · `/batch/` · `/capture/` · `/i/v1/analytics/events` · `/decide/` · `/flags/`（标准 PostHog v0/v1 协议兼容）；
  - `POST /v1/diagnostics` & `POST /v1/sourcemaps`（R2 接入）；
  - 双模式 Sink（`gcp-stdout` / `gcp-api` / `console`）+ 限流与日流量软熔断 + 单测（23/23 PASS）。
- [ ] 上线 `bubai-telemetry-worker` 到 Cloudflare Workers，并在 GCE `bubai-app` Caddy 挂 `telemetry.bubai.app` 反代（携带 `X-Origin-Secret`，待 Release 门禁确认后由 `bubai-team-运维` 执行）。

### Phase 2：`apps/api` 结构化日志 + Web / Desktop / CLI 接入
- [x] `apps/api` 接入 `nestjs-pino` + `X-Request-Id` / `traceparent` / `bubai.turn_id` + 5xx `ReportedErrorEvent` + Prisma 慢 SQL 日志（99/99 测试通过 + Preview 真入库 GCP）。
- [x] `apps/web` 接入 `@sentry/react` + `posthog-js/dist/module.no-external` + Vite `hidden` SourceMap 上传 CI + 静态服务/CDN 阻断 `.map` 404。
- [x] `apps/desktop` 接入 `sentry` Rust crate + `~/.bubai/logs/` 滚动落盘 + Settings 一键「上传诊断日志」（`impeccable` UI + 10 语种 `I18N_VERDICT: PASS`）；`apps/cli` 接入 `posthog-node`、`bub diagnostics upload` 与滚动日志。

### Phase 4：纯 Cloudflare Serverless 三层栈升级（D1 v2 + AE + R2 冷归档）
- [x] 新增零停机增量+幂等回填迁移 `0002_cf_telemetry_v2.sql`（统一宽表 `telemetry_events` 仅 4 克制索引 + 跨 release 指纹表 `telemetry_error_issues` + `telemetry_diagnostic_index` 原地保留）与手动后置清理脚本 `drop-legacy-v1-tables.sql`。
- [x] 升级 Worker 默认模式为 `TELEMETRY_SINK="cf"`（`Promise.allSettled` 隔离并行写入 `TELEMETRY_AE` + `TELEMETRY_PIPELINE` + `TELEMETRY_DB`），支持分批 Cron 清理 + R2 gzip NDJSON 防丢冷归档，新增 `/v1/query/trace` 并升级 `/v1/query/{dau,top-errors,turn,summary}`。
- [ ] 待人类确认发布门禁后按顺序执行：远程应用 `0002_cf_telemetry_v2.sql` → 发布 Worker v2 → 验收 `/healthz` 与 `/v1/query/*` → 手动执行 `drop-legacy-v1-tables.sql`。
