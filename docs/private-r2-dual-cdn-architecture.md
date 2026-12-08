# Private R2 + 境内外双 CDN 签名加速通用架构方案

> 一套**低成本、全私有存储、零直链泄露、支持 Self-Hosted 渐进降级**的附件分发架构，可直接抽象并独立抽离为通用媒体分发组件（适用于 IM / 协作工具 / SaaS / AI Agent 平台）。

---

## 1. 设计背景与核心原则

传统对象存储 + CDN 方案在团队协作 / 私有内容场景下常见三个痛点：

1. **消息/数据库里写死公开 CDN 直链**：权限与存储脱钩（成员离职、频道转私密、消息删除后旧链接仍永久可访问）；换域名需洗库；国内按流量计费 CDN 易被盗链。
2. **直接用 S3 / R2 Presigned URL 过 CDN**：R2 Custom Domain 不校验 S3 签名；S3 签名绑定 `Host` 且每次变化，导致 CDN 按全 URL 缓存命中率为 0，若忽略参数缓存又会被绕过鉴权。
3. **境内外双 CDN 签名算法割裂**：国内腾讯云 CDN（时间戳防盗链）与 Cloudflare 付费版内置 WAF Token Auth 算法不兼容，应用层签发链接时无法预判用户最终解析到境内还是境外节点。

本方案坚持以下四条原则：

* **存储 100% 私有**：R2 桶不绑定公开 Custom Domain、不开启 `r2.dev`。
* **应用内只存相对路径**：业务数据永远只保存 `/api/uploads/<id>`，绝不持久化公网 CDN URL。
* **境内外共用同一套签名协议**：统一采用腾讯云 CDN 原生支持的 **Type D（十六进制）** 签名格式，海外由轻量 Cloudflare Worker 执行完全一致的验签。
* **Self-Hosted 零门槛**：不依赖任何云厂商锁定，未配置 CDN 时自动降级为后端鉴权流式代理。

---

## 2. 总体架构与请求链路

下面是私有附件链路。公开静态资源单独通过 `cdn.marktion.cn` → `r2-public.microvoid.io` → `bubai-cf-public-worker`，公开 Worker 只接受 `bubai/public/`，不配置签名或回源密钥。

```mermaid
flowchart LR
    Client["Client (Web / Desktop / Mobile / Bot)"]
    App["App Server (/api/uploads/:id)"]
    DNS["GeoDNS (DNSPod)"]
    TC["Tencent Cloud CDN (Mainland China)"]
    CF["Cloudflare Edge + Worker (Overseas & Origin Gateway)"]
    R2[("Private Cloudflare R2 Bucket")]

    Client -->|"1. GET /api/uploads/:id (Cookie/Bearer)"| App
    App -->|"2. AuthZ OK -> 302 Location: cdn.example.com/path?sign=...&t=..."| Client
    Client -->|"3. Resolve cdn.example.com"| DNS

    DNS -->|"Mainland China"| TC
    DNS -->|"Overseas (Cloudflare for SaaS)"| CF

    TC -->|"4a. Verify Type D sign & t -> Cache Hit"| Client
    TC -->|"4b. Cache Miss -> Pull with X-Origin-Secret"| CF
    CF -->|"5. Verify sign & t (or X-Origin-Secret) -> Edge Cache / R2 Binding"| R2
```

### 两条加速路径
1. **中国内地用户**：命中腾讯云 CDN 边缘节点 → 边缘直接校验 Type D 签名 → 忽略 `sign`/`t` 查缓存；仅首次未命中时携带 `X-Origin-Secret` 回源到 Cloudflare Worker。
2. **海外用户**：经 Cloudflare for SaaS 命中离用户最近的 Cloudflare 边缘节点 → Worker 在边缘校验同一套 Type D 签名（< 1ms）→ 查同机房 Edge Cache，未命中则通过 Cloudflare 内网 R2 Binding 直读。

---

## 3. 跨云统一签名协议（Type D Hex 规范）

### 3.1 URL 格式
```text
https://<cdn-domain>/<url-encoded-object-key>?sign=<md5-hex>&t=<unix-sec-hex>
```

