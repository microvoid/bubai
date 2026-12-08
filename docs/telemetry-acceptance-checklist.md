# BubAI 全端埋点与日志体系（方案 A）验收清单与目录结构划分

> **决策基准**：方案 A（基于 **GCP Cloud Logging + Cloud Error Reporting + Log Analytics**，零自建库，独立无状态网关 `apps/telemetry` + 极薄契约包 `packages/telemetry` + 私有 R2 存储 SourceMap / 诊断包）。  
> **关联架构文档**：[telemetry-observability-architecture.md](./telemetry-observability-architecture.md)  
> **协作纪律**：严格遵循 [docs/team/leader.md](./team/leader.md)（`dev` / `ui` 实施 → `运维 STAGE: PREVIEW` → `test` 真实 Chrome E2E & GCP 落库核验并给出 `VERDICT: PASS` + 截图证据 → 人类确认门禁后 `运维 STAGE: RELEASE` 生产发布并自动跟踪复核）。

---

## 一、核心验收标准（拒绝本地 Mock / `console.log` 交差）

所有验收项均要求**真实数据流进真实 GCP 项目**，并附可复验的截图、命令输出或查询结果作为证据。

### 1. 真实落库 GCP（基础设施与底座验收）
- [x] **A1.1 真实连接 GCP 项目**：Preview 阶段通过 `TELEMETRY_SINK=gcp-api`（`GCP_AUTH_MODE=gcloud`）真连目标 GCP 项目写入日志（`sinkHealthy: true`），严禁仅用 `console.sink.ts` 通过验收。
- [x] **A1.2 Cloud Logging 实时可查**：已通过 `gcloud logging read` 真实查到 `stream="client_error"`、`stream="posthog_event"`、`stream="diagnostic_index"`（`stream="server"` 将在 Phase 2 `apps/api` 接入后验闭环）。
- [x] **A1.3 Cloud Error Reporting 自动聚合**：`clouderrorreporting.googleapis.com` 已在目标 GCP 项目启用（`ENABLED`），真实入库的 `ReportedErrorEvent` 已被 GCP 自动归入 `errorGroups`（Web `CJOQ373m4Lu1Zw`、API 5xx `COHy5czKg6mp0QE` / `CJjozPu0icyAGg`）并保留 `serviceContext` 与 `reportLocation`。
- [x] **A1.4 Log Analytics SQL 直接可用**：目标 `_Default` 日志桶已开启 `analyticsEnabled: true` 并创建只读 BigQuery Link `bubai_default_logs`（`ACTIVE`）；3 条核心 SQL 经 BigQuery REST API 真跑全部返回 `HTTP 200` 与真实数据行（SQL 1 近 7 天分端 DAU 4 行、SQL 2 近 24h Top 报错 2 行含 `crash-probe.ts:30`、SQL 3 按 `turn_id` 串查全链路 5 行）。

### 2. 官方 SDK 真实上报 + 零外连 + JS SourceMap 在线反解
- [x] **A2.1 零外连核验（Chrome Network 截图）**：真实 Chrome 打开 `http://127.0.0.1:4100/demo/`，全部 HTTP(S) 请求 100% 仅打向 `127.0.0.1:4100`（`/api/1/envelope/` 与 `/e/` 全 `200`），**零请求发往 `sentry.io`、`posthog.com` 或外部 CDN**。
- [x] **A2.2 Sentry 压缩堆栈在线反解**：
  - 使用 Vite 生产构建（`sourcemap: 'hidden'`，产出 `index-DiS_3x7q.js` + `.map` 上传私有 R2，公网直访 `.js.map` 返回 **`404`**）；
  - Chrome 触发真实压缩报错 → GCP 日志 `reportLocation` 已在线反解为 **`src/crash-target.ts:7`** 与调用栈 `src/main.ts:148:5`。
