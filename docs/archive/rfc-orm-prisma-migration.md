# BubAI ORM 迁移方案：Drizzle ORM → Prisma ORM

> **适用范围**：`@buzz-botmux/db`（`packages/db`）、`@bubai/auth`（`packages/auth`）、`@bubai/api`（`apps/api`）、`tests/` 及 `Dockerfile` / CI。  
> **迁移目标**：
> 1. 将数据访问层从 Drizzle ORM 全面切换为 **Prisma ORM**（NestJS 标准 `PrismaService` 模式）；
> 2. **100% 兼容线上存量 PostgreSQL 表结构与数据**（零破坏性 DDL、保留全部 Partial Index 与 PL/pgSQL Trigger）；
> 3. **完整保留双驱动能力**（生产 `pg.Pool` + PG17 Direct TLS ALPN，本地与 E2E 继续使用零配置 `@electric-sql/pglite`）；
> 4. **守住现有 SQL Query Budget 与并发性能基线**，不引入 N+1 或延迟退化。

---

## 1. 现状盘点

| 维度 | 当前实现 | 迁移影响面 |
| --- | --- | --- |
| **数据表规模** | **共 30 张表**：`packages/auth` 11 张 Better Auth 表 + `packages/db` 19 张业务表 | 需在 `prisma/schema.prisma` 中 1:1 映射全部 30 个 Model（精确 `@map` / `@@map`） |
| **Schema 与 DDL** | 手写幂等 `DDL`（`packages/db/src/index.ts`）+ `AUTH_DDL`（`packages/auth/src/ddl.ts`），启动时自动执行 | 需过渡到 Prisma Schema + 自定义 SQL Migration（承载 Trigger / Partial Index） |
| **PostgreSQL 高级特性** | **2 个 PL/pgSQL Trigger** + **8 个 Partial / Expression Unique Index** + 6 列 `jsonb` | Prisma PSL 不原生支持 Trigger / `WHERE` 过滤索引 / `COALESCE` 唯一索引，必须用自定义 SQL Migration 托管 |
| **双驱动与连接池** | 生产：`pg.Pool`（含 PG17 `sslnegotiation=direct` ALPN 自定义 TLS stream）；本地/E2E：`@electric-sql/pglite` | 必须使用 **Prisma Driver Adapters**，不能用传统直连 Rust Engine |
| **Better Auth** | `packages/auth/src/index.ts` 使用 `drizzleAdapter(database, { provider: 'pg', schema })` | 切换为官方 `prismaAdapter(prisma, { provider: 'postgresql' })` |
| **API 业务引用** | `apps/api/src/` 共 **55 个文件**注入 `DRIZZLE_DB`，其中 **6 处**使用 `db.execute(sql\`...\`)` | 支持与 Drizzle 共享底层连接池**按模块双轨渐进迁移**，逐批回归 |
| **可观测与测试基础设施** | `AsyncLocalStorage` 每请求 SQL 计数（`runWithDbMetrics` / `BUBAI_DB_METRICS=1`）+ 慢 DB 故障注入（`BUBAI_DB_FAULT_READ_MS` / `WRITE_MS`） | 挂载在底层 `Pool` / `PGlite` 驱动层即可 100% 复用 |
| **架构门禁** | `apps/api/eslint.config.mjs` 禁止 Controller 导入 `@buzz-botmux/db` | 同步扩展为禁止 Controller 导入 `@prisma/client` / `PrismaService` |

---

## 2. 关键架构决策

### 2.1 Prisma 版本与引擎架构：Driver Adapters（无 Rust Query Engine）

