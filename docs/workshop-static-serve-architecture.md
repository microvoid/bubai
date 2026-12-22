# Workshop `bub.static-serve` 静态文件服务与对话流预览规划

> **状态**：架构、Bot 接口协议与 Impeccable 界面规划已落盘（确认界面规划后进入 M1+M2 隔离 worktree 研发）
> **范围**：`apps/api` · `apps/web` · `apps/cli` · `apps/desktop` · `apps/mobile` · `packages/bot-adapters` · `packages/chat-client` · `packages/i18n`

---

## 1. 根因与已拍板决策

- **根因**：① 服务端（`apps/api/src/storage/upload-response-headers.ts`、`apps/cf-cdn-worker/src/worker.ts`）为防 `bubai.app` 同源 XSS，将非图片/音视频/PDF 文件强行 `Content-Disposition: attachment + sandbox CSP`；② 前端（`apps/web/src/features/messages/BuzzMessageRow.tsx`）除媒体与 `.md` 外把所有文件点击绑定为强制下载；③ Bot 无法安全暴露本地工作区或含相对路径资源的多文件静态站点（如 HTML 报告 / `dist/`）。
- **已拍板决策**：
  1. **单子域名先行：`static.bubai.app`** — 所有入口经主站 `/api/static/open/...` 鉴权换短时 Ticket 后 `302` 跳至 `static.bubai.app`；后续升级泛域名 `*.static.bubai.app` 仅改跳转目标，零协议破坏。
  2. **本地默认开放 2 个根目录**：① `/out`（专属隔离目录 `~/.bubai/static/<botExternalId>`，可写）；② `/workspace`（Bot 的 `<agent.workingDir>`，**只读**）。附加不可关闭的系统敏感文件硬黑名单。
  3. **Workshop 新类型 `kind: 'bot-capability'`**：内置 `bub.static-serve`（`supportTier: 'tier1'`），挂载到已有 Bot（`bot-picker`），不创建新 `AgentProfile`，**0 成员配额消耗**。

---

## 2. 域隔离静态网关与安全防线

### 2.1 换票与单子域隔离链路
1. 用户点击对话流文件/链接 → `GET https://bubai.app/api/static/open/:instId/:mount/*path`（或已有上传附件 `/api/static/upload/:storedName`；Desktop/Mobile 加 `?format=json` 换取一次性 URL 绕开 WKWebView Cookie 限制）。
2. 主站校验 Session/Bearer + Workspace/Channel 权限 → 签发 60s 一次性 HMAC Ticket → `302 https://static.bubai.app/s/:instId/:mount/*path?_bt=<ticket>`。
3. 静态网关验签 → 仅种 **Path 作用域 HttpOnly Cookie**（`Path=/s/:instId/; HttpOnly; Secure; SameSite=Lax; Max-Age=3600`）→ `302` 去除 `?_bt`。后续 `./app.js` / `./style.css` / `./img.png` 自动携带该路径 Cookie，零 XSS 触达 `bubai.app`。

### 2.2 纵深安全约束
- **单子域跨安装隔离**：Path-scoped Cookie 阻断 `/s/<instA>/` 携带凭据访问 `/s/<instB>/`；`static.bubai.app` 严禁在 `localStorage` 存凭据；单上传附件预览（`/u/<token>/<name>`）对 HTML/SVG 下发 `CSP: sandbox allow-scripts allow-forms allow-popups` 强制 opaque `null` origin；多文件站点（`/s/:instId/...`）下发 `Referrer-Policy: no-referrer`、`X-Content-Type-Options: nosniff`、`Cross-Origin-Resource-Policy: same-origin`、`frame-ancestors 'self' https://bubai.app`。
- **Self-Host 降级**：优先通过 `BUBAI_STATIC_ORIGIN`（支持同进程监听第二端口如 `http://127.0.0.1:4001`，天然异源）；未配置时 HTML/SVG 仅在站内 `FilePreviewDialog` 中以无 `allow-same-origin` 的 `<iframe sandbox="allow-scripts">` 预览，绝不在主站同源直出。
- **默认开放 `workingDir` 硬黑名单（永久不可关闭）**：强制拦截 `.env` / `.env.*`、`**/.git/**`、`**/.svn/**`、`**/.ssh/**`、`**/.aws/**`、`**/.npmrc`、`**/.pypirc`、`**/.netrc`、`*.pem`、`*.key`、`*.p12`、`*.pfx`、`*.keystore`、`id_rsa*`、`id_ed25519*` 及 `~/.bubai*/config.json`；默认屏蔽 `**/node_modules/**` 与关闭 `directoryListing`；每次读取强制 `realpath` 前缀检查 + `O_NOFOLLOW` 防 symlink 逃逸。