- [x] **A2.3 PostHog 真实行为事件闭环**：真实 Chrome 触发 `message_sent`（含 `$set`），修复了浏览器 `before_send` 误脱敏传输 `properties.token` 导致 `401` 的真实集成 Bug 后，复验 `/e/` 返回 `200` 并成功写入真实 GCP（且写密钥已在网关剥离无残留）。
- [x] **A2.4 高噪/重型能力双层拦截实证**：
  - Sentry `transaction` / `session` / `replay_event` 等 14 类噪音返回 `200` 且不写入 GCP、不计写入字节；
  - PostHog `POST /decide/`、`POST /flags/` 返回静态禁用配置；`/s/` 静默丢弃；
  - `$autocapture` 等 6 类高噪事件均被拦截，GCP 零落库。

### 3. 四端 + Server 全链路覆盖与单 ID 串查
- [x] **A3.1 Server（`apps/api`）**：
  - 接入 `nestjs-pino` 结构化 JSON 日志（`apps/api/src/logging/`），自动带 `severity`、`req_id`、`user_id`、`org_id`、`bubai.turn_id`、`logging.googleapis.com/trace`（支持 GCE `stdout` 与 Preview `API_GCP_LOG_SINK=gcp-api` 双模式）；
  - 5xx 异常自动输出标准 GCP `ReportedErrorEvent` 并真入库 GCP（`insertId: 1ohmsjdfcbukdp`，自动归入 `errorGroup: COHy5czKg6mp0QE`；Search 5xx `insertId: 13pm6jxg19sew1x` 归入 `CJjozPu0icyAGg`）；
  - Prisma 慢查询（`> 200ms`，实测 `BUBAI_DB_FAULT_READ_MS=250`）输出结构化 `WARNING` 日志（`event="db_slow_query"`，`253.62 ms`，零原始 SQL 与参数明文）；
  - 全部 26 个测试文件 / 99 用例（含 `logging.spec.ts`）、typecheck、eslint（本模块 0 error）、`lint-architecture`、`depcruise`、build 全绿。
- [x] **A3.2 Web（`apps/web`）**：
  - 接入 `@sentry/react`、`posthog-js/dist/module.no-external`、Vite `build.sourcemap: 'hidden'`（302 份 `.map` 传私有 R2；`scripts/upload-web-cdn.mjs` 跳过 `.map` 且 `apps/api/src/main.ts` 显式阻断 `*.map` 返回 **`404`**）；
  - 真实 Chrome 抓包 62 条请求 **0 条外连**，`X-Request-Id` 与 `traceparent` 缺失 0 条；真实压缩产物触发 `crash-probe.ts` 报错在线反解至 **`src/shared/telemetry/crash-probe.ts:30`** 并归入 `errorGroups: CJOQ373m4Lu1Zw`。
- [x] **A3.3 PC Desktop（`apps/desktop`）& CLI（`apps/cli`）**：
  - `apps/desktop/src-tauri`：接入 `sentry` crate（projectId=3）+ `~/.bubai/logs/desktop.log` 滚动落盘（10 MB / 7 天）+ `upload_diagnostics` Tauri command（脱敏 <=2 MB `.tar.gz`），`cargo test` **38/38 PASS**；
  - `apps/cli`：接入 `~/.bubai/logs/bridge.log` 滚动落盘 + `posthog-node` 上报（兼容 PostHog Capture V1 `POST /i/v1/analytics/events` + Bearer 鉴权）+ `bub diagnostics upload` + 优雅退出刷盘；实测 `BUBAI_TELEMETRY_DISABLED=1` 零网络请求，真传 R2 返回工单 **`5EL2DR`** 并落 GCP `diagnostic_index`（`1unlk5mg1d6tonn`）；
  - Desktop Settings 内 `DesktopDiagnosticsSection`（`bubai-team-ui` + `bubai-team-i18n` 10 语种 `I18N_VERDICT: PASS`）真实 Chrome 验收通过：`zh-CN` 点击上传得真实工单号 **`27T9P4`**（`4qfa4hekl9c5`）且复制显示「已复制」，`de` 得 **`VE3KUA`**（`kb059rf8w4wx8`）显示 `Kopiert`，卡片与整页零溢出（`854=854` / `1600=1600`）。