- **选型**：采用 **Prisma 6（`driverAdapters` + `queryCompiler` / client engine）或 Prisma 7（纯 TypeScript Client）**，统一通过 **Driver Adapter** 驱动。
- **核心收益**：
  1. **原生兼容 PGlite**：传统 Prisma Rust Query Engine 只能连 TCP/Unix Socket 的 PostgreSQL，无法直连进程内 WASM PGlite；Driver Adapter 在 JS/TS 进程内直接执行 SQL，天然打通 PGlite。
  2. **完整保留 PG17 Direct TLS ALPN**：复用现有 `buildPgPoolConfig(databaseUrl)` 创建的 `pg.Pool`，传给 `@prisma/adapter-pg`，无需放弃 PG17 Direct TLS。
  3. **Docker 镜像精简且无 OpenSSL 兼容坑**：摆脱 ~40MB 的 `libquery_engine-debian-openssl-3.0.x.so.node` 原生二进制。

### 2.2 双驱动接入方案（PostgreSQL + PGlite）

```text
                    ┌──────────────────────────┐
                    │   NestJS PrismaService   │
                    │  (extends PrismaClient)  │
                    └────────────┬─────────────┘
                                 │ SqlDriverAdapter
                ┌────────────────┴────────────────┐
                ▼                                 ▼
   ┌─────────────────────────┐       ┌─────────────────────────┐
   │   @prisma/adapter-pg    │       │  PGliteDriverAdapter    │
   │  (包装现有 pg.Pool)      │       │ (包装 @electric-sql/    │
   │  含 PG17 Direct TLS     │       │       pglite)           │
   └────────────┬────────────┘       └────────────┬────────────┘
                │                                 │
      ┌─────────┴─────────────────────────────────┴─────────┐
      │   统一拦截层：runWithDbMetrics (ALS 计数)            │
      │             + attachFaultInjection (慢 DB 故障注入)  │
      └─────────────────────────────────────────────────────┘
```

- **PostgreSQL 驱动**：使用官方 `@prisma/adapter-pg` 包装现有 `pg.Pool`。
- **PGlite 驱动**：使用 `prisma-pglite-adapter` 或在 `packages/db/src/pglite-adapter.ts` 实现约 ~120 行薄封装的 `SqlDriverAdapter`（实现 `queryRaw` / `executeRaw` / `startTransaction` / `executeScript`），直接对接 `@electric-sql/pglite` 0.5.8，避免引入过重第三方依赖。
- **Query 计数 & 慢 DB 注入**：直接在注入给 Adapter 的 `pool.query` / `pglite.query` 上挂接代理（或在 Prisma `$extends` 的 `query.$allModels.$allOperations` + `$queryRaw` 计数），确保 `BUBAI_DB_METRICS=1`（`X-Bubai-Db-Queries`）和 `slow-db-fault-diagnosis.e2e.test.ts` **零改动通过**。

### 2.3 PostgreSQL 高级特性与零破坏迁移（Baseline）

线上生产库已有存量表、数据、Trigger 和 Partial Index，迁移必须遵循 **“Prisma 适配现有表，不反向破坏现有表”**：

1. **命名 100% 对齐**：
   - 所有 Model 使用 `@@map("snake_case_table")`、字段使用 `@map("snake_case_col")`，TS 代码保持 camelCase，数据库列名一字不改。
   - Better Auth 表名保持精确小写/双引号映射（`"user"`, `"session"`, `"account"`, `"verification"`, `"organization"`, `"team"`, `"team_member"`, `"member"`, `"invitation"`, `"device_code"`, `"apikey"`）。