### 3.2 签名计算
```text
pathname = "/" + objectKey.split("/").map(encodeURIComponent).join("/")
t        = alignedUnixSec.toString(16)            // 小写十六进制 Unix 秒级时间戳（签发时间）
sign     = md5(CDN_SIGN_KEY + pathname + t)       // 32 位小写十六进制 MD5
```
> **密钥长度注意**：腾讯云 CDN Type D 主密钥要求 **6~32 位字母数字**，建议使用 `openssl rand -hex 16` 生成 32 位密钥；`ORIGIN_SECRET` 则可用 `openssl rand -hex 32` 生成 64 位。
> **Cloudflare for SaaS 路由注意**：在回退源所在 Zone 的 **Workers Routes** 中需添加 `<cdn-domain>/*` 指向该 Worker。

### 3.3 时间窗口对齐（Cache-Friendly Bucketing）
为避免每次请求生成不同的 `t` 导致浏览器本地缓存失效，签发时间戳按固定时间桶向下取整：

```text
bucketSec      = min(300, max(1, floor(ttlSec / 6)))   // ttl=1800s 时按 300s (5 分钟) 对齐
alignedUnixSec = floor(nowSec / bucketSec) * bucketSec
```

* 同一 5 分钟窗口内，同一对象签出的 URL 完全一致，浏览器/客户端可完美复用缓存。
* 实际剩余有效时间始终落在 `[ttlSec - bucketSec, ttlSec]`（默认 25~30 分钟），兼顾短期失效与缓存体验。

### 3.4 边缘验签规则
1. **格式校验**：`sign` 必须匹配 `/^[0-9a-f]{32}$/i`，`t` 必须匹配 `/^[0-9a-f]+$/i`。
2. **有效期校验**：`issuedSec = parseInt(t, 16)`，要求 `issuedSec - 300 <= nowSec <= issuedSec + ttlSec`（预留 300s 时钟偏移容忍）。
3. **摘要比对**：使用常量时间比较（constant-time equal）校验 `sign` 与 `md5(CDN_SIGN_KEY + pathname + t)`。
4. **回源放行（仅 Worker 源站侧）**：若请求头 `X-Origin-Secret` 与 `ORIGIN_SECRET` 常量时间相等，视为已通过前置 CDN 鉴权的合法回源请求，直接放行。

---

## 4. Self-Hosted 三级渐进降级

通过配置开关自动切换分发策略，业务层与数据库结构保持完全一致：

| 级别 | 适用场景 | 必要配置 | `/api/uploads/:id` 行为 |
| --- | --- | --- | --- |
| **Level 0** | 极简本地 / Self-Hosted | 无（默认本地 `UPLOAD_DIR`） | 鉴权后直接从本地磁盘流式返回（支持 `Range` 206） |
| **Level 1** | Self-Hosted + S3 / MinIO / R2 | `S3_BUCKET` + `S3_ACCESS_KEY_ID` + `S3_SECRET_ACCESS_KEY` | 鉴权后由应用后端从 S3/R2 流式代理（支持 `Range` 206），无需任何 CDN / Worker |
| **Level 2** | 生产级境内外双 CDN 加速 | Level 1 + `S3_PUBLIC_URL` + `S3_CDN_SIGN_KEY` | 鉴权后返回 `302` 跳转到短期签名 CDN URL，后端零大文件流量压力 |

> **关键约束**：只有当 `S3_PUBLIC_URL` 与 `S3_CDN_SIGN_KEY` **同时配置**时才启用 `302` 跳转，防止误配导致未签名链接泄露。

---

## 5. 关键工程细节与避坑指南

1. **`302` 响应不可被中间层缓存**：
   * 后端返回 `302` 时必须设置 `Cache-Control: private, no-store` 和 `Vary: Cookie, Authorization`，保证每次请求 `/api/uploads/:id` 都会实时走权限校验。
2. **缓存键去参（Cache Key Normalization）**：
   * 腾讯云 CDN 必须开启「过滤参数缓存（忽略 `sign`、`t`）」；
   * Cloudflare Worker 使用去掉 query 后的 `${url.origin}${url.pathname}` 作为 `caches.default` 的 cache key，确保不同用户拿到不同签名也能共享边缘缓存。