- [x] **A3.4 Mobile（`apps/mobile` · Phase 3）**：
  - 已无冲突接入 `apps/mobile/src/services/telemetry.ts`（`@sentry/react-native` projectId=2 + `posthog-react-native` + `createMobileTracedFetch`，接线 `_layout.tsx` / `BubaiProvider.tsx` / `useMessageActions.ts`），`pnpm --filter @bubai/mobile typecheck` 0 error、`telemetry.test.ts` **6/6 PASS**（87 expect）；*注：原生 iOS/Android TF 真机冷启冒烟待下次 Mobile Release 打包时补录*。
- [x] **A3.5 单 ID 全链路串查实证（关键验收）**：
  - 针对统一 `turn_id = "turn_phase2_e2e_1796672370"`，通过**一条** `gcloud logging read` 及 BigQuery Log Analytics SQL 3 一次性拉回跨 **`bubai-api`（`13pm6jxg19sew1x`）→ `bubai-web`（`eq1xp9g2qe2in2` 反解至 `crash-probe.ts:30`）→ `bubai-desktop`（`TC2YCE`/`3JCPDW`/`27T9P4`/`VE3KUA`）→ `bubai-cli`（`1es6kamfkzg7z8` `agent_turn_finished`）** 完整全链路时间线。

### 4. 故障隔离 + 隐私红线 + $0 免费额度护栏
- [x] **A4.1 故障隔离验证**：停止 Preview `apps/api`（`:4020` `connection refused`）期间，向独立 `apps/telemetry`（`:4100/api/1/envelope/`）上报模拟 502 错误依然返回 `200` 并真入库 GCP（`eventId: faa6d202723fb13f2a647bc1b273a0a3`，`insertId: kkxe9kg1daidz0`），随后重启 `:4020` 恢复健康。
- [x] **A4.2 隐私与脱敏红线实测**（Phase 1 + Phase 2 均实测通过）：
  - 构造含敏感字段的测试请求（Header 含 `Authorization: Bearer ...` / `Cookie`、URL 含 `?token=...&sign=...`、错误上下文含本机路径 `/Users/bytedance/...`、模拟聊天正文 `message_content`/`prompt`）；
  - 验收证据：客户端 `beforeSend` 与网关 `SanitizeService` 双端脱敏生效，**最终入库 GCP 的日志与 R2 解压核验的诊断包中均零真实密钥/本机路径/消息正文泄漏**（敏感 Bearer 值替换为 `Bearer [REDACTED]`、`/Users/bytedance` 替换为 `~`）。
- [x] **A4.3 防刷限流与体积上限**（Phase 1 已实测通过）：
  - 单包超过 `256 KB`（含 gzip 解压防 zip-bomb 超限）被网关 `413` 拒绝；
  - 未知/非法 `sentry_key`、PostHog `api_key`（含 Capture V1 Bearer）、CI/诊断 Token 均被 `401` 拒绝；
  - 同 IP + projectId 高频压测触发 `429` 限流。
- [x] **A4.4 日写入软熔断（防打爆 50 GiB 免费额度）**（Phase 1 已实测通过）：
  - 在隔离端口 `4101` 将 `TELEMETRY_DAILY_BYTE_BUDGET` 设为 `100` 字节实测：超额后 `/healthz` 返回 `circuitOpen: true`，后续 `posthog_event` 被丢弃（`droppedEventsCount` 递增），而 **`client_error` 依然放行入库**。
- [x] **A4.5 GCP 侧成本护栏配置**：
  - Cloud Logging `_Default` Sink 已生效 Exclusion Filter `bubai-drop-healthz-and-options`（排除 `/healthz`、`OPTIONS` 与静态资源探针）；
  - Cloud Monitoring 已启用两条预算告警策略：**日写入 > 1.15 GiB**（`alertPolicies/3482376860012315885`）与 **30 天滚动写入 > 35 GiB**（`alertPolicies/15999635697207078936`）；*注：项目当前未配置 Notification Channel，上线前绑定 Webhook/邮件通道即可推送通知*。