2. **Baseline + 自定义 SQL Migration**：
   - 使用 `prisma migrate diff` 对比现有库生成 `0000_init` baseline migration，生产环境首次部署通过 `prisma migrate resolve --applied 0000_init` 标记基线（不重建表）。
   - 将以下 **Prisma PSL 无法表达的 PostgreSQL 对象** 收归独立的自定义 SQL Migration（及 PGlite 启动 bootstrap SQL）：
     - **2 个 PL/pgSQL Trigger**：
       - `refresh_temporary_channel()` + `refresh_temporary_channel_on_message`（`AFTER INSERT ON messages`）
       - `bind_private_attachments()` + `bind_private_message_attachments`（`AFTER INSERT OR UPDATE OF attachments ON messages`）
     - **8 个 Partial / Expression Unique Index**：
       - `channels_expiry_idx`（`WHERE archived = false AND expires_at IS NOT NULL`）
       - `channels_org_name_uidx`（`COALESCE(organization_id, ''), name`）
       - `channels_org_dm_key_uidx`（`COALESCE(organization_id, ''), dm_key WHERE dm_key IS NOT NULL`）
       - `messages_channel_roots_created_idx`（`WHERE thread_id IS NULL AND deleted_at IS NULL`）
       - `messages_channel_thread_created_idx`（`WHERE thread_id IS NOT NULL AND deleted_at IS NULL`）
       - `messages_sender_agent_created_idx`（`WHERE sender_agent_id IS NOT NULL AND deleted_at IS NULL`）
       - `messages_running_agent_created_idx`（`WHERE sender_agent_id IS NOT NULL AND deleted_at IS NULL AND card->>'status' = 'running'`）
       - `agent_profiles_org_adapter_ext_uidx`（`COALESCE(organization_id, ''), adapter_type, external_id WHERE external_id IS NOT NULL`）
       - `uploads_pending_solo_idx`（`WHERE pending_attachment IS NOT NULL`）
   - **PGlite 启动建表**：本地开发与 E2E 启动 PGlite 时，依然执行合并后的幂等 DDL（或 `prisma/migrations/*/migration.sql`），保持毫秒级冷启动，无需外部 Postgres 实例。

### 2.4 Better Auth 适配器切换

- `packages/auth/src/index.ts`：
  ```ts
  import { prismaAdapter } from 'better-auth/adapters/prisma';

  // 原先：database: drizzleAdapter(database, { provider: 'pg', schema })
  // 改为：
  database: prismaAdapter(prisma, { provider: 'postgresql' }),
  ```
- **注意事项**：
  - `packages/auth` 中的扩展字段（`user.kind`, `user.botCreatedByUserId`, `user.botDisabledAt`, `team.memberCount`, `teamMember.membershipKey`, `apikey`）在 `schema.prisma` 中显式声明并加 `@map(...)`。
  - 移除 `packages/auth/scripts/annotate-self-references.mjs` 与 `drizzle-kit` 依赖；后续如需升级 Better Auth 插件，通过 `npx @better-auth/cli generate` 输出 Prisma diff 核对即可。

### 2.5 NestJS 集成与 Class-First 门禁对齐

- `apps/api/src/database/` 重构为标准 NestJS `PrismaService`：
  - `PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy`
  - 保留 `DatabaseModule`（`@Global()`），导出 `PrismaService` 与 `DATABASE_DRIVER`。
- **更新 3 层 Lint 门禁**：
  - `apps/api/eslint.config.mjs`：`*.controller.ts` 禁止导入 `@buzz-botmux/db`、`@prisma/client`、`PrismaService`（继续强制 Controller 薄层）。
  - `apps/api/scripts/lint-architecture.mjs`：保持 Class-First 校验，允许 `PrismaService` 作为 `@Injectable()` 注入 Service / Policy / Guard。

---

## 3. 30 张表 Schema 映射清单

### 3.1 Better Auth 模型（11 张表）

| Prisma Model | DB 表名 (`@@map`) | 关键映射说明 |
| --- | --- | --- |
| `User` | `user` | 含自定义扩展列 `kind`, `botCreatedByUserId` (`bot_created_by_user_id`), `botDisabledAt` (`bot_disabled_at`) |
| `Session` | `session` | `activeOrganizationId`, `activeTeamId`, `impersonatedBy` |
| `Account` | `account` | 复合关联 `userId -> user.id` |
| `Verification` | `verification` | `identifier` 索引 |
| `Organization` | `organization` | `slug` 唯一索引 |
| `Team` | `team` | 含 `memberCount` (`member_count`) |
| `TeamMember` | `team_member` | 含 `membershipKey` (`membership_key` unique) |
| `Member` | `member` | 组织成员角色 |
| `Invitation` | `invitation` | 组织邀请 |
| `DeviceCode` | `device_code` | OAuth Device Auth（`deviceCode`, `userCode` unique） |
| `Apikey` | `apikey` | Better Auth `@better-auth/api-key`（注意表名为 `apikey`） |

