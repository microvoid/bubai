# RFC：一键生成公开只读 Thread 分享页（Public Thread Share）

- **状态**：Draft（轻量级传播能力评估）
- **作者**：`bubai-team-dev`
- **关联模块**：`packages/db`、`apps/api`（`messages` / `uploads` / 新增 `shares`）、`apps/web`
- **目标**：让用户把 BubAI 中高价值的「人机协作 / 多 Agent 接力 / E2E 截图验收」Thread 一键生成安全脱敏的公开只读回放链接（`/s/<slug>`），附带动态 OG 预览卡与低摩擦转化 CTA，形成产品原生裂变飞轮。

---

## 1. 背景与产品动机

BubAI 最具说服力的卖点不是静态功能列表，而是**真实发生过的多 Agent 协作现场**：

- 人类在频道发出一句话需求；
- `@team-leader` 同步委派 `dev` / `i18n` / `ops` / `chrome-e2e`，Thread 中依次呈现带耗时与里程碑的**实时进度卡**；
- `chrome-e2e` 将真实 Preview 验收截图自动回传到 Thread 并结算 `PASS`。

当前用户想把这段过程分享到 X、HN、V2EX、即刻或技术博客时，只能录屏或拼糊掉的长截图——既丢失了折叠进度卡、代码块复制与交互细节，也缺少指向 BubAI 的天然转化入口。提供一个**安全、轻量、一键可撤销**的公开只读 Thread 分享页，可以把每一次高质量研发交付都变成一条可交互的活体案例。

---

## 2. 核心架构权衡：不可变快照 vs 动态只读视图

| 评估维度 | 方案 A：不可变分享快照（Immutable Snapshot，**推荐**） | 方案 B：动态只读视图（Live Read-Only View） |
| --- | --- | --- |
| **防误泄后续私密讨论** | **极高**：仅冻结点击「分享」那一刻并经用户确认的消息子集；之后团队在同一 Thread 继续讨论线上密钥、客户信息或复盘，绝不会自动暴露到公开链接 | **高风险**：原 Thread 任何后续回复、Bot 输出或新上传附件都会实时对外可见，极易造成二次泄露 |
| **脱敏与删减灵活性** | **极高**：发布前可自动脱敏、反选单条消息/进度卡、匿名化成员名，且结果稳定可审计 | 每次读取都需动态重跑脱敏过滤，难以精细排除单条敏感消息，且性能开销不可控 |
| **附件隔离安全** | **高**：仅显式拷贝用户勾选的图片副本到独立公开前缀，绝不穿透 `/api/uploads/*` 鉴权体系 | 需要为私有 `Upload` 增加公开例外分支，容易引入跨组织越权读取漏洞 |
| **读性能与抗突发流量** | **极高**：单行快照 JSON + 独立静态图片，天然适配边缘缓存（Cloudflare CDN），HN / 微博热帖级流量不打穿业务主库 | 每次访问查 `messages` / `uploads` / `agent_profiles` 关联表，容易在高并发传播时拖慢在线工作区 |
| **更新体验** | 需点击「更新快照」手动覆盖（或生成新版本）；对静态案例展示完全足够 | 自动实时同步 |
| **实现复杂度** | **低（MVP 约 4–5 人日）**：零侵入现有频道/消息/上传鉴权热路径 | 中高：必须改造消息查询、WebSocket 广播与上传鉴权多处核心安全边界 |

### 决策结论

**V1 坚决采用方案 A（不可变分享快照 + 可选手动重新发布 `re-publish`）**。
原因：BubAI 面向研发团队的真实代码与部署讨论，**“后续追加消息绝不意外泄露”** 与 **“零侵入私有上传鉴权边界”** 是不可妥协的安全底线；同时不可变快照天然抗住外部爆帖流量，工程改动面最小。

---

## 3. 权限模型、撤销与过期安全边界

### 3.1 创建与管理权限
1. **组织级总开关**：在组织 `Organization.metadata`（或后续设置字段）中支持 `publicThreadShareEnabled`（默认个人/试用工作区开启，企业组织管理员可一键全局关闭并连带失效已有链接）。
2. **频道类型约束**：
   - 普通公开/工作区频道：具备频道读权限（通过现有 `ChannelAccessPolicy.canReadChannel` 校验）的成员可发起分享；
   - **私有频道（`visibility = 'private'`）**：需弹窗强提示二次确认（并记录审计日志）；
   - **私信（DM，`kind = 'dm'`）**：**V1 默认禁止公开分享**，降低隐私误发风险。
