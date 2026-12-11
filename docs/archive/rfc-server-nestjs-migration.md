# RFC: `apps/server` 迁移至 `apps/api`（NestJS + Node.js + OpenAPI）架构设计规范

> **状态**：Draft / Ready for Execution  
> **迁移策略**：**双目录并行构建 + 一次性切换收口**——迁移全过程 `apps/server` 保持不动（作为线上兜底与行为基线），全部 NestJS 新代码落盘至 **`apps/api`**（`@bubai/api`）；待全量单测、56 个 API E2E、UI E2E 与压测通过后，切换构建/Docker/CI 并**物理删除 `apps/server`**。  
> **核心目标**：
> 1. 在 `apps/api` 中使用 **NestJS** 及标准分层与设计模式重建服务端，彻底告别 5,825 行的单文件 `apps/server/src/main.ts`；
> 2. 全面切换至 **Node.js 22 LTS（ESM）**，移除所有 Bun 运行时与 `bun:*` 强绑定；
> 3. 建立以 **NestJS OpenAPI** 为核心的接口契约、入参校验与文档/SDK 生成体系；
> 4. **强制 Class-First 工程规范 + 自动化 Lint 门禁**：全量按 NestJS 面向对象与 DI 风格实现，由 ESLint + 架构检查脚本 + `dependency-cruiser` 强约束。

---

## 目录