### 5. 团队交付门禁与分阶段验收签收表

| 阶段 | 交付范围 | 负责角色（串并行纪律） | 必交验收证据 | 签收状态 |
| :--- | :--- | :--- | :--- | :---: |
| **Phase 1** | `packages/telemetry` + `apps/telemetry` + GCP 真实写入 + SourceMap 反解 + 护栏 | `dev` → `运维 (PREVIEW)` → `test` | 单测全绿（14+23，含 PostHog Capture V1 回归）；Preview `/healthz` 正常；真实 Chrome `@sentry/browser` 进 GCP 自动生成 `errorGroups` 且还原 `src/crash-target.ts:7`；真实 `posthog-js` 进 GCP 零外连；脱敏/限流/413/429/软熔断 A4.4 实证通过 | [x] |
| **Phase 2** | `apps/api` Pino 链路日志 + `apps/web` / `apps/desktop` / `apps/cli` 接入 + Settings 诊断上传入口 + 10 语种 i18n | `dev` → `ui`（`bubai-ui-impeccable`）→ `i18n`（`bubai-i18n-glossary`）→ `运维 (PREVIEW)` → `test` | `I18N_VERDICT: PASS`（17×10=170 条）；Chrome 62 请求 0 外连；`apps/web` 报错反解至 `crash-probe.ts:30`（`CJOQ373m4Lu1Zw`）；Desktop 诊断上传 `zh-CN`（`27T9P4`）& `de`（`VE3KUA`）零溢出截图；单 `turn_id` 跨 Web/API/CLI/Desktop GCP 串查 + Log Analytics 3 条 SQL 真跑 200；**`VERDICT: PASS`** | [x] |
| **Phase 3** | `apps/mobile` 接入（无冲突合入）+ GCP Log Analytics Link & 3 条 SQL 实证 + 预算告警固化 | `dev` → `运维 (PREVIEW)` → `test` | Mobile `typecheck` 0 error、`telemetry.test.ts` 6/6 PASS；GCP `bubai_default_logs` Link `ACTIVE` 且 3 条核心 SQL 真跑返回 4/2/5 行；*注：Mobile TF 原生真机冒烟随下次发包执行* | [x] |
| **Release 1** | 部署 `bubai-telemetry-worker` 至 Cloudflare Workers（GCP Workload Identity Federation：Direct JWKS + STS + IAM Credentials，零静态 GCP SA 私钥，不触碰 `constraints/iam.disableServiceAccountKeyCreation`）+ GCE `bubai-app` Caddy 反代 `telemetry.bubai.app`（`X-Origin-Secret` 防绕过）+ 同步上线 `apps/api` & `apps/web` + 绑定告警通知通道 | 人类确认门禁后 → `运维 (RELEASE)` → `leader` 自动跟踪复核 | 待人类确认工作树提交边界与 `STAGE: RELEASE` 授权后执行 | [ ] |

---

## 二、全仓库目录结构划分

基于 BubAI 现有 monorepo 规范（`apps/*`、`packages/*`、`scripts/*`、`.github/workflows/*`、`tests/*`），采用 **「极薄公共契约包 + 独立无状态采集网关 + 各端最小侵入薄接入层」** 的分层结构。

### 1. 新增公共契约包：`packages/telemetry`（`@bubai/telemetry`）
职责：全仓库唯一协议与脱敏单一事实来源（SSOT），**不写任何采集队列/离线缓存/Beacon 传输轮子**，供 `apps/telemetry`、`apps/api`、`apps/web`、`apps/cli`、`apps/mobile` 共享。