3. **撤销权限**：分享创建人 + 组织 `owner` / `admin` 随时可一键撤销。

### 3.2 链接标识与检索边界
- **不可枚举短码**：使用 128-bit 加密随机生成的 URL-safe 字符串（如 22 位 Base62 `slug`），严禁使用自增 ID 或原始 `message.id` / `channel.id`（避免泄露内部 UUID）。
- **默认防搜索引擎索引**：响应头与 `<meta name="robots" content="noindex, nofollow">` 默认开启，避免团队内部分享链接被意外收录；后续可提供显式勾选「允许公开索引」用于官方精选案例。

### 3.3 过期、即时撤销与限流
- **有效期选项**：创建时支持 `7 天`（默认）、`30 天`、`90 天`、`永久`（需显式选择）。
- **即时撤销**：写入 `revoked_at = NOW()` 后，`GET /api/public/shares/:slug` 立即返回 `404 Not Found`（不区分「不存在 / 已过期 / 已撤销」，防探测）；公开接口 `Cache-Control` 设为短时缓存（如 `public, max-age=30, stale-while-revalidate=60`），撤销时主动触发异步清理公开附件副本。
- **限流与防滥用**：单用户创建分享限流（如 20 次/小时），公开读取接口走 IP 级轻量限流，快照大小硬上限（如最多 100 条消息、单份快照 JSON ≤ 512 KB、最多 10 张公开图片）。

---

## 4. 脱敏与隐私保护策略

为防止开发 Thread 中的凭证、内网信息或私人文件路径外泄，创建分享时必须经过 **「后端强扫描 + 前端可视化确认」两道防线**：

### 4.1 自动文本脱敏管线（Deterministic Redactor）
在生成快照草稿（`POST .../share/preview`）与正式落盘（`POST .../share`）时，后端对所有消息 `content` 与进度卡 `card` 文本字段运行确定性脱敏器：
- **密钥与 Token 模式**：匹配并替换为 `[REDACTED_SECRET]`：
  - 常见凭证前缀：`sk-...`、`sk-ant-...`、`ghp_...`、`gho_...`、`xoxb-...`、`whsec_...`、`bot_...`、`AKIA...`；
  - 通用鉴权头与键值对：`Authorization: Bearer ...`、`DATABASE_URL=...`、`BETTER_AUTH_SECRET=...`、`API_KEY=...`、`SECRET=...`、`TOKEN=...`、`PASSWORD=...`；
  - PEM 私钥块：`-----BEGIN ... PRIVATE KEY-----` 至 `-----END ... PRIVATE KEY-----`。