3. **桌面端 / WebView 跨域 `fetch` 跟随 `302` 的 CORS 要求**：
   * 当客户端通过 `fetch('/api/uploads/:id')` 拉取图片/文件并跟随 `302` 到跨域 CDN 时，目标 CDN 必须返回：
     - `Access-Control-Allow-Origin: *`
     - `Access-Control-Expose-Headers: Content-Range, Content-Length, Accept-Ranges, ETag`
   * Cloudflare Worker 已内置该头；**腾讯云 CDN 控制台需确认透传或手动配置该响应头**。
4. **视频/音频 HTTP `Range` 支持**：
   * Worker 需检测 `Range` 请求头，跳过整文件 Edge Cache 直接向 R2 发起 Range 读取并返回 `206 Partial Content` + `Content-Range`。
5. **双域名 + 双区路径分区与安全**：
   * 同一私有 R2 桶（统一前缀 `S3_PREFIX=bubai`）通过两个子域名隔离鉴权边界（数据库持久化的 `/api/uploads/<objectKey>` 与 S3 Object Key 一一对应）：
     - **`files.marktion.cn`**（强鉴权域，腾讯云标准 CDN 全站开启 Type D 防盗链）：对应 `bubai/organization/`、`bubai/user/`（`SIGNED_PREFIXES`），即 `bubai/organization/{orgId}/uploads/channel/{channelId}/{yyyy}/{mm}/{storedName}`、`bubai/organization/{orgId}/uploads/misc/{yyyy}/{mm}/{storedName}`、`bubai/user/{userId}/uploads/avatar/{storedName}`，方便按 `bubai/organization/{orgId}/` 一键统计容量或清理整租户数据。
     - **`cdn.marktion.cn`**（免鉴权域，腾讯云标准 CDN 不开防盗链）：对应 `bubai/public/`（`PUBLIC_PREFIXES`），用于 Web 静态资源（`bubai/public/web/...`）、公开素材/安装包等，优先透传 R2 对象自身的 `Cache-Control`。
   * 使用同一份 Worker 源码的两套部署：`apps/deploy-cloudflare/bubai-cf-cdn-worker.toml` 部署 `bubai-cf-cdn-worker`，承接 Custom Domain `r2-cdn.microvoid.io` 与路由 `files.marktion.cn/*`；`apps/deploy-cloudflare/bubai-cf-public-worker.toml` 部署 `bubai-cf-public-worker`，承接 `r2-public.microvoid.io/*` 与 `cdn.marktion.cn/*`。
   * 公开 Worker 设置 `PUBLIC_PREFIXES=bubai/public/`、`SIGNED_PREFIXES=""`，不设置 `CDN_SIGN_KEY` 或 `ORIGIN_SECRET`。即使请求携带有效签名或回源密钥，私有路径仍在读取缓存或 R2 前返回 `403`。
   * 腾讯公开 CDN 的源站、回源 HOST 和 SNI 均使用 `r2-public.microvoid.io`，不能与私有 CDN 共用 `r2-cdn.microvoid.io`：否则有效签名可能把附件写入无需验签的公开边缘缓存，后续访问绕过源站鉴权。
   * `r2-cdn.microvoid.io` 当前已绑定私有 Worker Custom Domain，其托管 DNS 和 SaaS Fallback Origin 已在控制台验证有效，保留此配置。公开回源 `r2-public.microvoid.io` 配橙云 `AAAA → 100::` 与对应 Worker Route。Cloudflare for SaaS 使用 `r2-cdn.microvoid.io` 作为 Fallback Origin，由精确的 `files.marktion.cn/*` 与 `cdn.marktion.cn/*` 路由选择不同 Worker。
   * 新建私有回源时，也可选橙云 `AAAA r2-cdn → 100::` 加 `r2-cdn.microvoid.io/*` 路由作为替代方案；不要覆盖当前已生效的 Worker Custom Domain 托管记录。
   * 每套 Worker 都拒绝允许前缀之外及包含 `..` 的路径，即使持有 `ORIGIN_SECRET` 也无法越权读取桶内其他前缀。
6. **对象不可变缓存**：
   * 上传文件名包含随机 UUID，对象内容不可变，CDN 边缘可安全设置 `Cache-Control: public, max-age=31536000, immutable` 和 `X-Content-Type-Options: nosniff`。

---

## 6. 独立抽离蓝图（Standalone Extraction）