```text
packages/telemetry/
├── package.json                      # @bubai/telemetry（exports: ".", "./events", "./sanitize", "./trace", "./presets", "./gcp-schema"）
├── tsconfig.json
└── src/
    ├── index.ts                      # 统一导出入口
    ├── types.ts                      # TelemetryApp ('web'|'mobile'|'desktop'|'cli'|'api')、ProjectId (1..4)、StreamType 等基础类型
    ├── events.ts                     # PostHog 标准业务事件字典 + 强类型 EventPropsMap（app_opened / message_sent / agent_turn_* 等）
    ├── gcp-schema.ts                 # GCP Cloud Logging 结构化记录与 ReportedErrorEvent 共享 TypeScript 契约（api 与 telemetry 零漂移）
    ├── sanitize.ts                   # 双端复用脱敏器（剥离 token/cookie/authorization/sign、替换 /Users/<name> → ~、阻断消息正文）
    ├── sanitize.test.ts              # 脱敏红线单元测试
    ├── trace.ts                      # W3C traceparent 生成/解析 + X-Request-Id + bubai.turn_id 统一请求头常量与工具
    ├── trace.test.ts                 # 链路 ID 解析/透传单元测试
    └── presets.ts                    # 官方 Sentry / PostHog SDK 精简防呆预设（默认关闭 Replay/Tracing/Autocapture/Decide）
```

### 2. 新增独立无状态网关：`apps/telemetry`（`@bubai/telemetry-server`）
职责：主生产形态为 **Cloudflare Worker（`bubai-telemetry-worker`，纯 Web 标准、零 Node 依赖、直绑私有 R2 `cyber-express`，配置位于 `apps/deploy-cloudflare/bubai-telemetry-worker.toml`）+ GCE `bubai-app` Caddy 反向代理入口（`telemetry.bubai.app` + `X-Origin-Secret`）**；同时保留独立 NestJS 11 服务（端口 `4100`、`apps/deploy-docker/telemetry/Dockerfile`）作为可选自托管兼容模式，承接四端官方 SDK 流量、在线反解 SourceMap、落私有 R2 诊断包并统一输出到 GCP Cloud Logging。