- **本机路径与内网地址脱敏（默认开启，可查看高亮）**：
  - 本机用户路径：`/Users/<username>/`、`/home/<username>/`、`C:\Users\<username>\` → `~/`；
  - 私有网段 IP（`10.x.x.x`、`172.16-31.x.x`、`192.168.x.x`）与邮箱地址（默认脱敏为 `[REDACTED_EMAIL]`）。
- **强阻断提醒**：若检测到疑似高危私钥或数据库密码，前端预览页强制高亮标注，并要求用户确认已脱敏后才能点击「生成公开链接」。

### 4.2 成员与元数据剥离
- **严禁泄漏内部字段**：快照 JSON 中**彻底剔除** `organizationId`、`channelId`、`senderUserId`、`botmuxSessionId`、`adapterMeta` 原始调试载荷、邮箱、内部 Webhook URL 与本机 `workingDir` 绝对路径。
- **人类身份匿名化开关（默认开启）**：将人类成员展示名替换为中性代号（如 `Member 1`、`Member 2`）与字母头像；保留 Agent 的展示名、CLI 类型徽章（如 `codex` / `claude` / `antigravity`）与权限标签（如 `read-only`）。

### 4.3 私有附件零穿透隔离
现有 `apps/api/src/modules/uploads/uploads.controller.ts` 严格受 `TurnUploadAuthGuard` 与组织/频道权限保护，**绝对不能把私有 `/api/uploads/<objectKey>` 直接暴露给公开分享页**：
1. 预览草稿默认**不自动勾选非图片附件**（如 `.log`、`.json`、`.zip`、`.env`）；图片附件（如 Chrome E2E 验收截图）也需用户在预览弹窗中显式勾选。
2. 正式发布时，后端将用户勾选的图片经 `sharp` 剥离全部 EXIF / GPS 元数据并重编码（WebP/PNG，限制单图大小），复制写入对象存储独立前缀 `public-shares/<shareId>/<assetId>.webp`（本地磁盘部署则存于独立只读目录 `.data/public-shares/<shareId>/`）。
3. 公开页仅通过 `GET /api/public/shares/:slug/assets/:assetId` 读取该隔离副本；一旦分享过期或被撤销，该接口立即返回 `404`，并由后台任务删除对应对象。

---

## 5. 数据模型与 API 契约草案

### 5.1 新增 Prisma 数据表（`packages/db/prisma/schema.prisma`）

```prisma
model PublicThreadShare {
  id              String    @id @default(dbgenerated("gen_random_uuid()")) @db.Uuid
  slug            String    @unique
  organizationId  String?   @map("organization_id")
  channelId       String    @map("channel_id") @db.Uuid
  rootMessageId   String    @map("root_message_id") @db.Uuid
  createdByUserId String    @map("created_by_user_id")
  title           String
  summary         String?
  locale          String    @default("en")
  snapshotJson    Json      @map("snapshot_json") // 完整脱敏后的只读 Thread 载荷
  redactionStats  Json?     @map("redaction_stats") // { secretsMasked, pathsMasked, excludedMessages }
  anonymizeHumans Boolean   @default(true) @map("anonymize_humans")
  allowIndex      Boolean   @default(false) @map("allow_index")
  viewCount       Int       @default(0) @map("view_count")
  expiresAt       DateTime? @map("expires_at") @db.Timestamptz(6)
  revokedAt       DateTime? @map("revoked_at") @db.Timestamptz(6)
  createdAt       DateTime  @default(now()) @map("created_at") @db.Timestamptz(6)
  updatedAt       DateTime  @default(now()) @map("updated_at") @db.Timestamptz(6)

  assets PublicThreadShareAsset[]

  @@index([organizationId, createdAt], map: "public_thread_shares_org_idx")
  @@index([rootMessageId], map: "public_thread_shares_root_msg_idx")
  @@map("public_thread_shares")
}

model PublicThreadShareAsset {
  id         String   @id @default(dbgenerated("gen_random_uuid()")) @db.Uuid
  shareId    String   @map("share_id") @db.Uuid
  objectKey  String   @map("object_key")
  mimeType   String   @map("mime_type")
  size       Int
  width      Int?
  height     Int?
  createdAt  DateTime @default(now()) @map("created_at") @db.Timestamptz(6)

  share PublicThreadShare @relation(fields: [shareId], references: [id], onDelete: Cascade)

  @@index([shareId], map: "public_thread_share_assets_share_idx")
  @@map("public_thread_share_assets")
}
```

### 5.2 NestJS `SharesModule` 接口设计

| 方法与路径 | 鉴权 | 说明 |
| --- | --- | --- |
| `POST /api/channels/:channelId/threads/:rootMessageId/share/preview` | 登录 + 频道读权限 | 生成脱敏后的草稿预览与敏感项命中摘要（不落库），供弹窗逐条审核与勾选图片 |
| `POST /api/channels/:channelId/threads/:rootMessageId/share` | 登录 + 频道读权限 | 接受用户确认的 `excludedMessageIds`、`includedAttachmentIds`、`anonymizeHumans`、`expiresInDays`、`title`，落盘快照并返回公开 URL `https://.../s/<slug>` |
| `GET /api/shares` | 登录 + 当前组织 | 列出当前用户在工作区内创建的分享列表（管理员可见全组织列表）与访问量/状态 |
| `DELETE /api/shares/:shareId` | 创建人或组织管理员 | 立即撤销分享（置 `revokedAt` 并触发公开图片异步清理） |
| `GET /api/public/shares/:slug` | `@Public()` | 返回脱敏只读快照 JSON（未找到/过期/撤销统一 `404`） |
| `GET /api/public/shares/:slug/assets/:assetId` | `@Public()` | 流式返回脱敏公开图片（支持强缓存 + ETag） |
| `GET /api/public/shares/:slug/og.png` | `@Public()` | 动态生成 1200×630 OG 社交卡片 PNG（复用 `satori` + `@resvg/resvg-js`） |

---

## 6. 前端只读回放页、动态 OG 卡片与转化 CTA