后续将该方案独立为跨项目复用的基础设施仓库时，建议拆分为 3 个轻量模块：

```text
signed-r2-cdn/
├── packages/
│   └── signer/               # 零依赖 TypeScript 签名 SDK（signUrl / verifySignature，支持 Node / Edge / Browser）
├── worker/                   # Cloudflare Worker（直接对应当前 apps/cf-cdn-worker）
│   ├── src/worker.js
│   ├── test/worker.test.mjs
│   └── wrangler.toml.example
└── deploy/
    ├── tencent-cdn.md        # 腾讯云 CDN + DNSPod 配置指南（或 Terraform 模板）
    └── cloudflare-saas.md    # Cloudflare for SaaS + Worker Custom Domain 指南
```

抽离时的解耦边界：
* **应用后端**仅依赖 `signer` 包提供的 `signUrl({ baseUrl, objectKey, signKey, ttlSec })`，不感知底层是腾讯云还是 Cloudflare。
* **Cloudflare Worker**的私有附件部署依赖 `R2_BUCKET` 绑定与 5 个环境变量（`CDN_SIGN_KEY`、`ORIGIN_SECRET`、`CDN_SIGN_TTL_SEC`、`PUBLIC_PREFIXES`、`SIGNED_PREFIXES`），零外部 npm 依赖，可一键部署到任意 Cloudflare 账号。公开部署复用源码，只配置 R2 绑定和两个前缀变量，`SIGNED_PREFIXES` 必须显式为空。

---

## 7. 上线验收清单

* [ ] **未签名直访拦截**：`files.marktion.cn/bubai/organization/...` 与 `r2-cdn.microvoid.io/bubai/organization/...` 均返回 `403`。
* [ ] **公开域隔离**：`cdn.marktion.cn` 与 `r2-public.microvoid.io` 对 `/bubai/organization/...`、`/bubai/user/...` 始终返回 `403`，包括带有效签名、带回源密钥及预置缓存的情形。
* [ ] **公开资源直访**：`cdn.marktion.cn/bubai/public/...` 无需签名，存在的对象返回 `200`；仅 `404` 不代表文件内容分发验收通过。
* [ ] **篡改 / 过期拦截**：修改签名任意字符或使用超过 `TTL` 的链接，境内/境外均返回 `403`。
* [ ] **应用鉴权隔离**：未登录或无权用户请求 `/api/uploads/:id` 返回 `401`/`403`，不触发 `302`。
* [ ] **加速与缓存命中**：合法用户请求 `/api/uploads/:id` 返回 `302`（`Cache-Control: private, no-store`），二次请求 CDN 命中边缘缓存（`X-Cache-Lookup: Cache Hit` / `CF-Cache-Status: HIT`）。
* [ ] **大媒体 Range 拖动**：带 `Range: bytes=0-1023` 请求签名 URL 返回 `206 Partial Content`。
* [ ] **全端验证**：Web、桌面端（Tauri/Electron `fetch`）、移动端（`FileSystem.downloadAsync`）及 CLI/Bot 均可正常加载与下载。

---

## 8. 参考实现（本仓库）

* 签名服务：[apps/api/src/storage/cdn-url-signer.service.ts](../apps/api/src/storage/cdn-url-signer.service.ts)
* S3 / R2 存储与签名入口：[apps/api/src/storage/s3-upload.storage.ts](../apps/api/src/storage/s3-upload.storage.ts)
* 鉴权后 `302` 跳转：[apps/api/src/modules/uploads/services/uploads.service.ts](../apps/api/src/modules/uploads/services/uploads.service.ts)
* Cloudflare Worker 边缘网关：[apps/cf-cdn-worker/src/worker.ts](../apps/cf-cdn-worker/src/worker.ts)（构建产物 `dist/worker.js`）
* 私有部署配置：[bubai-cf-cdn-worker.toml](../apps/deploy-cloudflare/bubai-cf-cdn-worker.toml)；公开部署配置：[bubai-cf-public-worker.toml](../apps/deploy-cloudflare/bubai-cf-public-worker.toml)
* 交叉验证测试：[apps/api/src/storage/storage.spec.ts](../apps/api/src/storage/storage.spec.ts)、[apps/cf-cdn-worker/test/worker.test.mjs](../apps/cf-cdn-worker/test/worker.test.mjs)