---

## 3. Bot 配置与运行接口协议（4 个接口面）

### 3.1 接口面 1：Workshop Manifest & REST（控制面）
- Manifest：`id: 'bub.static-serve'`、`kind: 'bot-capability'`、`category: 'tools'`、`permissions: ['static:serve', 'channel:read']`、`secretFields: ['upstreamToken', 'upstreamSigningSecret']`（进 AES-256-GCM `WorkshopSecret`）。
- `WorkshopInstallation.configJson` 结构：
```json
{
  "botId": "direct-antigravity-...",
  "mode": "gateway_tunnel | upstream_http | hosted_snapshot",
  "mounts": [
    { "prefix": "out", "rootId": "bot_static_dir", "subpath": "", "readOnly": false, "index": "index.html", "spaFallback": false, "enabled": true },
    { "prefix": "workspace", "rootId": "workspace", "subpath": "", "readOnly": true, "index": "index.html", "spaFallback": false, "enabled": true }
  ],
  "accessPolicy": { "scope": "workspace | channel | signed_link", "signedLinkMaxTtlSec": 86400 },
  "limits": { "maxFileSizeBytes": 52428800, "maxConcurrentStreams": 8 },
  "security": { "directoryListing": false, "denyGlobs": ["**/node_modules/**"] },
  "upstream": { "baseUrl": "https://static.example.com/files", "authType": "none | bearer | hmac" },
  "autoPreviewAttachments": true
}
```
- REST 端点：复用 `POST/PATCH/DELETE /api/workshop/installations*` 与 `POST .../test`；新增 `GET /api/agents/:agentId/capabilities`、`GET /api/static/open/:instId/:mount/*path`、`GET /api/static/upload/:storedName` 及 M3 `POST /api/workshop/static/:instId/bundles`（入 `WorkspaceQuotaService` 存储配额）。

### 3.2 接口面 2：`/ws/bot` 双向配置同步 + 本地主权锁
- **本地主权白名单**（`~/.bubai/config.json` → `localAgents[].staticServe`）：默认自动生成 `allowedRoots: [{ id: 'bot_static_dir', dir: '~/.bubai/static/<extId>', writable: true }, { id: 'workspace', dir: '<workingDir>', writable: false }]`；服务端不可强推白名单外路径，额外目录由机主运行 `bub static mount add` 授权。
- **握手与热同步帧**：
  - Bot → Server（`bot.hello`）：`capabilities` 新增 `'static_serve'`，附 `staticServe: { protocolVersion: 1, supportedModes, allowedRoots: [{ id, writable, exists }] }`；
  - Server → Bot（`bot.welcome` 附带 / 热更新 `bot.static.config.sync`）：`{ requestId, agentId, installationId, revision, enabled, config }`；
  - Bot → Server（`bot.static.config.ack`）：`{ requestId, agentId, installationId, ok, appliedMounts, rejectedMounts?: [{ prefix, code: 'MOUNT_OUTSIDE_ALLOWED_ROOTS', error }] }`。

### 3.3 接口面 3：数据面回源协议（真流式，零整文件缓冲）
- **`gateway_tunnel`（`/ws/bot`）**：
  - Server → Bot `bot.static.request`：`{ requestId, installationId, agentId, method: 'GET'|'HEAD', mount, path, range?, ifNoneMatch? }`
  - Bot → Server `bot.static.head`：`{ requestId, agentId, status: 200|206|304|403|404|413|416, contentType?, contentLength?, etag?, lastModified?, acceptRanges?, contentRange?, code?, error? }`
  - Bot → Server `bot.static.chunk`：`{ requestId, agentId, seq, data: '<base64 <=256KB>' }`（逐块直写 Express `res`）
  - Bot → Server `bot.static.end`：`{ requestId, agentId, ok, totalBytes, code?, error? }`
  - Server → Bot `bot.static.abort`：`{ requestId, agentId, reason: 'client_closed'|'timeout'|'limit_exceeded' }`（客户端断连即释 FD；并发默认 ≤ 8、单文件 ≤ 50 MiB、首包 10s / 空闲 30s 超时）