```text
apps/telemetry/
├── package.json                      # @bubai/telemetry-server（含 worker:dev / worker:dry-run / worker:deploy / worker:test）
├── tsconfig.json
├── nest-cli.json
├── vitest.config.ts
└── src/
    ├── worker/                       # [主生产] 100% 纯 Web 标准 Cloudflare Worker 实现
    │   ├── index.ts                  # 全协议路由、CORS、ORIGIN_SECRET 校验、ctx.waitUntil 异步刷写
    │   ├── types.ts                  # 内联 R2BucketLike / ExecutionContextLike / TelemetryWorkerEnv
    │   ├── crypto-utils.ts           # 纯 WebCrypto RS256 GCP WIF 两跳换票（Direct JWKS + STS + IAM Credentials，零静态 SA 私钥）与 SA JSON 兼容、DecompressionStream 防 zip-bomb、常量时间比较
    │   ├── sentry-envelope.ts        # 纯 Uint8Array Sentry Envelope 解析器 + 14 类噪音过滤
    │   ├── posthog-decoder.ts        # PostHog v0 / Capture V1 解码（gzip-js/base64/form/Bearer）
    │   ├── gcp-mapper.ts             # Sentry → GCP ReportedErrorEvent；PostHog → posthog_event
    │   ├── symbolicate.ts            # R2 Binding 拉取 .map + 小容量 LRU（max=3 / 16 MiB 上限防 OOM）在线反解
    │   ├── budget-guard.ts           # 滑窗限流 + 日写入字节软熔断（丢埋点保报错）
    │   ├── gcp-logging.ts            # GCP Cloud Logging entries:write 批量写入（首选 WIF，不触碰 constraints/iam.disableServiceAccountKeyCreation；兼容 SA JSON / 静态 Token）与 console Sink
    │   └── worker.spec.ts            # Worker 单测（WebCrypto RS256 WIF/SA、R2 SourceMap、PostHog v0/V1、护栏）
    ├── main.ts                       # [自托管兼容] NestJS 11 + rawBody + gzip/deflate 解压 + CORS + Port 4100
    ├── app.module.ts                 # 根模块装配
    ├── config/
    │   ├── env.schema.ts             # Zod 环境变量校验（project keys / PostHog keys / CI token / R2 / Sink / 限流与日软熔断阈值）
    │   └── telemetry-config.service.ts
    ├── ingest/                       # 标准协议兼容接入层（薄 Controller + 独立解析/鉴权）
    │   ├── ingest.module.ts
    │   ├── sentry/
    │   │   ├── sentry.controller.ts          # POST /api/:projectId/envelope/ & /store/
    │   │   ├── sentry-auth.guard.ts          # X-Sentry-Auth / ?sentry_key= 与 projectId(1..4) 校验
    │   │   ├── sentry-envelope.parser.ts     # 标准 Sentry Envelope NDJSON（含字节长度帧）解析器 + 非 event 类型过滤
    │   │   └── sentry-envelope.parser.spec.ts
    │   ├── posthog/
    │   │   ├── posthog.controller.ts         # POST /e/ /i/v0/e/ /batch/ /capture/；静态兜底 /decide/ /flags/ /s/
    │   │   ├── posthog-payload.decoder.ts    # 兼容 gzip-js / base64 / JSON / 单条与 batch 数组，过滤高噪事件
    │   │   └── posthog-payload.decoder.spec.ts
    │   ├── diagnostics/
    │   │   └── diagnostics.controller.ts     # POST /v1/diagnostics（PC/CLI 脱敏诊断包 <=5MB → R2 + 写诊断索引日志，返回 6 位工单号）
    │   ├── sourcemaps/
    │   │   └── sourcemaps.controller.ts      # POST /v1/sourcemaps（CI Bearer Token 上传 .map → 私有 R2）
    │   └── health/
    │       └── health.controller.ts          # GET /healthz（返回服务健康、Sink 模式、当日字节计量与软熔断状态）
    ├── pipeline/                     # 核心处理管道（流控 → 二次脱敏 → 反解 → GCP 映射）
    │   ├── pipeline.module.ts
    │   ├── budget-guard.service.ts           # IP + projectId 限流 & 日写入字节软熔断（超阈丢埋点保报错）
    │   ├── budget-guard.service.spec.ts
    │   ├── sanitize.service.ts               # 网关侧强制二次脱敏（复用 @bubai/telemetry/sanitize）
    │   ├── symbolicate.service.ts            # 按 release 从 R2 拉取 .map + 内存 LRU 缓存 + @jridgewell/trace-mapping 在线还原堆栈
    │   ├── symbolicate.service.spec.ts
    │   ├── gcp-mapper.service.ts             # Sentry Event → GCP ReportedErrorEvent；PostHog Event → posthog_event
    │   └── gcp-mapper.service.spec.ts
    ├── storage/                      # 私有 R2 工件存储层
    │   ├── storage.module.ts
    │   └── r2-artifact.service.ts            # 读写 R2：sourcemaps/<release>/<file>.map 与 diagnostics/<YYYY-MM-DD>/<ticket>.tar.gz
    └── sinks/                        # 可插拔存储底座（未来切 CLS / ClickHouse / 真 Sentry 仅增 Sink，四端零改）
        ├── sinks.module.ts
        ├── sink.interface.ts                 # TelemetrySink 接口（write / flush / getStatus）
        ├── gcp-stdout.sink.ts                # GCE 生产默认：结构化 JSON 直出 stdout（Ops Agent / gcplogs 零凭证采集）
        ├── gcp-api.sink.ts                   # Preview / 非 GCE 宿主机：@google-cloud/logging 批量直写 GCP Cloud Logging
        └── console.sink.ts                   # 仅本地离线开发调试，严禁用于验收
```

### 3. 各业务端最小侵入改动落点（对齐各端现有代码风格）