### 3.2 BubAI 业务模型（19 张表）

| Prisma Model | DB 表名 (`@@map`) | 主键 / 特殊字段 |
| --- | --- | --- |
| `SoloWorkspace` | `solo_workspaces` | `@id @db.Uuid` |
| `Channel` | `channels` | `@id @default(dbgenerated("gen_random_uuid()")) @db.Uuid`；3 个 Partial/Expression 索引由 SQL Migration 维护 |
| `AsyncAgentTurn` | `async_agent_turns` | `@id @db.Uuid`，`context Json`（TS 侧用 `AsyncAgentTurnContext` 断言/封装） |
| `ProfileStatus` | `profile_statuses` | `@id` (`user_id`) |
| `PushDevice` | `push_devices` | `@id` (`token`) |
| `ChannelCanvas` | `channel_canvases` | `@id @db.Uuid` (`channel_id`) |
| `ChannelRead` | `channel_reads` | `@@id([channelId, userId])`，`lastReadAt` 默认 `'epoch'::timestamptz` |
| `SidebarGroup` | `sidebar_groups` | `@id @db.Uuid` |
| `ThreadRead` | `thread_reads` | `@@id([rootMessageId, userId])` |
| `ChannelMember` | `channel_members` | `@@unique([channelId, userId])`, `@@unique([channelId, agentId])` |
| `Message` | `messages` | `card Json?`, `attachments Json?`, `adapterMeta Json?`；4 个 Partial 索引 + 2 个 Trigger 由 SQL Migration 维护 |
| `MessageReminder` | `message_reminders` | `@@id([userId, messageId])` |
| `VisibleRootRead` | `visible_root_reads` | `@@id([messageId, userId])` |
| `MessageReaction` | `message_reactions` | `@@id([messageId, userId, emoji])` |
| `MessagePin` | `message_pins` | `@@id([channelId, messageId])` |
| `BotmuxBinding` | `botmux_bindings` | `@@id([channelId, botId])` |
| `AgentProfile` | `agent_profiles` | `@id` (`agent_id`)，`capabilities Json?`；Expression Unique Index 由 SQL Migration 维护 |
| `ActivityReadMark` | `activity_read_marks` | `@@id([userId, scope, grouped])` |
| `Upload` | `uploads` | `@id` (`stored_name`)，`pendingAttachment Json?`；Partial Index 由 SQL Migration 维护 |

> **JSONB 类型安全建议**：在 `packages/db` 中保留 `MessageCardData`、`MessageAttachment`、`AsyncAgentTurnContext` 等领域接口导出，并可选集成 `prisma-json-types-generator`（或封装统一类型转换 Mapper），避免业务代码里散落 `as unknown as`。

---

## 4. SQL Query Budget 与性能防退化指南

目前 `api-query-budget-and-load.e2e.test.ts` 对核心接口有严格查询次数上限（如 `GET /api/bootstrap <= 14`、`GET /api/unread <= 6`、`GET /api/channels/:id/messages <= 8`、`POST /api/agents/provision <= 12`）。切换 Prisma 时必须规避以下 5 个高频坑：

| Prisma 常见陷阱 | 退化风险 | 强制规避方案 |
| --- | --- | --- |
| 1. `include` / `select` 嵌套关系默认多条 `SELECT ... WHERE id IN (...)` | 查询次数直接翻倍，击穿 Query Budget | 启用 `relationJoins`（`relationLoadStrategy: 'join'`）或对热路径使用单条 `$queryRaw` |
| 2. Prisma `upsert()` 仅支持单行，循环 `upsert` 会变成 N 条 SQL | 批量标记已读、群 DM 成员写入、reaction 批量更新性能雪崩 | 保留 `$executeRaw` 执行 `INSERT ... VALUES ... ON CONFLICT DO UPDATE`（原 6 处 `db.execute` 本就是为此而生） |
| 3. `findMany` + `count` 串行执行 | 慢 DB 注入下 RTT 翻倍 | 使用 `Promise.all` 或 `prisma.$transaction([...])` 并发/批处理 |
| 4. JSONB 路径查询（如 `card->>'status' = 'running'`） | Prisma `JsonFilter` 生成的 SQL 可能无法命中 `messages_running_agent_created_idx` 部分索引 | 对依赖部分索引的查询显式使用 `$queryRaw` 并用 `EXPLAIN` 确认命中索引 |
| 5. `UPDATE ... RETURNING` / `DELETE ... USING` | Prisma `deleteMany` 不返回被删行，也不支持 `DELETE ... USING` | `channel-preferences.service.ts` 等多表关联删除继续使用 `$executeRaw` |