- **`upstream_http`**：经 `SafeOutboundHttpService` 校验防 SSRF（禁盲跟 3xx），透传 `Range`/`If-None-Match`，按配置注入 `Bearer` 或 `X-Bub-Timestamp` + `X-Bub-Signature-256`。
- **`hosted_snapshot` (M3)**：快照写现有 `UploadStorage`（`static/<orgId>/<instId>/<bundleId>/<relPath>`），Bot 关机后仍永久可开。

### 3.4 接口面 4：Turn 上下文、Bot CLI 与 `MessageAttachment`
- `StandardTurnEvent` 可选字段：`staticServe?: { enabled, installationId, mode, openBaseUrl, mounts: [{ prefix, writable }] }`。
- Turn 内 CLI（仅启用时注入 1 行说明）：`bub static expose <file-or-dir> [--mount out|workspace] [--entry index.html] [--json]`；开启 `autoPreviewAttachments` 时输出附件自动补 `previewUrl`。
- `MessageAttachment` 向后兼容扩展：`previewUrl?: string`、`previewKind?: 'static-file' | 'static-site' | 'inline-doc'`、`staticMeta?: { installationId, botId, mount, relPath, entryFile?, mode, expiresAt? }`。

---

## 4. Impeccable 界面规划（Shape / Operate / Read / Distill）

> 遵循 `.impeccable.md`（Crafted Studio Precision）：**克制、低噪、零盒中盒、零装饰徽章堆砌、内容与交付物领先**；全部使用语义 Token（Light/Dark 完整对齐）。

### 4.1 表面模式与 Anti-Goals（Distill 删繁）
- **Mode**：对话流附件卡 / Workshop 抽屉 / Bot 详情入口 = **Operate**；统一预览弹窗 = **Read**。
- **Anti-Goals**：不新增侧边栏一级页面；不在文件卡片上堆砌 `HTML`/`Tunnel`/`Online`/`Static` 彩色胶囊；本地在线 Bot 安装不设无意义 Step 2 空壳向导（1 步保存即同步生效）；不重复表单标题与冗长副文案。

### 4.2 四大 UI 触点规格
1. **触点 A · 对话流附件卡片（`BuzzMessageRow.tsx`）**
   - 直接复用现有 `.filePreviewAttachment` 拆分行（`width: 21rem`、`--surface-inset`、`1px solid var(--border-standard)`、右侧 `36px` 细线操作槽）：
     - **左侧主区**：图标（`FileTypeIcon` 补充 `web` 单色语义）+ 2 行文字（文件名 + `tabular-nums` 元信息 `18.4 KB · Click to preview` 或 `Static site · Open preview`）；点击打开 `FilePreviewDialog`，`Cmd/Ctrl+Click` 新标签直开隔离静态链接；
     - **右侧槽位**：常显（非 hover-only，兼顾触屏/键盘），单文件为 `DownloadIcon` 直接下载，静态目录为 `ArrowUpRightIcon` 新标签打开；
     - **降级态**：不可预览二进制（`.zip`/`.dmg`）整卡直接下载；纯隧道文件在 Bot 离线时副行温和提示 `18.4 KB · Bot offline`（无刺眼红底横幅）。
2. **触点 B · 统一文件预览弹窗（`FilePreviewDialog`，泛化 `MarkdownAttachmentDialog.tsx`）**
   - 复用 `Dialog`（文本/MD/JSON/CSV/代码用 `size="wide"`，HTML/静态站点/SVG/PDF 用 `size="expanded"`，`height="stable-tall"`、`footerGap="none"`）。
   - **单行顶栏（≤ 4 动作）**：文件名 + 单行元信息（如 `18.4 KB · text/html · static.bubai.app`）；文本类提供 `Rendered/Raw` · `Copy` · `Open in new tab ↗` · `Download`；HTML/站点/PDF 提供 `Reload`（live tunnel 刷新） · `Open in new tab ↗` · `Download`。
   - **渲染器与全状态**：HTML/站点/SVG/PDF 全出血无双边框 `<iframe>`；MD 用 `BuzzMessageMarkdown`；CSV 用 `observeTableOverflow` 表格；JSON/代码用 `CodeFence`。Loading 用极细骨架占位；Bot 离线（`503`）/ 越权（`403`）/ 超限（`413`）均显示清晰人话空态 + 唯一主操作（`Retry` 或 `Download`），零原始 JSON 报错。