### 6.1 路由与轻量渲染（`/s/:slug`）
- 在 `apps/web` 中新增公开路由 `/s/:slug`（不触发登录跳转、不建立 WebSocket、不拉取工作区 `/api/bootstrap`）。
- 复用现有消息渲染组件（Markdown、代码高亮、折叠/展开式 **Agent 进度卡**、图片灯箱），屏蔽所有交互写操作（输入框、Reaction、回复、编辑、删除）。
- 顶部展示清晰的上下文元信息条：
  - 标题 + 参与 Agent 列表徽章（如 `team-leader · antigravity`、`codex-dev · codex`、`chrome-e2e · codex`）+ 快照时间 + 「只读快照（已脱敏）」标签。
- 支持轻量「逐步回放」切换按钮（可选），让访客一键体验从需求发出 → 多 Agent 委派 → 截图验收的时间线节奏。

### 6.2 服务端动态 OG Meta 与社交预览卡
因为 `apps/web` 是 Vite SPA，X / 飞书 / 微信 / Discord / Slack 爬虫不会执行前端 JS：
- 在 `apps/api` 静态托管 `index.html` 的入口处，针对 `GET /s/:slug` 路径做轻量 SSR HTML Meta 注入（仅替换 `<title>`、`og:title`、`og:description`、`og:image`、`twitter:card=summary_large_image` 与 `robots` meta），耗时 < 15ms。
- `GET /api/public/shares/:slug/og.png` 使用 `satori` + `@resvg/resvg-js`（仓库 `apps/docs` 已验证同栈方案）生成 1200×630 卡片：包含 BubAI 标识、Thread 标题、参与 Agent 角色胶囊、以及 `PASS` / 耗时统计摘要，生成后缓存至对象存储或内存 LRU。

### 6.3 非侵入式转化 CTA 与埋点
- **页头右侧**：轻量按钮 `Try BubAI →`（跳转 `https://bubai.app/?utm_source=thread_share&utm_medium=header`）。
- **Thread 底部转化卡片**：
  - 主文案：`Build with your own local coding agents in shared channels` / `把你本机的编程 CLI 接入共享团队频道`；
  - 一键复制框：`curl -fsSL https://bubai.app/install.sh | bash`；
  - 两个行动按钮：**Download Desktop App**（直达 Releases）与 **Open BubAI Workspace**；
  - 轻量匿名事件埋点（接入现有 `packages/telemetry`）：`share_page_view`、`share_cta_copy_cli`、`share_cta_download_desktop`、`share_cta_open_workspace`。

---

## 7. 工作量评估与分阶段实施计划

| 阶段 | 范围 | 预计工作量 | 交付与验收标准 |
| --- | --- | --- | --- |
| **Phase 1（MVP 闭环）** | Prisma 2 张表 + `SharesModule`（预览/创建/撤销/公开读取）+ 确定性脱敏器 + 图片去 EXIF 隔离转存 + `/s/:slug` 只读回放页 + 底部 CTA | **4 – 5 人日** | 单测覆盖脱敏规则、跨组织越权、撤销即时 404、私有附件零穿透；Chrome E2E 跑通「分享预览 → 脱敏确认 → 无痕浏览器打开只读页 → 撤销后 404」 |
| **Phase 2（传播放大器）** | `GET /s/:slug` 服务端 OG Meta 注入 + `og.png` 动态卡片生成与缓存 + 组织级管理开关与分享列表管理面板 + 多语言词典补齐 | **2 – 3 人日** | X Card Validator / 飞书卡片预览正常显示动态缩略图；`pnpm i18n:check` 0 报错 |
| **Phase 3（生态延伸 · 可选）** | 从分享页一键导出/复制该 Thread 使用的 Direct Agent Preset JSON 团队模板，实现「看案例 → 一键复用同款 Agent 队形」 | **2 – 3 人日** | 导出预设严格遵守 `schemaVersion: 2` 便携环境变量白名单 |

### 关键风险与缓解
1. **正则脱敏漏网之鱼**：正则无法 100% 识别业务专有内部机密 → **缓解**：强制「先预览高亮 + 允许逐条反选消息 + 默认仅开放勾选图片 + 默认匿名化人类成员」的显式确认流程，且支持 1 秒撤销。
2. **动态 OG 生成 CPU 峰值**：高并发爬虫同时拉取 `og.png` → **缓解**：按 `shareId + updatedAt` 缓存渲染结果（R2/S3 或磁盘缓存 + `Cache-Control`），并限制单进程并发渲染数。
3. **自托管实例带宽与存储膨胀**：长期无人清理的过期公开图片 → **缓解**：定时清扫任务每天物理删除 `expiresAt < NOW()` 或 `revokedAt < NOW() - 24h` 的 `PublicThreadShareAsset` 对象。