---

## 5. 渐进式双轨迁移路线图（Repository 抽象 + A/B 压测先行）

为了保证**每一步都能编译、跑通 E2E、可量化对比性能、进退皆可**，采取“**Repository 抽象 + `BUBAI_ORM=drizzle|prisma` 开关 + 3 核心域 Pilot A/B 压测 → 决策后全量迁移**”策略：

### Phase 0：Prisma 7 基础设施 + 双驱动共享连接池（`packages/db`）
- 安装 `prisma@7`、`@prisma/client@7`、`@prisma/adapter-pg@7`、`@prisma/driver-adapter-utils@7`（纯 TS Client，无 Rust Query Engine）。
- 编写 `packages/db/prisma/schema.prisma`（完整 30 张表，精确 `@map` / `@@map`）与 `packages/db/src/pglite-adapter.ts`（实现 `SqlDriverAdapterFactory` 对接 `@electric-sql/pglite`）。
- 升级 `openChatDatabase()`：**同时返回 `db`（原 Drizzle）与 `prisma`（新 PrismaClient），两者共享同一个 `pg.Pool` / `PGlite` 实例**，且共享同一套 `runWithDbMetrics`（在驱动层统一计数）与 `attachFaultInjection`。
- 验证：`pnpm --filter @buzz-botmux/db build` 通过；单测验证 Prisma 在 PGlite 下 UUID/Date/JSONB/Transaction/Unique Conflict (`P2002`) 与 `runWithDbMetrics` 准确计数。

### Phase 1（Pilot）：3 大热路径域 Repository 抽象 + `BUBAI_ORM=drizzle|prisma` A/B 压测
在 `apps/api` 引入按业务域建模的 Repository 抽象（依赖倒置，Service/Policy 不再直接依赖 ORM），并在 `DatabaseModule` 通过 `BUBAI_ORM=drizzle|prisma` 动态绑定实现：
1. **`BootstrapRepository`**（重聚合只读：`GET /api/bootstrap`、`GET /api/unread`、`GET /api/activity`）
2. **`MessageRepository`**（高频分页读写：`GET/POST /api/channels/:id/messages`、`threads`）
3. **`ChannelRepository`**（多表关联 + 已读/偏好：`read`、`members`、`placement`、`settings`）

完成后在同一环境下分别以 `BUBAI_ORM=drizzle` 与 `BUBAI_ORM=prisma` 运行 4 套基准回归并输出 A/B 对比表：
- `api-query-budget-and-load.e2e.test.ts`（单接口 SQL 次数 + 12 并发 p50/p95）
- `api-performance.e2e.test.ts`（核心接口响应延迟）
- `stress-200-users.e2e.test.ts`（200 并发 req/s、错误率）
- `slow-db-fault-diagnosis.e2e.test.ts`（慢 DB 故障注入 RTT 放大倍数）

> **Go / No-Go 决策点**：只有当 Prisma 在 SQL 次数、p50/p95、200 并发吞吐与 PGlite 稳定性全部达标后，才进入 Phase 2~5 全量铺开；否则零成本切回 `BUBAI_ORM=drizzle` 并保留干净的 Repository 分层。