#### A. 主业务服务端：`apps/api`（Phase 2）
```text
apps/api/src/
├── logging/                              # [新增] 服务端结构化日志与链路上下文模块
│   ├── logging.module.ts                 # nestjs-pino 配置（GCP severity + redact + trace 字段映射）
│   ├── request-context.middleware.ts     # 透传/生成 X-Request-Id、W3C traceparent，注入 AsyncLocalStorage
│   └── gcp-error-reporter.ts             # 5xx 异常映射为标准 GCP ReportedErrorEvent（共用 @bubai/telemetry/gcp-schema）
├── common/
│   ├── filters/http-exception.filter.ts  # [修改] 5xx 统一走 gcp-error-reporter 输出（带 reqId / userId / turnId）
│   └── interceptors/db-metrics.interceptor.ts # [修改] 增加 Prisma 慢查询 (>200ms) 结构化 WARN 日志（不记录参数明文）
├── realtime/                             # [修改] WS 建连/断连与 Agent Turn 调度全链路透传 bubai.turn_id
└── config/env.schema.ts                  # [修改] 新增 LOG_LEVEL / SLOW_QUERY_MS / GCP_PROJECT_ID 配置项
```

#### B. Web 与 Desktop WebView：`apps/web`（Phase 2）
```text
apps/web/
├── vite.config.ts                        # [修改] build.sourcemap: 'hidden'（生产生成 .map 供上传 R2，但不发公网 CDN）
└── src/
    ├── main.tsx                          # [修改] 入口最早期调用 initWebTelemetry() 并包裹 Sentry.ErrorBoundary
    ├── shared/
    │   ├── telemetry/                    # [新增] Web & Desktop WebView 共用薄封装
    │   │   ├── index.ts                  # initWebTelemetry / trackEvent / identifyUser / resetTelemetry
    │   │   ├── sentry.ts                 # @sentry/react 精简初始化（自动识别 Web=project 1 / Desktop=project 3）
    │   │   ├── posthog.ts                # posthog-js/dist/module.no-external 精简初始化（强制关闭所有重功能）
    │   │   └── fetch-trace.ts            # 统一给 API 请求注入 X-Request-Id 与 W3C traceparent
    │   └── desktop-bridge.ts             # [修改] 增加 uploadDiagnostics() Tauri invoke 桥接
    └── features/
        └── desktop/
            ├── DesktopDiagnosticsSection.tsx # [新增 · bubai-team-ui 负责] 一键「上传诊断日志」组件 + 6 位工单号复制交互
            └── DesktopPreferences.tsx    # [修改] 挂载 DesktopDiagnosticsSection（遵守 data-testid 契约）
```

#### C. Desktop Rust Core：`apps/desktop`（Phase 2）
```text
apps/desktop/src-tauri/
├── Cargo.toml                            # [修改] 添加 sentry crate（仅 panic/backtrace）与滚动日志依赖
└── src/
    ├── telemetry.rs                      # [新增] sentry-rust 初始化（project 3）+ ~/.bubai/logs/desktop.log 滚动落盘（10MB / 7天）
    ├── commands/
    │   ├── diagnostics.rs                # [新增] 收集脱敏后最近 2MB 日志 (desktop.log + bridge.log + 运行时摘要) 上传 /v1/diagnostics
    │   └── mod.rs                        # [修改] 导出 diagnostics 模块
    ├── bridge_supervisor.rs              # [修改] Bridge 启动/重连/异常退出写结构化 JSONL 日志（带 turn_id）
    └── lib.rs                            # [修改] 启动初始化 telemetry::init() 并注册 upload_diagnostics command
```

#### D. CLI Daemon：`apps/cli`（Phase 2）
```text
apps/cli/src/
├── telemetry/                            # [新增] CLI 本地滚动日志与轻量 PostHog 上报
│   ├── logger.ts                         # ~/.bubai/logs/bridge.log 结构化 JSONL 滚动写入（10MB / 7天，带 turn_id）
│   ├── reporter.ts                       # posthog-node 轻量上报（bridge_state_changed / agent_turn_finished；尊重 BUBAI_TELEMETRY_DISABLED=1）
│   └── logger.test.ts                    # 滚动截断、路径脱敏与关闭开关单测
├── daemon.ts                             # [修改] 接入结构化日志与 bridge / turn 关键事件埋点
└── index.ts                              # [修改] 退出前优雅 shutdown() 刷盘，并补充 `bub diagnostics upload` 命令
```