3. **触点 C · Workshop `bot-capability` 目录与 `bub.static-serve` 抽屉（`bot-capability.adapter.tsx`）**
   - Discover 顶部筛选自动增 `Bot Capabilities` 分组；安装表单 **1 步直达、默认仅露 3 项**：① `Target Bot`（带在线状态点）；② `Serving Mode`（默认 `Gateway Tunnel`，选 `Upstream HTTP` 才渐进展开 URL/Secret）；③ `Exposed Roots`（发丝线列表默认双勾选：`/out` 可写 + `/workspace` 只读并注明自动拦截密钥，底部 1 行 `bub static mount add` 提示）。
   - 高级项（`Access Scope`、`Auto-preview`、`Max file size`、`Directory listing`、`denyGlobs` + 不可关闭硬黑名单锁提示）默认 `<details>` 折叠；唯一主按钮 `Enable on Bot`。
   - 已安装复用 3 Tab（`Overview` | `Config` | `Diagnostics`）：Overview 展示状态点、单子域基准路径、各挂载实时回执（`Synced` / `Rejected` 及原因）与主按钮 `Test connection`；Diagnostics 复用 `WorkshopTestChecksList`（5 项体检 + 最近 20 条访问/拦截日志）。
4. **触点 D · Bot 详情入口（`AgentProfilePanel.tsx`）**
   - 不新增第 5 个 Tab；在 `Overview` → `Runtime` `SettingsGroup` 的 `Working directory` 下方加 **1 行 `PreferenceRow`**（标题 `Static File Server`、副标题 `Active · /out, /workspace` 或 `Not enabled`、右侧静默按钮 `Configure` / `Enable` 直跳 Workshop 对应抽屉）。
- **跨端 / A11y / i18n**：拆分卡片双热区独立 `aria-label` 与 `:focus-visible`；`Dialog` 托管焦点陷阱与 `Escape`；Tier-1 `en` + `zh-CN` 同步（`chat:filePreview.*`、`agents:workshop.staticServe.*`）；Mobile 点击换票拉起系统/内嵌浏览器，保留下载分享。

---

## 5. 边界清单、分期排期与对抗性反例

- **不动区**：Better Auth 11 张表、`/api/uploads/*` 原防 XSS 策略、`WorkspaceQuotaService` 成员席位规则（`bot-capability` 0 席位）。
- **门禁**：API 单文件 ≤ 400 非空行 + `depcruise` 零循环；零钥匙串访问；Web UI 合入前必过 `impeccable` 真实视口截图审视 + `pnpm check:ship`。
- **分期**：**M1**（`static.bubai.app` / `BUBAI_STATIC_ORIGIN` 网关 + 附件卡片升级 + `FilePreviewDialog`，现有附件立即可点开）→ **M2**（Workshop `bot-capability` + `bub.static-serve` + 4 面 `/ws/bot` 协议 + 默认 `out` & 只读 `workspace` + `bub static` CLI + Bot 详情入口）→ **M3**（`upstream_http` 反代 + `hosted_snapshot` 离线持久化 + `signed_link` 外链）。
- **对抗性反例（真 PGlite + 真 Chrome + 真 CLI）**：① 恶意 HTML/SVG 尝试读 `document.cookie` / 调 `bubai.app/api/me` 被隔离阻断；② 安装 A 脚本访问 `/s/<instB>/...` 因 Path Cookie 隔离返 `401/403`；③ `../.ssh/id_rsa`、symlink 逃逸、`/workspace/.env`、`.git/config`、`config.json` 全返 `403/404`，越界远程下发被 `MOUNT_OUTSIDE_ALLOWED_ROOTS` 拒；④ 跨租户/私密频道无权换票与过期 Ticket 返 `403`；⑤ Bot 离线返友好 `503`、>50 MiB 返 `413`、断连触发 `bot.static.abort`、装插件不占 Free 3 成员席位。