1. [现状盘点与核心痛点](#1-现状盘点与核心痛点)
2. [关键架构决策](#2-关键架构决策)
3. [NestJS Class-First 编码铁律](#3-nestjs-class-first-编码铁律)
4. [去 Bun 化完整替换清单](#4-去-bun-化完整替换清单)
5. [精细化目录与文件树规范](#5-精细化目录与文件树规范)
6. [现有 24 个源码文件到 NestJS Class 的完整映射](#6-现有-24-个源码文件到-nestjs-class-的完整映射)
7. [基础设施层逐模块设计（6 个模块）](#7-基础设施层逐模块设计6-个模块)
8. [业务域逐模块设计（13 个模块）](#8-业务域逐模块设计13-个模块)
9. [事件总线规范（消除循环依赖）](#9-事件总线规范消除循环依赖)
10. [NestJS OpenAPI 契约体系设计](#10-nestjs-openapi-契约体系设计)
11. [Workspace 依赖、构建、Docker 与 CI 改造](#11-workspace-依赖构建docker-与-ci-改造)
12. [分阶段迁移实施路线图](#12-分阶段迁移实施路线图)
13. [高风险踩坑点与兼容策略](#13-高风险踩坑点与兼容策略)
14. [验收标准与回归清单](#14-验收标准与回归清单)

---

## 1. 现状盘点与核心痛点

### 1.1 代码规模与结构现状

当前 `apps/server/src` 共 37 个 TypeScript 文件（24 个业务源码 + 13 个测试文件，总计约 10,838 行）：

| 维度 | 现状 |
| --- | --- |
| **入口单文件** | `src/main.ts` 高达 **5,825 行**，承载全部 63 个 HTTP 路由、3 类 WebSocket 生命周期、Better Auth 挂载、租户隔离中间件、Agent 调度、轮询任务、静态资源托管与优雅退出 |
| **HTTP 框架** | Hono 4.7（仅 3 个子路由抽离为函数工厂：`solo.ts`、`profile-status.ts`、`message-reminders.ts`） |
| **运行时** | Bun 1.3（`Bun.serve`、`Bun.file`、`Bun.write`、`Bun.gzipSync`、`S3Client` from `bun`、`import.meta.dir`、`bun:test`） |
| **数据库层** | `@buzz-botmux/db`（Drizzle ORM + PostgreSQL `pg` / 本地 PGlite） |
| **认证鉴权** | `@bubai/auth`（Better Auth 1.7 + Cookie / Bearer / OTP / Org / API Key `bot_` & `bot-server_`） |
| **Agent 适配层** | `src/adapters/*`：`AgentDispatcher` + `BotmuxAgentAdapter` / `BotGatewayAdapter` / `WebhookAgentAdapter` |
| **实时通信** | 原生 RFC 6455 WebSocket：`/ws`（聊天）、`/ws/bot`（Bot Gateway Socket Mode）、`/api/terminal-proxy/:sessionId/*`（终端透传） |
| **API 契约** | 无 OpenAPI 规范；入参校验散落在路由内手写 `if/typeof/regex`，响应结构未 DTO 化 |

### 1.2 Workspace 依赖就绪度检查

| 依赖包 | 模块规范 | 当前 Node.js 就绪度 | 迁移前置动作 |
| --- | --- | --- | --- |
| `@bubai/auth` | `"type": "module"` | **已就绪**（`tsc` 编译输出 `dist/*.js`，测试用 `tsx --test`） | 无需大改 |
| `@bubx/bot-adapters` | `"type": "module"` | **基本就绪**（`esbuild` 构建 `--platform=node --format=esm --target=node22` 到 `dist/`） | 测试仍使用 `bun:test`，可随测试迁移调整 |
| `@buzz-botmux/db` | `"type": "module"` | **未就绪**：`package.json` 直接 `"main": "./src/index.ts"`，无 `build` 脚本，依赖 Bun 直接执行 TS | **必须补充 `build` 脚本与 `exports`（输出 `dist/`）** |

---

## 2. 关键架构决策

### 2.1 Node.js 版本与模块格式（ESM）

- **目标版本**：**Node.js 22 LTS**（与当前开发环境 `v22.23.1`、`Dockerfile` builder `node:22-bookworm-slim`、`@bubx/bot-adapters` 的 `engines.node >= 22` 完全对齐）。
- **模块格式**：保持 `"type": "module"`（ESM）。`@bubai/auth`、`@buzz-botmux/db`、`@bubx/bot-adapters` 均为纯 ESM 包；NestJS 11 原生支持 ESM。
- **编译器选型**：使用 **`@nestjs/cli` + SWC（`@swc/core`）** 进行开发热重载与生产构建，辅以 `tsc --noEmit` 做全量类型检查。
  - `tsconfig.json` 必须开启：
    ```json
    {
      "compilerOptions": {
        "module": "NodeNext",
        "moduleResolution": "NodeNext",
        "experimentalDecorators": true,
        "emitDecoratorMetadata": true,
        "target": "ES2022"
      }
    }
    ```
  - **DI 元数据铁律**：所有通过 NestJS 构造器注入的类（`Service`、`Policy`、`Mapper`、`Adapter`、`Guard` 等）以及 DTO，**严禁使用 `import type`**，否则 `emitDecoratorMetadata` 无法生成 `design:paramtypes` 导致运行时注入失败。

### 2.2 HTTP 底层适配器：Fastify vs Express

| 维度 | `@nestjs/platform-fastify`（推荐） | `@nestjs/platform-express`（备选） |
| --- | --- | --- |
| **性能与吞吐** | 更高，更契合 200 并发压测与低延迟预算 | 足够稳健，略低于 Fastify |
| **Gzip 压缩** | `@fastify/compress`（`threshold: 1024`） | `compression` 中间件 |
| **文件上传** | `@fastify/multipart`（流式内存友好） | `multer`（内置拦截器） |
| **Better Auth 集成** | `/api/auth/*` 作用域跳过默认 JSON body parser，直接交 `toNodeHandler(auth)` | `app.all('/api/auth/*', toNodeHandler(auth))` 挂在 body parser 前，零摩擦 |
| **静态前端托管** | `@fastify/static` + SPA fallback | `express.static` + SPA fallback |
| **OpenAPI UI** | `@nestjs/swagger` + `@fastify/static`（或 Scalar UI） | `@nestjs/swagger` 开箱即用 |

> 所有业务模块（Controller / Service / Guard / Interceptor / Filter）均面向 NestJS 抽象编程，与底层 HTTP Adapter 解耦；仅 `main.ts`、`BetterAuthMiddleware`、`UploadsController` 感知具体 Adapter。

### 2.3 WebSocket 架构（严禁切换 Socket.IO）

所有客户端（`apps/web`、`apps/mobile`、`apps/desktop`、`packages/chat-client`、`packages/bot-adapters`）均使用**标准原生 WebSocket（RFC 6455）**，并在升级握手阶段依赖 URL query `?token=` 与 Cookie 鉴权。

- 统一使用 **`ws`**（`WebSocketServer({ noServer: true })`）封装为 NestJS `@Injectable()` 类 `WsUpgradeDispatcher`，挂载至底层 `http.Server` 的 `'upgrade'` 事件；
- 三条 WS 通道各自独立为专门的 `@Injectable()` Gateway Class：`ChatWsGateway`（`/ws`）、`BotWsGateway`（`/ws/bot`）、`TerminalProxyWsGateway`（`/api/terminal-proxy/:sessionId/*`）；
- 抽象 `GatewaySocket` 接口替换 `ServerWebSocket<BotGatewayWsData>`，让 `BotGatewayAdapter` 与具体底层 socket 实现彻底解耦。

---

## 3. NestJS Class-First 编码铁律

为防止重构过程中退化回“一堆工具函数 + 薄壳 Controller”，所有参与实施的人员与 Agent 必须严格遵守以下规范：

1. **禁止编写顶层过程式业务函数**：
   - 严禁在 `src/` 下新增或保留 `export function doSomething(db, ...)`、`export function formatXxx(...)`、`export function canAccessXxx(db, ...)` 等过程式辅助函数；
   - 任何涉及 **数据库读写、权限判定、配置读取、状态维护、外部 HTTP/WS 调用、数据格式化/DTO 映射、领域规则计算** 的逻辑，必须封装为带 `@Injectable()` 装饰器的 **Class**，并通过构造器 DI 注入依赖。
2. **明确的 Class 角色分层（每种后缀对应唯一职责）**：
   - `*.module.ts`：模块边界声明，严格控制 `exports`，禁止跨模块直接访问对方内部未导出的 Provider；
   - `*.controller.ts`：**薄控制层**，只负责路由声明、OpenAPI 装饰器、DTO 接收、调用 Service 并返回 DTO；禁止在 Controller 中出现 `this.db.select(...)` 或业务判断；
   - `*.service.ts`：核心业务编排与事务边界；
   - `*.policy.ts`：访问控制与领域规则判定类（如 `ChannelAccessPolicy`、`SessionAccessPolicy`、`UploadAccessPolicy`、`AgentMentionPolicy`）；
   - `*.mapper.ts`：DB Row → 响应 DTO 的格式化类（如 `ChannelMapper`、`MessageMapper`、`AgentMapper`）；
   - `*.guard.ts`：NestJS `CanActivate` 鉴权/隔离守卫；
   - `*.interceptor.ts`：NestJS `NestInterceptor` 横切关注点（指标、缓存头）；
   - `*.filter.ts`：NestJS `ExceptionFilter` 统一错误序列化；
   - `*.pipe.ts`：NestJS `PipeTransform` 入参校验；
   - `*.listener.ts`：`@OnEvent(...)` 事件订阅处理器；
   - `*.scheduler.ts`：`@Interval(...)` / `@Cron(...)` 定时任务类；
   - `*.gateway.ts`：WebSocket 连接与消息分发类；
   - `*.adapter.ts` / `*.storage.ts`：外部协议或存储驱动策略实现类；
   - `dto/*.dto.ts`：请求与响应 DTO Class（继承 `createZodDto(...)`）。
3. **唯一允许的非 Class 导出**：
   - Injection Token 常量（如 `export const DRIZZLE_DB = Symbol('DRIZZLE_DB')`）；
   - NestJS 装饰器声明（`SetMetadata` / `createParamDecorator`）；
   - TypeScript `interface` / `type` / `enum` 与 Zod Schema 常量；
   - 事件类（`export class MessageCreatedEvent { constructor(...) {} }`，同样用 Class 表达）。
4. **单文件行数红线**：
   - 单个 `.controller.ts` / `.service.ts` 不超过 **400 行**；超过时必须按子域拆分为更细粒度的 Service / Policy / Mapper Class，绝不允许再出现千行大文件。
5. **模块边界与反循环依赖**：
   - 基础设施模块（`ConfigModule`、`DatabaseModule`、`AuthModule`、`StorageModule`）使用 `@Global()` 或显式导入；
   - 业务模块之间优先通过 **EventEmitter2 事件** 异步解耦；确需同步查询的，只导入被依赖模块 `exports` 的只读 Query Service / Policy Class，禁止 `forwardRef()`。

### 3.1 自动化 Lint 门禁规范（不靠自觉，Phase 1 同步落地）

上述 Class-First 与目录规范必须在 `apps/api` 初始化时同步落地为 **`pnpm --filter @bubai/api lint` 硬门禁**（CI 强制拦截）：

1. **ESLint 9 Flat Config（`apps/api/eslint.config.mjs`）**：
   - **禁止顶层导出过程式函数**：`no-restricted-syntax` 拦截 `Program > ExportNamedDeclaration > FunctionDeclaration` 与顶层导出箭头函数（仅豁免 `src/common/decorators/**`、`src/openapi/export-openapi.ts`、`*.test.ts`）；
   - **禁止业务直接读 `process.env`**：`no-restricted-properties` 拦截 `process.env`（仅豁免 `src/config/**`）；
   - **禁止 `forwardRef()`**：`no-restricted-imports` 禁用 `@nestjs/common` 的 `forwardRef`；
   - **禁止 Controller 直接查库**：对 `src/**/*.controller.ts` 禁用 `@buzz-botmux/db` 与 `DRIZZLE_DB`；
   - **单文件 400 行红线**：`max-lines: ['error', { max: 400, skipBlankLines: true, skipComments: true }]`；
   - **防 `import type` 破坏 DI**：对 `*.controller.ts` / `*.service.ts` / `*.module.ts` / `*.guard.ts` 禁止将注入类转为 `import type`。
2. **目录与角色后缀检查脚本（`apps/api/scripts/lint-architecture.mjs`）**：
   - `src/` 根目录只允许 `main.ts`、`app.module.ts`；
   - `src/modules/<domain>/**` 下所有文件必须命中 13 种合法角色后缀白名单（含 `.dto.ts` / `.interface.ts` / `.test.ts`）；
   - 校验 `.service.ts` / `.policy.ts` / `.mapper.ts` / `.guard.ts` / `.listener.ts` / `.scheduler.ts` 内必须声明 `@Injectable()`。
3. **模块依赖与循环依赖检查（`apps/api/.dependency-cruiser.cjs`）**：
   - `no-circular`：禁止任何模块/文件级循环依赖；
   - `common/` 不得反向依赖 `modules/`；
   - `modules/A` 不得越界引用 `modules/B` 内部非导出实现文件。

---

## 4. 去 Bun 化完整替换清单

| # | 当前位置 | Bun 专属用法 | Node.js 22 替换方案 |
| --- | --- | --- | --- |
| 1 | `src/main.ts:5389` | `Bun.serve<WsClientData>({ fetch, websocket })` | NestJS `app.listen(PORT, BIND_HOST)` + `WsUpgradeDispatcher` (`ws`) |
| 2 | `main.ts` / `adapters/gateway-adapter.ts` / `adapters/adapters.test.ts` | `import type { ServerWebSocket } from 'bun'` | `ws` (`WebSocket`) + `GatewaySocket` 抽象接口 |
| 3 | `src/main.ts:2237` | `Bun.gzipSync(raw)` | `@fastify/compress`（或 Express `compression`），`threshold: 1024`，排除 `/api/uploads/*` |
| 4 | `src/main.ts:5486,5498` | `Bun.file(candidate)`（静态前端 SPA） | `@fastify/static` / `express.static` + SPA `index.html` fallback |
| 5 | `src/storage.ts:10` | `import { S3Client } from 'bun'` | `@aws-sdk/client-s3` 封装为 `S3UploadStorage` Class |
| 6 | `src/storage.ts:96,101` | `Bun.write()` / `Bun.file()` | `node:fs/promises` + `node:fs` (`createReadStream`) + `mime-types`，封装为 `LocalUploadStorage` Class |
| 7 | `src/main.ts:117` 及测试文件 | `import.meta.dir` | `import.meta.dirname`（Node.js 22 原生内置） |
| 8 | `src/*.test.ts`（13 个文件） | `import { ... } from 'bun:test'`、`Bun.serve` | Vitest + `node:http` + NestJS `TestingModule` + `supertest` |
| 9 | `tests/e2e/*` & `tests/native/*` | `Bun.spawn([process.execPath, 'apps/server/src/main.ts'])` | `node:child_process` 公共 helper 启动 `node apps/server/dist/main.js` |
| 10 | `apps/server/package.json` | `bun --watch`、`bun build --target=bun`、`@types/bun` | `nest start --watch`、`nest build`、`node dist/main.js`、`@types/node` |
| 11 | `Dockerfile` | `FROM oven/bun:1.3-slim`、`CMD ["bun", "src/main.ts"]` | `FROM node:22-bookworm-slim`、`CMD ["node", "dist/main.js"]` |
| 12 | `.github/workflows/channel-history.yml` & `bunfig.toml` | `bun@1.3.14`、`bun test ...` | 切至 Vitest / `pnpm test` 后移除 `bun` 与 `bunfig.toml` |

---

## 5. 精细化目录与文件树规范

以下为 `apps/api`（包名 `@bubai/api`，被 `pnpm-workspace.yaml` 的 `apps/*` 自动纳入）精确到每一个文件的目标目录树。迁移期间 `apps/server` 保持不动，所有新代码严格按此树落盘：

```text
apps/api/
├── .dependency-cruiser.cjs                              # 模块依赖边界与循环依赖检查
├── eslint.config.mjs                                    # Class-First / 400行红线 / 禁 forwardRef & process.env
├── nest-cli.json
├── package.json                                         # name: "@bubai/api"
├── tsconfig.json
├── tsconfig.build.json
├── vitest.config.ts
├── scripts/
│   └── lint-architecture.mjs                            # 目录结构、后缀白名单与 @Injectable() 静态校验
└── src/
    ├── main.ts                                          # 应用入口 Bootstrap（ServerBootstrap）
    ├── app.module.ts                                    # 根模块装配
    │
    ├── common/                                          # 纯公共基础设施（无业务依赖）
    │   ├── constants/
    │   │   ├── injection-tokens.ts                      # DRIZZLE_DB, BETTER_AUTH, UPLOAD_STORAGE, AGENT_ADAPTERS
    │   │   └── patterns.ts                              # UUID_REGEX, REPLY_MODES 等只读常量
    │   ├── decorators/
    │   │   ├── public.decorator.ts                      # @Public()
    │   │   ├── bot-route.decorator.ts                   # @BotRoute()
    │   │   ├── allow-turn-upload-auth.decorator.ts      # @AllowTurnUploadAuth()
    │   │   ├── no-store.decorator.ts                    # @NoStore()
    │   │   ├── current-user.decorator.ts                # @CurrentUser()
    │   │   ├── current-org.decorator.ts                 # @CurrentOrg()
    │   │   ├── resolved-channel.decorator.ts            # @ResolvedChannel()
    │   │   ├── bot-auth.decorator.ts                    # @BotAuth()
    │   │   └── upload-turn-channel.decorator.ts         # @UploadTurnChannel()
    │   ├── dto/
    │   │   ├── error-response.dto.ts                    # ErrorResponseDto ({ error: string })
    │   │   └── ok-response.dto.ts                       # OkResponseDto ({ ok: boolean })
    │   ├── events/
    │   │   ├── domain-events.ts                         # 所有强类型 Event Class 定义与事件名常量
    │   │   └── event-names.ts                           # EventNames 枚举
    │   ├── filters/
    │   │   └── http-exception.filter.ts                 # GlobalHttpExceptionFilter（保持 { error: string }）
    │   ├── interceptors/
    │   │   ├── db-metrics.interceptor.ts                # DbMetricsInterceptor (X-Bubai-Db-Queries / Duration)
    │   │   └── no-store-cache.interceptor.ts            # NoStoreCacheInterceptor
    │   └── pipes/
    │       └── zod-validation.pipe.ts                   # AppZodValidationPipe
    │
    ├── config/                                          # [Infra 1] 配置模块
    │   ├── config.module.ts                             # AppConfigModule (@Global)
    │   ├── env.schema.ts                                # Zod 环境变量校验 Schema
    │   └── app-config.service.ts                        # AppConfigService（强类型 getter，禁止业务直接读 process.env）
    │
    ├── database/                                        # [Infra 2] 数据库模块
    │   ├── database.module.ts                           # DatabaseModule (@Global)
    │   └── database-lifecycle.service.ts                # DatabaseLifecycleService（初始化 + OnModuleDestroy 关闭连接）
    │
    ├── auth/                                            # [Infra 3] 认证与全局守卫模块
    │   ├── auth.module.ts                               # AuthModule (@Global)
    │   ├── auth.service.ts                              # AuthService（封装 Better Auth 实例、session/bot 校验、trustedOrigins）
    │   ├── account-email.service.ts                     # AccountEmailService（OTP / Link 邮件模板与 Cloudflare Email 发送）
    │   ├── workspace-access.policy.ts                   # WorkspaceAccessPolicy（org 成员校验、hasWorkspaceAccess）
    │   ├── better-auth.middleware.ts                    # BetterAuthMiddleware（挂载 /api/auth/*）
    │   └── guards/
    │       ├── session-auth.guard.ts                    # SessionAuthGuard（全局 APP_GUARD）
    │       ├── bot-auth.guard.ts                        # BotAuthGuard（/api/bot/* 专用）
    │       └── workspace-access.guard.ts                # WorkspaceAccessGuard
    │
    ├── storage/                                         # [Infra 4] 对象/本地存储模块
    │   ├── storage.module.ts                            # StorageModule (@Global)
    │   ├── upload-storage.interface.ts                  # UploadStorage 接口与 RangeStreamResult 类型
    │   ├── range-parser.service.ts                      # RangeParserService（HTTP 206/416 字节范围解析）
    │   ├── s3-upload.storage.ts                         # S3UploadStorage（@aws-sdk/client-s3）
    │   └── local-upload.storage.ts                      # LocalUploadStorage（node:fs + mime-types）
    │
    ├── realtime/                                        # [Infra 5] WebSocket 实时通信模块
    │   ├── realtime.module.ts                           # RealtimeModule (@Global)
    │   ├── interfaces/
    │   │   └── gateway-socket.interface.ts              # GatewaySocket 抽象接口 & WsClientData
    │   ├── ws-upgrade.dispatcher.ts                     # WsUpgradeDispatcher（挂载 httpServer.on('upgrade') 与 1012 优雅关闭）
    │   ├── broadcast.service.ts                         # BroadcastService（客户端集合管理、channel/presence/sessions/asks 广播）
    │   ├── realtime.listener.ts                         # RealtimeEventListener（订阅领域事件触发广播）
    │   └── gateways/
    │       ├── chat-ws.gateway.ts                       # ChatWsGateway（/ws：ping/presence/typing/message.send）
    │       ├── bot-ws.gateway.ts                        # BotWsGateway（/ws/bot：委托 BotGatewayAdapter）
    │       └── terminal-proxy-ws.gateway.ts             # TerminalProxyWsGateway（/api/terminal-proxy/:sid/* 双向透传）
    │
    ├── openapi/                                         # [Infra 6] OpenAPI 装配与离线导出
    │   ├── swagger.bootstrap.ts                         # SwaggerBootstrap（配置 DocumentBuilder、合并 Better Auth schema、挂载 /api/docs）
    │   └── export-openapi.ts                            # CLI 离线导出 openapi.json
    │
    └── modules/                                         # 13 个业务域模块
        ├── health/                                      # [Feature 1] 健康检查与实例信息
        │   ├── health.module.ts
        │   ├── health.controller.ts                     # HealthController (/health, /healthz, /api/instance)
        │   ├── health.service.ts                        # HealthService
        │   └── dto/
        │       └── health-response.dto.ts
        │
        ├── bootstrap/                                   # [Feature 2] 启动聚合、目录、搜索、Activity、未读汇总
        │   ├── bootstrap.module.ts
        │   ├── bootstrap.controller.ts                  # BootstrapController (/api/startup, /api/bootstrap, /api/channel-directory)
        │   ├── search.controller.ts                     # SearchController (/api/search)
        │   ├── activity.controller.ts                   # ActivityController (/api/activity, /api/unread)
        │   ├── bootstrap.service.ts                     # BootstrapService
        │   ├── search.service.ts                        # SearchService
        │   ├── activity.service.ts                      # ActivityService
        │   ├── unread.service.ts                        # UnreadService
        │   ├── activity-read.service.ts                 # ActivityReadService（原 activity-read.ts）
        │   └── dto/
        │       ├── bootstrap-response.dto.ts
        │       ├── search.dto.ts
        │       ├── activity.dto.ts
        │       └── unread.dto.ts
        │
        ├── channels/                                    # [Feature 3] 频道、DM、成员、偏好、Canvas、Pins、临时频道
        │   ├── channels.module.ts
        │   ├── controllers/
        │   │   ├── channels.controller.ts               # ChannelsController (POST /channels, PATCH settings/archive, DELETE)
        │   │   ├── channel-preferences.controller.ts    # ChannelPreferencesController (pin/read/read-visible/unread/mute/hide/placement)
        │   │   ├── channel-canvas.controller.ts         # ChannelCanvasController (GET/PUT canvas)
        │   │   ├── channel-pins.controller.ts           # ChannelPinsController (GET/POST/DELETE pins)
        │   │   └── channel-members.controller.ts        # ChannelMembersController (members, POST /dms, dm-members)
        │   ├── guards/
        │   │   └── channel-access.guard.ts              # ChannelAccessGuard（解析频道 + 租户/权限拦截）
        │   ├── policies/
        │   │   └── channel-access.policy.ts             # ChannelAccessPolicy（原 channel-access.ts + canReadChannel/channelBelongsToOrg）
        │   ├── mappers/
        │   │   └── channel.mapper.ts                    # ChannelMapper（channelInfo / channelMetadata）
        │   ├── services/
        │   │   ├── channels.service.ts                  # ChannelsService
        │   │   ├── channel-preferences.service.ts       # ChannelPreferencesService
        │   │   ├── visible-reads.service.ts             # VisibleReadsService（原 visible-reads.ts）
        │   │   ├── channel-canvas.service.ts            # ChannelCanvasService（原 channel-canvas.ts）
        │   │   ├── channel-pins.service.ts              # ChannelPinsService
        │   │   ├── channel-members.service.ts           # ChannelMembersService
        │   │   └── group-dms.service.ts                 # GroupDmsService（原 group-dms.ts）
        │   ├── schedulers/
        │   │   └── temporary-channels.scheduler.ts      # TemporaryChannelsScheduler（原 temporary-channels.ts + 30s 定时归档）
        │   └── dto/
        │       ├── channel.dto.ts
        │       ├── channel-preferences.dto.ts
        │       ├── channel-canvas.dto.ts
        │       ├── channel-pins.dto.ts
        │       └── channel-members.dto.ts
        │
        ├── messages/                                    # [Feature 4] 消息、Reactions、Threads
        │   ├── messages.module.ts
        │   ├── controllers/
        │   │   ├── messages.controller.ts               # MessagesController (GET list/single, PATCH, DELETE, reactions, activity-read)
        │   │   └── threads.controller.ts                # ThreadsController (preview, list, read)
        │   ├── mappers/
        │   │   └── message.mapper.ts                    # MessageMapper（formatMessageRow / formatMessagesWithReplyPreviews）
        │   ├── services/
        │   │   ├── messages.service.ts                  # MessagesService（消息增删改查、WS 发消息落库与幂等）
        │   │   ├── message-reactions.service.ts         # MessageReactionsService
        │   │   └── threads.service.ts                   # ThreadsService
        │   └── dto/
        │       ├── message.dto.ts
        │       ├── reaction.dto.ts
        │       └── thread.dto.ts
        │
        ├── sidebar-groups/                              # [Feature 5] 侧边栏分组
        │   ├── sidebar-groups.module.ts
        │   ├── sidebar-groups.controller.ts             # SidebarGroupsController
        │   ├── sidebar-groups.service.ts                # SidebarGroupsService
        │   └── dto/
        │       └── sidebar-group.dto.ts
        │
        ├── agents/                                      # [Feature 6] Agent 管理、适配器、Turn 编排与轮询
        │   ├── agents.module.ts
        │   ├── agents.controller.ts                     # AgentsController (GET list/detail/activity, POST provision, PATCH)
        │   ├── mappers/
        │   │   └── agent.mapper.ts                      # AgentMapper（buildAgentDetail / listParticipants）
        │   ├── policies/
        │   │   └── agent-mention.policy.ts              # AgentMentionPolicy（原 agent-mentions.ts）
        │   ├── adapters/
        │   │   ├── agent-adapter.interface.ts           # 原 adapters/types.ts
        │   │   ├── agent-dispatcher.service.ts          # AgentDispatcherService（原 adapters/dispatcher.ts）
        │   │   ├── botmux-agent.adapter.ts              # BotmuxAgentAdapter（原 adapters/botmux-adapter.ts）
        │   │   ├── bot-gateway.adapter.ts               # BotGatewayAdapter（原 adapters/gateway-adapter.ts）
        │   │   └── webhook-agent.adapter.ts             # WebhookAgentAdapter（原 adapters/webhook-adapter.ts）
        │   ├── services/
        │   │   ├── agents.service.ts                    # AgentsService（查询、更新、同步默认数据）
        │   │   ├── agent-provision.service.ts           # AgentProvisionService（POST /api/agents/provision 独立拆分）
        │   │   ├── turn-orchestrator.service.ts         # TurnOrchestratorService（dispatch/progress/complete/settle/activeWorkingTurns）
        │   │   ├── turn-reactions.service.ts            # TurnReactionsService（原 turn-reactions.ts）
        │   │   ├── tool-permission-turns.service.ts     # ToolPermissionTurnsService（原 tool-permission-turns.ts）
        │   │   └── antigravity-result.service.ts        # AntigravityResultService（原 antigravity-result.ts）
        │   ├── listeners/
        │   │   └── agent-dispatch.listener.ts           # AgentDispatchListener（监听 message.created 自动触发调度）
        │   ├── schedulers/
        │   │   └── botmux-turn-poll.scheduler.ts        # BotmuxTurnPollScheduler（2s 轮询与超时回收）
        │   └── dto/
        │       ├── agent.dto.ts
        │       └── agent-provision.dto.ts
        │
        ├── bot-api/                                     # [Feature 7] /api/bot/* 全部 10 个 Bot 协议接口
        │   ├── bot-api.module.ts
        │   ├── bot-api.controller.ts                    # BotApiController（@BotRoute + @UseGuards(BotAuthGuard)）
        │   ├── bot-api.service.ts                       # BotApiService
        │   └── dto/
        │       ├── bot-message.dto.ts
        │       ├── bot-turn.dto.ts
        │       ├── bot-register.dto.ts
        │       └── bot-ask.dto.ts
        │
        ├── sessions/                                    # [Feature 8] Botmux Sessions、Asks、终端代理
        │   ├── sessions.module.ts
        │   ├── controllers/
        │   │   ├── sessions.controller.ts               # SessionsController (/api/sessions/:sid/*)
        │   │   ├── asks.controller.ts                   # AsksController (/api/asks/pending, /api/asks/answer)
        │   │   └── terminal-proxy.controller.ts         # TerminalProxyController (ALL /api/terminal-proxy/:sid/*)
        │   ├── policies/
        │   │   └── session-access.policy.ts             # SessionAccessPolicy（原 session-access.ts + canReadTerminalSession）
        │   ├── services/
        │   │   ├── sessions.service.ts                  # SessionsService
        │   │   ├── asks.service.ts                      # AsksService
        │   │   └── terminal-proxy.service.ts            # TerminalProxyService（原 terminal-proxy.ts）
        │   └── dto/
        │       ├── session.dto.ts
        │       └── ask.dto.ts
        │
        ├── uploads/                                     # [Feature 9] 文件上传、下载、Range 与 Turn 鉴权
        │   ├── uploads.module.ts
        │   ├── uploads.controller.ts                    # UploadsController (POST /api/uploads, GET /api/uploads/:filename)
        │   ├── guards/
        │   │   └── turn-upload-auth.guard.ts            # TurnUploadAuthGuard（处理 X-Bubai-Turn / X-Bubai-Source）
        │   ├── policies/
        │   │   └── upload-access.policy.ts              # UploadAccessPolicy（头像跨社区可见性、私密频道附件校验）
        │   ├── services/
        │   │   └── uploads.service.ts                   # UploadsService
        │   └── dto/
        │       └── upload.dto.ts
        │
        ├── solo/                                        # [Feature 10] Solo 私人工作区与会话
        │   ├── solo.module.ts
        │   ├── solo.controller.ts                       # SoloController (/api/solo, /workspaces, /chats)
        │   ├── solo-scope.guard.ts                      # SoloScopeGuard
        │   ├── solo.service.ts                          # SoloService（原 solo.ts）
        │   └── dto/
        │       └── solo.dto.ts
        │
        ├── profile/                                     # [Feature 11] 用户个人状态
        │   ├── profile.module.ts
        │   ├── profile-status.controller.ts             # ProfileStatusController (/api/profile/status)
        │   ├── profile-status.service.ts                # ProfileStatusService（原 profile-status.ts）
        │   └── dto/
        │       └── profile-status.dto.ts
        │
        ├── reminders/                                   # [Feature 12] 消息提醒
        │   ├── reminders.module.ts
        │   ├── reminders.controller.ts                  # RemindersController (/api/reminders)
        │   ├── reminders.service.ts                     # RemindersService（原 message-reminders.ts）
        │   └── dto/
        │       └── reminder.dto.ts
        │
        └── push/                                        # [Feature 13] 移动端推送设备管理与通知分发
            ├── push.module.ts
            ├── push.controller.ts                       # PushController (POST/DELETE /api/push/register)
            ├── push-notification.service.ts             # PushNotificationService（原 notifyMobileMembers）
            ├── push-notification.listener.ts            # PushNotificationListener（监听 message.created）
            └── dto/
                └── push.dto.ts
```

---

## 6. 现有 24 个源码文件到 NestJS Class 的完整映射

确保无任何现有文件被遗漏或以散落函数形式残留：

| 现有文件 | 目标 NestJS Class | 所在模块 |
| --- | --- | --- |
| `src/account-email.ts` | `AccountEmailService` | `AuthModule` |
| `src/activity-read.ts` | `ActivityReadService` | `BootstrapModule` |
| `src/adapters/botmux-adapter.ts` | `BotmuxAgentAdapter` (`@Injectable()`) | `AgentsModule` |
| `src/adapters/dispatcher.ts` | `AgentDispatcherService` (`@Injectable()`) | `AgentsModule` |
| `src/adapters/gateway-adapter.ts` | `BotGatewayAdapter` (`@Injectable()`, 去 `ServerWebSocket`) | `AgentsModule` |
| `src/adapters/types.ts` | `agent-adapter.interface.ts`（纯接口/类型） | `AgentsModule` |
| `src/adapters/webhook-adapter.ts` | `WebhookAgentAdapter` (`@Injectable()`) | `AgentsModule` |
| `src/agent-mentions.ts` | `AgentMentionPolicy` (`@Injectable()`) | `AgentsModule` |
| `src/antigravity-result.ts` | `AntigravityResultService` (`@Injectable()`) | `AgentsModule` |
| `src/auth.ts` | `AuthService` + `AccountEmailService` | `AuthModule` |
| `src/channel-access.ts` | `ChannelAccessPolicy` (`@Injectable()`) | `ChannelsModule` |
| `src/channel-canvas.ts` | `ChannelCanvasService` (`@Injectable()`) | `ChannelsModule` |
| `src/group-dms.ts` | `GroupDmsService` (`@Injectable()`) | `ChannelsModule` |
| `src/message-reminders.ts` | `RemindersController` + `RemindersService` | `RemindersModule` |
| `src/profile-status.ts` | `ProfileStatusController` + `ProfileStatusService` | `ProfileModule` |
| `src/session-access.ts` | `SessionAccessPolicy` (`@Injectable()`) | `SessionsModule` |
| `src/solo.ts` | `SoloController` + `SoloScopeGuard` + `SoloService` | `SoloModule` |
| `src/storage.ts` | `S3UploadStorage` + `LocalUploadStorage` + `RangeParserService` | `StorageModule` |
| `src/temporary-channels.ts` | `TemporaryChannelsScheduler` (`@Injectable()`) | `ChannelsModule` |
| `src/terminal-proxy.ts` | `TerminalProxyService` (`@Injectable()`) | `SessionsModule` |
| `src/tool-permission-turns.ts` | `ToolPermissionTurnsService` (`@Injectable()`) | `AgentsModule` |
| `src/turn-reactions.ts` | `TurnReactionsService` (`@Injectable()`) | `AgentsModule` |
| `src/visible-reads.ts` | `VisibleReadsService` (`@Injectable()`) | `ChannelsModule` |
| `src/main.ts`（5,825 行） | 彻底拆解至上述 6 个基础设施模块 + 13 个业务模块，`main.ts` 仅保留 ~80 行 `ServerBootstrap` | 根模块 |

---

## 7. 基础设施层逐模块设计（6 个模块）

### 7.1 `AppConfigModule`（`src/config/`）
- **定位**：`@Global()`，全局唯一环境变量入口，业务代码禁止直接读 `process.env`。
- **核心 Class**：
  - `AppConfigService`：包装 `@nestjs/config` 的 `ConfigService`，在启动时通过 `env.schema.ts`（Zod）一次性校验所有配置项（`PORT`、`BUBAI_BIND_HOST`、`BUBAI_AUTH_REQUIRED`、`DATABASE_URL`、`S3_*`、`BOTMUX_*`、`BUZZ_BOT_TOKEN`、`BETTER_AUTH_*`、`STATIC_DIR`、`BUBAI_DB_METRICS`、`BUBAI_OPENAPI_ENABLED`、`BUBAI_BOT_TURN_TIMEOUT_MS`、`BUBAI_MAX_AGENT_MENTION_HOPS`、`BUBAI_TURN_REACTIONS` 等），暴露强类型只读 getter。
- **Exports**：`AppConfigService`。

### 7.2 `DatabaseModule`（`src/database/`）
- **定位**：`@Global()`，管理 Drizzle DB 连接与生命周期。
- **核心 Provider & Class**：
  - `DRIZZLE_DB`（Async Factory Provider）：调用 `openChatDatabase({ beforeDdl: AUTH_DDL })`，将 `{ db, driver, close }` 注入容器；
  - `DatabaseLifecycleService`（实现 `OnModuleDestroy`）：进程退出时优雅调用 `close()` 释放 `pg.Pool` 或 `PGlite`。
- **Exports**：`DRIZZLE_DB`、`DATABASE_DRIVER`。

### 7.3 `AuthModule`（`src/auth/`）
- **定位**：`@Global()`，封装 Better Auth、邮件发送、多租户工作区校验与全局 Guard。
- **核心 Class**：
  - `AccountEmailService`：负责 OTP / Link 邮件渲染与 Cloudflare Email Sending API 调用（开发环境 fallback 日志）；
  - `AuthService`：持有 `createServerAuth(...)` 实例，提供 `getHandler()`、`resolveTrustedOrigins()`、`resolveRequestIdentity(headers)`、`verifyBotRequest(headers, queryToken)`、`buildSessionHeaders(headers, queryToken)`、`isPasswordAuthEnabled()`；
  - `WorkspaceAccessPolicy`：注入 `DRIZZLE_DB`，提供 `listOrgMemberIds(orgId)`、`isOrgMember(userId, orgId)`、`hasWorkspaceAccess(userId, orgId)`；
  - `BetterAuthMiddleware`（实现 `NestMiddleware`）：将 `GET/POST /api/auth/*` 委托给 `toNodeHandler(auth)`；
  - `SessionAuthGuard`（注册为 `APP_GUARD`）：
    - 放行 `@Public()` 与 `@BotRoute()`；
    - 识别 `@AllowTurnUploadAuth()` 且携带 `X-Bubai-Turn` 的请求，转交 `TurnUploadAuthGuard` 处理；
    - 其余请求解析身份并写入 `req.authContext`；
  - `BotAuthGuard`：专供 `BotApiController`，调用 `AuthService.verifyBotRequest()` 并将结果写入 `req.botAuth`；
  - `WorkspaceAccessGuard`：校验当前用户对 active organization 的成员资格。
- **Exports**：`AuthService`、`WorkspaceAccessPolicy`、`BotAuthGuard`、`WorkspaceAccessGuard`。

### 7.4 `StorageModule`（`src/storage/`）
- **定位**：`@Global()`，上传文件存储策略模块。
- **核心 Class**：
  - `RangeParserService`：解析 HTTP `Range: bytes=start-end`，产出 `200` / `206` / `416` 范围参数与响应头；
  - `S3UploadStorage`（实现 `UploadStorage`）：基于 `@aws-sdk/client-s3`，兼容 AWS S3 / R2 / MinIO / RustFS / OSS / TOS，支持 `private/` 前缀回退与 Range 透传；
  - `LocalUploadStorage`（实现 `UploadStorage`）：基于 `node:fs/promises` + `createReadStream` + `mime-types`；
  - `UPLOAD_STORAGE`（Factory Provider）：根据 `AppConfigService.s3` 配置动态返回 `S3UploadStorage` 或 `LocalUploadStorage`。
- **Exports**：`UPLOAD_STORAGE`。

### 7.5 `RealtimeModule`（`src/realtime/`）
- **定位**：`@Global()`，承接 3 条原生 WebSocket 通道与全服事件广播。
- **核心 Class**：
  - `WsUpgradeDispatcher`（实现 `OnApplicationShutdown`）：
    - 在 `main.ts` 绑定 `httpServer.on('upgrade')`，按路径分发至 `/ws`、`/ws/bot`、`/api/terminal-proxy/:sessionId/*`；
    - 握手阶段调用对应 Gateway 的 `authenticateUpgrade(req, url)`，失败直接写 `HTTP/1.1 401/403` 并销毁 socket；
    - `onApplicationShutdown()` 向所有连接发送 `1012 (Service Restart)`；
  - `BroadcastService`：维护在线 `clients` 集合，提供 `broadcastChannel(event, channelOrId)`、`broadcastPresenceUpdated(orgId)`、`broadcastSessionsUpdated(sessions?)`、`broadcastAsksUpdated(asks?)`、`getConnectedOrgScopes()`；
  - `ChatWsGateway`：处理 `/ws` 的 `ping`、`presence.identify`、`typing.start`、`message.send`（调用 `MessagesService.createFromWs()`）；
  - `BotWsGateway`：处理 `/ws/bot` 连接，包装 `ws.WebSocket` 为 `GatewaySocket` 委托给 `BotGatewayAdapter`；
  - `TerminalProxyWsGateway`：处理 `/api/terminal-proxy/:sessionId/*`，鉴权后建立上游 `ws` 客户端并实现双向帧转发与 `pendingFrames` 缓冲；
  - `RealtimeEventListener`：监听 `EventEmitter2` 领域事件（`message.created`、`channel.updated`、`presence.changed`、`sessions.changed`、`asks.changed`），调用 `BroadcastService` 完成推送。
- **Exports**：`WsUpgradeDispatcher`、`BroadcastService`。

### 7.6 `OpenAPI`（`src/openapi/`）
- **核心 Class**：
  - `SwaggerBootstrap`：负责构建 `DocumentBuilder`（Title、Version、Tags、3 套 Security Schemes：`bearerAuth` / `cookieAuth` / `botBearerAuth`），合并 Better Auth 的 OpenAPI schema，按 `AppConfigService.openApiEnabled` 挂载 `/api/docs` 与 `/api/openapi.json`。

---

## 8. 业务域逐模块设计（13 个模块）

每个业务模块严格遵循：`Controller`（薄层 + OpenAPI） → `Service`（业务编排） → `Policy` / `Mapper`（规则与格式化） → `DTO`（Zod Schema Class）。

### 8.1 `HealthModule`（`src/modules/health/`）
- **Controller**：`HealthController`（`@Public()`，`@ApiTags('Health')`）
  - `GET /health`、`GET /healthz`、`GET /api/instance`
- **Service**：`HealthService`（查询 Botmux 健康状态、DB 驱动、Storage 驱动、Auth 配置、Trusted Origins 摘要）
- **依赖**：`AppConfigService`、`AgentDispatcherService`、`AuthService`、`UPLOAD_STORAGE`。

### 8.2 `BootstrapModule`（`src/modules/bootstrap/`）
- **Controllers**：
  - `BootstrapController`（`@ApiTags('Bootstrap')`）：`GET /api/startup`、`GET /api/bootstrap`、`GET /api/channel-directory`
  - `SearchController`（`@ApiTags('Bootstrap')`）：`GET /api/search`
  - `ActivityController`（`@ApiTags('Bootstrap')`）：`GET /api/activity`、`GET /api/unread`
- **Services**：
  - `BootstrapService`：聚合频道列表、成员、SidebarGroups、在线态、未读计数，严格维持现有 SQL Query Budget（不新增 N+1 查询）；
  - `SearchService`：组织内可见频道消息检索；
  - `ActivityService`：提及/回复/Thread 活动流聚合；
  - `UnreadService`：跨频道与 Thread 未读数统计；
  - `ActivityReadService`（迁移原 `activity-read.ts`）：封装 `loadActivityMarks`、`markedActivityCount`、`setActivityRead`。
- **Exports**：`ActivityReadService`。

### 8.3 `ChannelsModule`（`src/modules/channels/`）
- **Controllers**（均按路由挂载 `ChannelAccessGuard`）：
  - `ChannelsController`（`@ApiTags('Channels')`）：`POST /api/channels`、`PATCH /api/channels/:channelId/settings`、`PATCH /api/channels/:channelId/archive`、`DELETE /api/channels/:channelId`
  - `ChannelPreferencesController`（`@ApiTags('Channels')`）：`PUT /api/channels/:channelId/pin`、`POST /api/channels/:channelId/read`、`POST /api/channels/:channelId/read-visible`、`POST /api/channels/:channelId/unread`、`POST /api/channels/:channelId/mute`、`POST /api/channels/:channelId/hide`、`POST /api/channels/:channelId/placement`
  - `ChannelCanvasController`（`@ApiTags('Channels')`）：`GET/PUT /api/channels/:channelId/canvas`
  - `ChannelPinsController`（`@ApiTags('Channels')`）：`GET/POST /api/channels/:channelId/pins`、`DELETE /api/channels/:channelId/pins/:messageId`
  - `ChannelMembersController`（`@ApiTags('Channels')`）：`GET/POST/DELETE /api/channels/:channelId/members`、`POST /api/dms`、`POST /api/channels/:channelId/dm-members`
- **Guards / Policies / Mappers**：
  - `ChannelAccessGuard`：校验 `:channelId` UUID、调用 `ChannelAccessPolicy` 并写入 `@ResolvedChannel()`；
  - `ChannelAccessPolicy`：封装原 `channel-access.ts`（`channelAccessCondition`）以及 `canReadChannel`、`channelBelongsToOrg`、`getChannelOrgId`、`isBotChannelMember`、`requiresAgentMembership`；
  - `ChannelMapper`：封装 `toChannelInfo(row)`、`toChannelMetadata(row, read)`、`parseReplyMode(...)`。
- **Services & Scheduler**：
  - `ChannelsService`（含 `ensureOrgDefaultChannel`）、`ChannelPreferencesService`、`VisibleReadsService`（原 `visible-reads.ts`）、`ChannelCanvasService`（原 `channel-canvas.ts`）、`ChannelPinsService`、`ChannelMembersService`、`GroupDmsService`（原 `group-dms.ts`）；
  - `TemporaryChannelsScheduler`（`@Interval(30_000)` + `OnModuleInit`）：归档过期临时频道并发出 `ChannelUpdatedEvent`。
- **Exports**：`ChannelAccessGuard`、`ChannelAccessPolicy`、`ChannelMapper`、`ChannelsService`。

### 8.4 `MessagesModule`（`src/modules/messages/`）
- **Controllers**：
  - `MessagesController`（`@ApiTags('Messages')`）：`GET /api/channels/:channelId/messages`、`GET /api/messages/:messageId`、`PATCH /api/messages/:messageId`、`DELETE /api/messages/:messageId`、`POST /api/messages/:messageId/reactions`、`PUT /api/channels/:channelId/activity-read/:messageId`
  - `ThreadsController`（`@ApiTags('Threads')`）：`GET /api/channels/:channelId/threads/:rootMessageId/preview`、`GET /api/channels/:channelId/threads/:rootMessageId`、`POST /api/channels/:channelId/threads/:rootMessageId/read`
- **Mapper & Services**：
  - `MessageMapper`：封装 `formatMessageRow`、`formatReplyPreviewRow`、`formatMessagesWithReplyPreviews`、`resolveReplyThreadId`；
  - `MessagesService`：消息分页查询、编辑、软删除，以及供 `ChatWsGateway` 调用的 `createMessageFromWs(...)`（含 UUID 幂等重试、shareToChannel 引用消息、DM 自动 unhide，落库后发射 `MessageCreatedEvent`）；
  - `MessageReactionsService`：消息 Reaction 增删与广播事件；
  - `ThreadsService`：Thread 列表、预览、已读水位线。
- **Exports**：`MessagesService`、`MessageMapper`、`MessageReactionsService`。

### 8.5 `SidebarGroupsModule`（`src/modules/sidebar-groups/`）
- **Controller**：`SidebarGroupsController`（`@ApiTags('Sidebar Groups')`）：`POST /api/sidebar-groups`、`PATCH /api/sidebar-groups/:groupId`、`DELETE /api/sidebar-groups/:groupId`
- **Service**：`SidebarGroupsService`。

### 8.6 `AgentsModule`（`src/modules/agents/`）
- **Controller**：`AgentsController`（`@ApiTags('Agents')`）
  - `GET /api/agents`、`POST /api/agents/provision`、`GET /api/agents/:agentId`、`PATCH /api/agents/:agentId`、`GET /api/agents/:agentId/activity`
- **Adapters（策略族，全部 `@Injectable()`）**：
  - `BotmuxAgentAdapter`：封装本地/远程 Botmux HTTP + SSE 事件订阅；
  - `BotGatewayAdapter`：封装 `/ws/bot` Socket Mode 连接池与在线态驱动（依赖抽象 `GatewaySocket`，不再依赖回调闭包，改为通过 `EventEmitter2` 发事件）；
  - `WebhookAgentAdapter`：封装 Webhook 签名校验与分发；
  - `AgentDispatcherService`：注入 `AGENT_ADAPTERS` 数组，统一路由 dispatch / sessions / pending asks / health。
- **Services / Policies / Mappers**：
  - `AgentsService`：Agent 查询、Profile 更新（同步 Better Auth Bot User）、启动时 `syncBotmuxAndSeedDefaults`（`OnModuleInit`）；
  - `AgentProvisionService`：独立承载 `POST /api/agents/provision`（创建 Bot User、API Key、组织成员、频道加入、Profile）；
  - `AgentMapper`：`buildAgentDetail`、`listParticipants`；
  - `AgentMentionPolicy`（原 `agent-mentions.ts`）：`@mention` 提取、hop 限制、目标选择；
  - `TurnOrchestratorService`：统一管理 `activeWorkingTurns`、消息分发（`dispatchAgentTurnsForMessage`）、进度更新（`applyActiveTurnProgress`）、Turn 结算（`settleBotTurn` / `completeActiveWorkingTurn`）、断连清理（`clearWorkingTurnsForAgents`）；
  - `TurnReactionsService`（原 `turn-reactions.ts`）：Turn 工作态/终态 Reaction 流转；
  - `ToolPermissionTurnsService`（原 `tool-permission-turns.ts`）：工具权限审批卡片关联；
  - `AntigravityResultService`（原 `antigravity-result.ts`）：Antigravity 结果读取。
- **Listener & Scheduler**：
  - `AgentDispatchListener`：订阅 `MessageCreatedEvent` 触发 `TurnOrchestratorService.dispatchForMessage()`；
  - `BotmuxTurnPollScheduler`（`@Interval(2_000)`）：执行 `reconcileBotmuxTurn` 与 `expireUntrackedBotTurns`（内置防重入标志）。
- **Exports**：`AgentDispatcherService`、`BotGatewayAdapter`、`TurnOrchestratorService`、`AgentsService`、`AgentMapper`。

### 8.7 `BotApiModule`（`src/modules/bot-api/`）
- **Controller**：`BotApiController`（`@ApiTags('Bot API')`、`@BotRoute()`、`@UseGuards(BotAuthGuard)`、`@ApiBearerAuth('botBearerAuth')`）
  - `POST /api/bot/messages`
  - `POST /api/bot/messages/:messageId/progress`
  - `POST /api/bot/messages/:messageId/complete`
  - `PATCH /api/bot/messages/:messageId`
  - `POST /api/bot/messages/:messageId/reactions`
  - `POST /api/bot/agents/register`
  - `POST /api/bot/heartbeat`
  - `GET /api/bot/channels/:channelId/messages`
  - `POST /api/bot/messages/:messageId/permission-asks`
  - `POST /api/bot/asks`
- **Service**：`BotApiService`（协调 `TurnOrchestratorService`、`MessagesService`、`AgentsService`、`ChannelAccessPolicy`）。

### 8.8 `SessionsModule`（`src/modules/sessions/`）
- **Controllers**：
  - `SessionsController`（`@ApiTags('Sessions & Asks')`）：`GET /api/sessions/:sessionId/write-link`、`POST /api/sessions/:sessionId/:op`、`GET /api/sessions/:sessionId/history`
  - `AsksController`（`@ApiTags('Sessions & Asks')`）：`GET /api/asks/pending`、`POST /api/asks/answer`
  - `TerminalProxyController`（`@ApiTags('Sessions & Asks')`）：`ALL /api/terminal-proxy/:sessionId/*`
- **Policy & Services**：
  - `SessionAccessPolicy`（原 `session-access.ts`）：`visibleSessionRecords`、`canReadTerminalSession`；
  - `SessionsService`、`AsksService`、`TerminalProxyService`（原 `terminal-proxy.ts`，维护 `sessionUpstreams` 注册表与 HTTP/WS 上游 URL 解析及代理转发）。
- **Exports**：`SessionAccessPolicy`、`TerminalProxyService`、`SessionsService`、`AsksService`。

### 8.9 `UploadsModule`（`src/modules/uploads/`）
- **Controller**：`UploadsController`（`@ApiTags('Uploads')`、`@AllowTurnUploadAuth()`）
  - `POST /api/uploads`（支持 multipart 文件上传与 Bot Turn 上传）
  - `GET /api/uploads/:filename`（支持 Range 206/416、头像跨社区鉴权、私密频道附件隔离、Bot Turn 源附件校验）
- **Guard / Policy / Service**：
  - `TurnUploadAuthGuard`：解析 `X-Bubai-Turn` 与 `X-Bubai-Source` 请求头，验证活跃 Turn 与附件归属；
  - `UploadAccessPolicy`：封装 `canReadMemberAvatar`、私密频道附件权限校验、光栅图片魔数校验（`hasRasterSignature`）；
  - `UploadsService`：调用 `UPLOAD_STORAGE` 完成读写并维护 `uploads` 表记录。

### 8.10 `SoloModule`（`src/modules/solo/`）
- **Controller**：`SoloController`（`@ApiTags('Solo')`、`@NoStore()`、`@UseGuards(SoloScopeGuard)`）
  - `GET /api/solo`、`POST /api/solo/workspaces`、`POST /api/solo/chats`
- **Guard & Service**：
  - `SoloScopeGuard`：校验登录态（401）、active organization（409）、社区成员（403）；
  - `SoloService`（迁移原 `solo.ts`）：封装 `ownedAgents`、`startingTitle`、幂等创建 Workspace 与 Solo Chat，首条消息落库后发射 `MessageCreatedEvent`。

### 8.11 `ProfileModule`（`src/modules/profile/`）
- **Controller**：`ProfileStatusController`（`@ApiTags('Profile')`、`@NoStore()`）
  - `GET /api/profile/status`、`PUT /api/profile/status`、`DELETE /api/profile/status`
- **Service**：`ProfileStatusService`（迁移原 `profile-status.ts`，更新/清除后发射 `PresenceChangedEvent`）。

### 8.12 `RemindersModule`（`src/modules/reminders/`）
- **Controller**：`RemindersController`（`@ApiTags('Reminders')`、`@NoStore()`、`@UseGuards(WorkspaceAccessGuard)`）
  - `GET /api/reminders`、`PUT /api/reminders/:messageId`、`DELETE /api/reminders/:messageId`
- **Service**：`RemindersService`（迁移原 `message-reminders.ts`，依赖 `ChannelAccessPolicy`）。

### 8.13 `PushModule`（`src/modules/push/`）
- **Controller**：`PushController`（`@ApiTags('Push')`）
  - `POST /api/push/register`、`DELETE /api/push/register`
- **Service & Listener**：
  - `PushNotificationService`（迁移原 `notifyMobileMembers`）；
  - `PushNotificationListener`：监听 `MessageCreatedEvent` 异步下发移动端推送。

---

## 9. 事件总线规范（消除循环依赖）

使用 `@nestjs/event-emitter`（`EventEmitter2`），所有事件均为强类型 Class，定义于 `src/common/events/domain-events.ts`：

| 事件名（`EventNames`） | Event Class | 发布方 | 订阅方（Listener） |
| --- | --- | --- | --- |
| `message.created` | `MessageCreatedEvent` | `MessagesService`、`BotApiService`、`SoloService` | `RealtimeEventListener`（WS 广播）、`AgentDispatchListener`（Agent 调度）、`PushNotificationListener`（移动推送） |
| `message.updated` | `MessageUpdatedEvent` | `MessagesService`、`BotApiService`、`TurnOrchestratorService` | `RealtimeEventListener` |
| `message.deleted` | `MessageDeletedEvent` | `MessagesService` | `RealtimeEventListener` |
| `reaction.updated` | `ReactionUpdatedEvent` | `MessageReactionsService`、`TurnReactionsService` | `RealtimeEventListener` |
| `channel.updated` | `ChannelUpdatedEvent` | `ChannelsService`、`GroupDmsService`、`TemporaryChannelsScheduler` | `RealtimeEventListener` |
| `presence.changed` | `PresenceChangedEvent` | `AgentsService`、`ProfileStatusService`、`BotGatewayAdapter`、`ChatWsGateway` | `RealtimeEventListener` |
| `sessions.changed` | `SessionsChangedEvent` | `BotmuxAgentAdapter`、`SessionsService` | `RealtimeEventListener` |
| `asks.changed` | `AsksChangedEvent` | `BotmuxAgentAdapter`、`BotGatewayAdapter`、`AsksService` | `RealtimeEventListener` |
| `agents.disconnected` | `AgentsDisconnectedEvent` | `BotGatewayAdapter` | `TurnOrchestratorService`（清理断连 Agent 的活跃 Turn） |

---

## 10. NestJS OpenAPI 契约体系设计

### 10.1 DTO 与 Schema 方案选型

推荐使用 **`nestjs-zod` + `@nestjs/swagger`**：
- **单一事实来源**：Zod Schema 同时驱动运行时校验（`AppZodValidationPipe`）、TypeScript 类型推导与 OpenAPI 3.1 Schema；
- **标准 DTO 示例**：
  ```ts
  import { createZodDto } from 'nestjs-zod';
  import { z } from 'zod';

  export const CreateChannelSchema = z.object({
    name: z.string().trim().min(1).max(80),
    topic: z.string().max(280).optional().default(''),
    visibility: z.enum(['public', 'private']).optional().default('public'),
    ttlSeconds: z.number().int().positive().optional(),
  });

  export class CreateChannelDto extends createZodDto(CreateChannelSchema) {}
  ```
- **宽容模式**：默认保留 Zod 的 strip 行为（剥离未知字段而不拒绝），避免破坏已发布的 `apps/cli` 与外部 Bot 接入方。

### 10.2 Swagger / OpenAPI 规范

1. **Security Schemes**：`bearerAuth`（User Bearer）、`cookieAuth`（Better Auth Session Cookie）、`botBearerAuth`（`bot_` / `bot-server_` / `BUZZ_BOT_TOKEN`）；
2. **稳定 `operationId`**：所有接口显式声明 `@ApiOperation({ operationId: '<domain>_<action>', summary })`，便于后续用 `openapi-typescript` / `orval` 为前端与 SDK 生成稳定方法名；
3. **统一错误模型**：全局注册 `ErrorResponseDto`（`{ error: string }`）；
4. **Better Auth 融合**：在 `SwaggerBootstrap` 与 `export-openapi.ts` 中调用 Better Auth `openAPI()` 插件合并 `/api/auth/*` 路径（归入 `Auth` Tag）；
5. **文档端点与离线导出**：
   - `GET /api/openapi.json`、`GET /api/docs`（受 `BUBAI_OPENAPI_ENABLED` 开关控制）；
   - `pnpm --filter @bubai/api openapi:export` 离线生成 `apps/api/openapi.json`，不监听端口、不连外部服务，可接入 CI 做契约漂移检查。

---

## 11. Workspace 依赖、构建、Docker 与 CI 改造

### 11.1 `@buzz-botmux/db` 补齐 Node.js ESM 构建（Phase 0 必做）
```json
{
  "name": "@buzz-botmux/db",
  "type": "module",
  "exports": {
    ".": {
      "types": "./dist/index.d.ts",
      "import": "./dist/index.js"
    }
  },
  "scripts": {
    "build": "tsc -p tsconfig.json",
    "typecheck": "tsc -p tsconfig.json --noEmit"
  }
}
```

### 11.2 `apps/api/package.json` 关键配置
- **全新初始化**（不改动 `apps/server/package.json`，包名 `@bubai/api`，无 `hono`、`@types/bun` 或 `bun` 脚本）；
- **核心生产依赖**：`@nestjs/common`、`@nestjs/core`、`@nestjs/config`、`@nestjs/swagger`、`@nestjs/schedule`、`@nestjs/event-emitter`、`reflect-metadata`、`rxjs`、`@nestjs/platform-fastify`（或 `express`）、`ws`、`@aws-sdk/client-s3`、`mime-types`、`zod`、`nestjs-zod`；
- **核心开发依赖**：`@nestjs/cli`、`@nestjs/testing`、`@swc/cli`、`@swc/core`、`tsx`、`vitest`、`supertest`、`eslint`、`typescript-eslint`、`dependency-cruiser`、`@types/node`、`@types/ws`、`@types/mime-types`、`@types/supertest`；
- **Scripts**：
  ```json
  {
    "dev": "nest start --watch",
    "build": "nest build",
    "start": "node dist/main.js",
    "typecheck": "tsc --noEmit",
    "lint": "eslint src && node scripts/lint-architecture.mjs && depcruise src --config .dependency-cruiser.cjs",
    "test": "vitest run",
    "openapi:export": "tsx src/openapi/export-openapi.ts"
  }
  ```

### 11.3 `Dockerfile` 切换（Phase 5 收口执行）
- 迁移期间 `Dockerfile` 继续指向 `apps/server` 不受影响；
- Phase 5 验收通过后切换为：
  - Builder 阶段按序构建：`@buzz-botmux/db` → `@bubai/auth...` → `@bubx/bot-adapters` → `@bubai/api` → `apps/web`；
  - Runner 阶段从 `oven/bun:1.3-slim` 切换为 **`node:22-bookworm-slim`**，复制 `apps/api/dist`；
  - `HEALTHCHECK` 使用 `node -e "fetch(...)"`，`WORKDIR /app/apps/api`，`CMD ["node", "dist/main.js"]`。

### 11.4 测试双轨验证与 CI 切换
- **单元测试**：`apps/api` 内置 **Vitest** 单测与 NestJS `TestingModule` + `supertest` 契约测试（补齐 `reminders`、`sidebar-groups`、`canvas/pins`、`push`、`uploads Range 206/416`、`terminal-proxy` 历史盲区）；
- **E2E 双轨切换**：在 `tests/helpers/spawn-server.ts` 中支持通过环境变量 `BUBAI_SERVER_TARGET=api|server` 切换被测进程——迁移期间可对同一套 56 个 API E2E 分别跑 `apps/server` 与 `apps/api` 做 A/B 等价对比；
- **Phase 5 收口**：全绿后将 E2E 默认目标锁定为 `node apps/api/dist/main.js`，更新 `.github/workflows/channel-history.yml` 与根 `package.json`，移除 `bun@1.3.14` 依赖并**物理删除 `apps/server`**。

---

## 12. 分阶段迁移实施路线图

| 阶段 | 周期 | 交付内容 | 门禁验收 |
| --- | :---: | --- | --- |
| **Phase 0：前置与基线** | 1–2 天 | `@buzz-botmux/db` 补齐构建；冻结 `apps/server`；抽取 `tests/helpers/spawn-server.ts` 支持 `BUBAI_SERVER_TARGET=api`；记录 `apps/server` 56 个 API E2E 延迟与 SQL Query Budget 基线 | `turbo run build` 通过；基线数据归档 |
| **Phase 1：`apps/api` 骨架、Lint 门禁与基础设施** | 2–3 天 | 初始化 `apps/api`（NestJS ESM + SWC）；**同步落地 ESLint + `lint-architecture.mjs` + `dependency-cruiser`**；实现 `Config` / `Database` / `Auth` / `Storage` / `Health` / `GlobalHttpExceptionFilter` / `DbMetricsInterceptor` / 静态 SPA 托管 | `pnpm --filter @bubai/api lint` & `build` 通过；`node apps/api/dist/main.js` 启动；`/healthz`、`/api/auth/*`、`auth-phase1` 通过 |
| **Phase 2：WS 三通道** | 2–3 天 | 在 `apps/api` 落地 `RealtimeModule`：`WsUpgradeDispatcher`、`ChatWsGateway`、`BotWsGateway`、`TerminalProxyWsGateway`、`BroadcastService` 与 `1012` 优雅关闭 | `adapters.test.ts`、`terminal-proxy.test.ts`、WS 鉴权与重连通过 |
| **Phase 3A：独立业务模块** | 2 天 | 迁移 `Solo`、`Profile`、`Reminders`、`Push`、`SidebarGroups`、`Uploads` 至 `apps/api` | 对应契约测试与 `auth-phase3` 相关用例通过 |
| **Phase 3B：核心聊天域** | 2–3 天 | 迁移 `Channels`（含偏好/Canvas/Pins/成员/DM/临时频道定时任务）、`Messages`（含 Reactions/Threads）、`Bootstrap`（含 Search/Activity/Unread）至 `apps/api` | `channel-history`、`channel-read-receipts`、`mobile-protocol`、`api-query-budget-and-load` 通过 |
| **Phase 3C：Agent 与 Bot 生态** | 2–3 天 | 迁移 `Agents`（含 3 个 Adapter / `TurnOrchestratorService` / 轮询）、`BotApi`（10 端点）、`Sessions`（Sessions / Asks / HTTP Terminal Proxy）至 `apps/api` | `bubai-cli-bridge`、`bubai-bot-turn-complete`、`bubai-async-push`、`bubai-structured-mentions`、`turn-reactions` 全部通过 |
| **Phase 4：OpenAPI 契约收敛** | 2 天 | 全量补齐 Request/Response Zod DTO、`@ApiTags`/`@ApiOperation`、合并 Better Auth schema、落地 `openapi:export` | `apps/api/openapi.json` 校验通过，`/api/docs` 可完整交互 |
| **Phase 5：全量验收、切换与物理删除 `apps/server`** | 2–3 天 | 用 `BUBAI_SERVER_TARGET=api` 跑通全部 56 个 API E2E、UI E2E、`stress-200-users` 与 `api-performance`；切换 `Dockerfile`、GitHub Actions、根 `package.json` 指向 `apps/api`；**物理删除 `apps/server`** | 零 Bun 残留；`apps/server` 已彻底移除；全部测试与压测全绿 |

---

## 13. 高风险踩坑点与兼容策略

1. **错误体格式兼容**：NestJS 默认返回 `{ statusCode, message, error }`，而全端客户端与 E2E 依赖 `{ error: string }`。**必须**由 `GlobalHttpExceptionFilter` 统一转换，并将校验异常首条消息折叠为 `error` 字符串。
2. **Better Auth 与 Body Parser 冲突**：Better Auth 需读取原始请求流，`/api/auth/*` 路由**必须**跳过 Fastify/Express 的自动 JSON body parsing，直接交给 `better-auth/node` 的 `toNodeHandler(auth)`。
3. **ESM + `emitDecoratorMetadata` + `import type`**：注入的 Service / Policy / Mapper / DTO 禁止使用 `import type`；非类 Token（如 `DRIZZLE_DB`、`UPLOAD_STORAGE`）必须显式使用 `@Inject(TOKEN)`。
4. **上传 Range 206/416 与 Turn 鉴权**：保留 Safari 媒体探测的 `bytes=0-1` 处理与 `X-Bubai-Turn` / `X-Bubai-Source` 附件隔离校验，本地与 S3 双驱动均需覆盖 200/206/416 单测。
5. **宽容入参**：`AppZodValidationPipe` 保持 strip 未知字段，不启用 `strict()`，兼容已发布的旧版 CLI 与 Bot 客户端。
6. **PGlite WASM 打包**：确认 Docker Runner 镜像保留 `@electric-sql/pglite` 所需的 `.wasm` / `.data` 文件，且生产环境 `pg` Direct TLS (`sslnegotiation=direct`) 正常握手。

---

## 14. 验收标准与回归清单

1. **旧目录彻底清除 & 零 Bun 依赖**：`apps/server` 已物理删除，`apps/api` 源码、`package.json`、`Dockerfile` 中无任何 `bun` / `bun:*` / `import.meta.dir` / `oven/bun` 残留；
2. **Class-First 与架构门禁全绿**：`pnpm --filter @bubai/api lint`（ESLint + `lint-architecture.mjs` + `dependency-cruiser`）零报错，无顶层过程式业务函数、无单文件超 400 行、无 `forwardRef()` 循环依赖；
3. **构建与启动**：`pnpm --filter @bubai/api... build` 成功，`node apps/api/dist/main.js` 冷启动正常，`/health` 与 `/healthz` 返回 200；
4. **OpenAPI 完整**：`pnpm --filter @bubai/api openapi:export` 生成合法 OpenAPI 3.x 文档，覆盖全部 63 个业务端点与 Better Auth 端点；
5. **全量测试通过**：
   - `apps/api` 全部 Vitest 单元测试 + 新增盲区契约测试通过；
   - 现有 **56 个 API 级 E2E 用例**（覆盖认证安全、聊天/已读、Bot/CLI 桥接、性能/查询预算、200 并发压测）全部通过；
   - CI 中的浏览器 / Desktop UI E2E 全部通过；
6. **优雅重启验证**：容器收到 `SIGTERM` 时，在线 `/ws` 和 `/ws/bot` 客户端收到 `1012 (Service Restart)` 并触发自动重连，进程在 10 秒内干净退出。