### Phase 2：迁移 `@bubai/auth` + 其余业务域 Repository（Batch A）
- `packages/auth/src/index.ts` 支持 `prismaAdapter(prisma, { provider: 'postgresql' })`。
- 抽象并实现 `Solo`、`Profile`、`Reminders`、`Push`、`SidebarGroups`、`Uploads` Repository 双实现。
- 更新 `eslint.config.mjs` 与 `lint-architecture.mjs`：禁止 Controller/Service/Policy 直接导入 ORM，只允许 `*.repository.ts` 接触 ORM。

### Phase 3：补齐剩余域 Repository（Batch B & C）
- 补齐 `Realtime`、`Agents`、`BotApi`、`Sessions` 及 `Channels`/`Messages`/`Bootstrap` 其余子服务的 Repository 抽象。
- 跑通全部 API E2E + UI 持久化 E2E（`BUBAI_ORM=prisma`）。

### Phase 4：全量回归与生产冒烟
- 迁移 `tests/e2e/auth-phase1.e2e.test.ts` 中对 `@buzz-botmux/db` 的直接调用。
- 在 `BUBAI_ORM=prisma` 下跑通全量单元、契约、API E2E、UI 持久化 E2E、200 并发压测与慢 DB 故障注入。

### Phase 5：彻底移除 Drizzle + Docker / CI 收口
- 移除 `drizzle-orm`、`drizzle-kit`、`DRIZZLE_DB` token、`Drizzle*Repository`、`packages/db/src/schema.ts`、`packages/auth/src/schema.ts`。
- 更新 `Dockerfile`：builder 阶段在 `pnpm --filter @buzz-botmux/db build` 前执行 `prisma generate`。
- 更新 `pnpm-lock.yaml`，验证 `pnpm install --frozen-lockfile --dry-run` 与 `NODE_ENV=production` 启动冒烟。

---

## 6. 风险点与应对

| 风险项 | 等级 | 缓解措施 |
| --- | :---: | --- |
| **PGlite Driver Adapter 细节差异**（如 `timestamptz`、UUID、JSONB 序列化、`bigint`/空结果处理） | 高 | Phase 0 先写针对 PGlite Adapter 的全类型单元契约测试（UUID/Date/JSONB/Array/Transaction Rollback/Unique Conflict `P2002`） |
| **错误码映射变化**（PG `23505` unique violation → Prisma `P2002`） | 中 | 搜索现有代码中所有对 `23505` / `code` / `cause` 的判断（如并发创建 DM、重复加成员、重复 reaction），统一收口到错误判定 helper |
| **Prisma 触发 Trigger 异常包装**（如 `Temporary channel has expired`） | 中 | 确认 Prisma `PrismaClientKnownRequestError` / `RawQueryError` 透传 Postgres `RAISE EXCEPTION` 消息，并用现有临时频道 E2E 验证 |
| **Query Budget 超标** | 中 | 热路径允许保留 `$queryRaw` / `$executeRaw`，每次 Batch 迁移完立刻跑 `api-query-budget-and-load` 对比基线 |
| **线上存量库首次部署** | 高 | 生产环境**禁止**运行 `prisma db push`；采用幂等 SQL / `prisma migrate resolve --applied` 基线对齐，不删改任何现有列或索引 |

---

## 7. 交付前强制验收清单

1. `pnpm --filter @bubai/api lint`（ESLint 禁 Controller 调 Prisma + `lint-architecture` + `depcruise` 0 违规）全绿；
2. `pnpm --filter @bubai/api typecheck && pnpm --filter @bubai/api... build` 全绿；
3. `pnpm --filter @bubai/auth test && pnpm --filter @bubai/api test` 全绿；
4. 核心 API E2E、UI 持久化 E2E、SQL Query Budget、200 并发压测、慢 DB 注入全部通过且指标不劣于当前 Drizzle 基线；
5. 全局 grep 确认仓库（除 `references/`）零 `drizzle-orm` / `drizzle-kit` / `DRIZZLE_DB` 残留；
6. `NODE_ENV=production` 与 `Dockerfile` 构建冒烟通过。