#### E. Mobile：`apps/mobile`（Phase 3 · 与当前未提交改动隔离）
```text
apps/mobile/src/
└── services/
    ├── telemetry.ts                      # [新增 · Phase 3] @sentry/react-native (project 2) + posthog-react-native 精简初始化与事件封装
    └── telemetry.test.ts                 # [新增 · Phase 3] 脱敏与事件映射单测
```

### 4. 部署编排、CI 脚本与自动化验收文件
```text
scripts/
├── upload-sourcemaps.mjs                 # [新增] CI 上传 hidden .map 到 POST /v1/sourcemaps（独立于公网 R2 Web CDN）
└── verify-telemetry-gcp.mjs              # [新增] 真连 GCP 核验脚本（发 Sentry/PostHog 测试包 + 查 GCP Logging 验证入库与反解）

apps/deploy-cloudflare/
└── bubai-telemetry-worker.toml           # [主生产] Cloudflare Worker 配置（bubai-telemetry-worker + R2_BUCKET 绑定 + GCP WIF 非敏感配置）

apps/deploy-docker/
├── telemetry/
│   ├── Dockerfile                        # [自托管兼容] 独立多阶段轻量镜像（Node 22，端口 4100，内置 HEALTHCHECK /healthz）
│   └── docker-compose.telemetry.yml      # [自托管兼容] GCE bubai-app 可选 Docker telemetry 容器编排（Port 4100）
└── gce/
    ├── Caddyfile.telemetry.snippet       # [主生产] telemetry.bubai.app 反代 Cloudflare Worker（含 X-Origin-Secret 与 *.map 404）
    └── gcp-guardrails.md                 # [新增] GCP Exclusion Filter（排除 /healthz）+ 35 GiB 告警配置 + 3 张看板 SQL

.github/workflows/
├── deploy-telemetry.yml                  # [主生产] Cloudflare Workers wrangler@4 deploy 流水线（tag: telemetry-v* + 可选 sync_secrets，同步 GCP_WIF_SIGNING_KEY 并兼容保留 GCP_SERVICE_ACCOUNT_JSON）
├── deploy-production.yml                 # [修改 · Phase 2] Web 构建后自动调 upload-sourcemaps.mjs（确保 .map 不传公网 CDN）
└── desktop-release.yml                   # [修改 · Phase 2] Desktop 构建注入 release/DSN 并上传 WebView SourceMap

tests/
└── e2e/
    └── telemetry-preview.e2e.test.ts     # [新增] Preview 端到端契约测试（配合 bubai-team-test 真实 Chrome 验收）
```

---

## 三、UI / E2E 关键契约预留（先定契约防返工）

针对 Phase 2 中 `bubai-team-dev`、`bubai-team-ui`、`bubai-team-test` 协作触碰的 Desktop Settings「上传诊断日志」模块，提前锁定 DOM 与接口契约：

| 契约项 | 约定值 |
| :--- | :--- |
| Tauri Command | `upload_diagnostics` → 返回 `{ ticketId: string; uploadedBytes: number; uploadedAt: string }` |
| 网关接口 | `POST /v1/diagnostics` → 返回 `201 { ok: true, ticketId: "<6位字母数字>", key: "diagnostics/..." }` |
| `data-testid`（上传触发区） | `diagnostics-upload-section` / `diagnostics-upload-btn` |
| `data-testid`（结果与工单号） | `diagnostics-ticket-id` / `diagnostics-copy-btn` / `diagnostics-upload-error` |
| 串并行纪律 | 先 `bubai-team-dev` 落 Rust command + `desktop-bridge.ts` 类型与接口 → 再串行交 `bubai-team-ui`（固定 `--session "bubai-ui-impeccable"`）打磨组件视觉与交互 |
