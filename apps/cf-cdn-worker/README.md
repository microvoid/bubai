# `@bubai/cf-cdn-worker` (Optional R2 Signed CDN Origin Gateway)

Edge Worker for keeping a Cloudflare R2 bucket **100% private** while accelerating both domestic (Tencent Cloud CDN) and overseas (Cloudflare) traffic with short-lived signed URLs.

## Self-Hosted Compatibility (Completely Optional)

This Worker is **optional** and **not required** for self-hosted BubAI deployments:

| Deployment Mode | Required Env Vars | How `/api/uploads/:name` Works |
| --- | --- | --- |
| **1. Minimal self-hosted (local disk)** | *(none)* | Authenticated streaming directly from local `UPLOAD_DIR`. |
| **2. Self-hosted + S3 / MinIO / R2 (no CDN)** | `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | Authenticated streaming directly from S3/R2 (supports HTTP `Range` 206). |
| **3. Production + Signed CDN (this Worker)** | Above + `S3_PUBLIC_URL` + `S3_CDN_SIGN_KEY` | Authenticated `302` redirect to a short-lived Type D signed CDN URL. |

Because BubAI always persists `/api/uploads/<objectKey>` in messages (never static public CDN links), you can enable, switch, or disable CDN at any time without migrating historical messages.

---

## Bucket & CDN Path Zones

The same private R2 bucket and CDN domain (`cdn.marktion.cn`) serve two top-level zones:

| Zone Prefix | Auth Mode | Examples |
| --- | --- | --- |
| `public/` (`PUBLIC_PREFIXES`) | **Unsigned (public static assets)** | `public/web/...`, `public/releases/...`, `public/assets/...` |
| `organization/`, `user/` (`SIGNED_PREFIXES`) | **Signed (Type D hex or `X-Origin-Secret`)** | `organization/{orgId}/uploads/channel/{channelId}/{yyyy}/{mm}/{storedName}`<br>`organization/{orgId}/uploads/misc/{yyyy}/{mm}/{storedName}`<br>`user/{userId}/uploads/avatar/{storedName}` |

Any path outside `PUBLIC_PREFIXES` and `SIGNED_PREFIXES` (or containing `..`) is rejected with `403`. Grouping org uploads under `organization/{orgId}/` makes per-org storage accounting and deletion a single prefix operation.

## Architecture

1. **Authenticated uploads (`organization/*`, `user/*`)**: BubAI persists `/api/uploads/<objectKey>` (mirroring the R2 key 1:1). `GET /api/uploads/<objectKey>` verifies workspace/channel permissions, then returns `302 Found` to:
   ```
   https://cdn.marktion.cn/organization/<orgId>/uploads/channel/<channelId>/<yyyy>/<mm>/<storedName>?sign=<md5>&t=<hexUnixSec>
   ```
   using Tencent Cloud CDN **Type D (hex)** signing: `sign = md5(CDN_SIGN_KEY + pathname + t)`.
2. **Public static assets (`public/*`)**: Requested directly from `https://cdn.marktion.cn/public/...` without signature (e.g. Web build assets).
3. **Overseas (Cloudflare)**: `cdn.marktion.cn` (via Cloudflare for SaaS) routes to this Worker, which serves `public/*` directly and verifies `sign` + `t` for `organization/*` and `user/*`, then reads from Edge Cache / private `R2_BUCKET` binding.
4. **Mainland China (Tencent Cloud CDN)**: Tencent CDN enforces Type D `sign` + `t` on `/organization/` and `/user/` (or excludes `/public/`), caches by clean path (ignoring `sign`/`t`), and pulls origin from `r2-cdn.microvoid.io` with custom origin header `X-Origin-Secret`.

---

## Deploy

```bash
cd apps/cf-cdn-worker

# Run local unit tests (zero dependencies, Node >= 22)
pnpm test

# Generate two random hex secrets:
#   openssl rand -hex 16   -> CDN_SIGN_KEY   (32 chars — Tencent Cloud CDN Type D max length is 32)
#   openssl rand -hex 32   -> ORIGIN_SECRET  (64 chars — custom origin pull header)

npx wrangler secret put CDN_SIGN_KEY
npx wrangler secret put ORIGIN_SECRET
pnpm deploy
```

### CI / Tag Deployment (GitHub Actions)

Workflow: [`.github/workflows/deploy-cf-cdn-worker.yml`](../../.github/workflows/deploy-cf-cdn-worker.yml)

1. Configure GitHub Repository Secrets:
   - `CLOUDFLARE_API_TOKEN` (Workers Scripts: Edit)
   - `CLOUDFLARE_ACCOUNT_ID`
   - Optional (only needed when running `workflow_dispatch` with `sync_secrets=true`): `CF_CDN_SIGN_KEY`, `CF_CDN_ORIGIN_SECRET`
2. Push a tag on `main` matching `cf-cdn-worker-v*`:
   ```bash
   git tag cf-cdn-worker-v0.1.0
   git push origin cf-cdn-worker-v0.1.0
   ```
   Or trigger manually via **Actions → Deploy Cloudflare CDN Worker → Run workflow**.

---

## Console Configuration

### 1. Cloudflare
- **R2 (`cyber-express`)**: Do **not** connect a public Custom Domain or enable `r2.dev`. Keep the bucket completely private.
- **Worker (`bubai-cf-cdn-worker`)**: Add Custom Domain `r2-cdn.microvoid.io`.
- **Workers Routes (`microvoid.io` → Workers Routes)**: Add route `cdn.marktion.cn/*` → `bubai-cf-cdn-worker` (required for Cloudflare for SaaS Worker-as-origin routing).
- **Cloudflare for SaaS (`microvoid.io` → SSL/TLS → Custom Hostnames)**:
  - Fallback Origin: `r2-cdn.microvoid.io`
  - Custom Hostname: `cdn.marktion.cn` (TXT validation)

### 2. Tencent Cloud CDN (`cdn.marktion.cn`, Mainland China only)
- **Origin**: HTTPS `r2-cdn.microvoid.io` (Origin Host / SNI: `r2-cdn.microvoid.io`).
- **Origin Pull Custom Header**: `X-Origin-Secret: <ORIGIN_SECRET>`.
- **Timestamp Hotlink Protection (时间戳防盗链)**:
  - Scope: **Directories `/organization/` and `/user/`** (or **Exclude `/public/`** so Web static assets remain unsigned)
  - Mode: **Type D**
  - Sign parameter: `sign`, Timestamp parameter: `t`
  - Timestamp format: **Hex (十六进制)**, issued-time mode
  - Primary key: `<CDN_SIGN_KEY>`
  - Expiration / TTL: `1800` seconds
- **Cache Key**: Ignore query parameters (`sign`, `t`) so edge cache hits per canonical path.
- **CORS Response Header**: Ensure `Access-Control-Allow-Origin: *` (and `Access-Control-Expose-Headers: Content-Range, Content-Length, Accept-Ranges, ETag`) is passed through or configured on Tencent CDN so Tauri desktop `fetch` requests following the `302` redirect succeed.

### 3. BubAI `.env`
```env
S3_PUBLIC_URL=https://cdn.marktion.cn
S3_CDN_SIGN_KEY=<CDN_SIGN_KEY>
S3_CDN_SIGN_TTL_SEC=1800
```
