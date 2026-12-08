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

## Bucket & CDN Domain / Path Zones

The same private R2 bucket (`cyber-express`) is served via **two subdomains and two Worker deployments**. Tencent Cloud standard CDN enforces Type D signing on the entire authenticated domain; the public Worker only recognizes public object paths:

| Subdomain | Tencent CDN Auth | R2 Prefix (`S3_PREFIX=bubai`) | Examples |
| --- | --- | --- | --- |
| **`files.marktion.cn`** | **Type D (all files)** | `bubai/organization/`, `bubai/user/` (`SIGNED_PREFIXES`) | `bubai/organization/{orgId}/uploads/channel/{channelId}/{yyyy}/{mm}/{storedName}`<br>`bubai/organization/{orgId}/uploads/misc/{yyyy}/{mm}/{storedName}`<br>`bubai/user/{userId}/uploads/avatar/{storedName}` |
| **`cdn.marktion.cn`** | **None (public)** | `bubai/public/` (`PUBLIC_PREFIXES`) | `bubai/public/web/...`, `bubai/public/releases/...`, `bubai/public/assets/...` |

| Deployment | Config | Origin hostname | Allowed paths |
| --- | --- | --- | --- |
| `bubai-cf-cdn-worker` | `apps/deploy-cloudflare/bubai-cf-cdn-worker.toml` | `r2-cdn.microvoid.io` | Public prefixes, or signed prefixes after authentication |
| `bubai-cf-public-worker` | `apps/deploy-cloudflare/bubai-cf-public-worker.toml` | `r2-public.microvoid.io` | **Only `bubai/public/`** (`SIGNED_PREFIXES=""`) |

Any path outside a deployment's allowed prefixes (or containing `..`) is rejected with `403` before accessing cache or R2. The public deployment has **no signing or origin secrets** and rejects private paths even if a valid signed URL is copied to the public hostname. Never point the unsigned Tencent CDN at the authenticated origin: a valid signature could otherwise populate its public cache with a private attachment.

Grouping org uploads under `bubai/organization/{orgId}/` makes per-org storage accounting and deletion a single prefix operation.

## Architecture

1. **Authenticated uploads (`files.marktion.cn`)**: BubAI persists `/api/uploads/<objectKey>` (mirroring the R2 key 1:1). `GET /api/uploads/<objectKey>` verifies workspace/channel permissions, then returns `302 Found` to:
   ```
   https://files.marktion.cn/bubai/organization/<orgId>/uploads/channel/<channelId>/<yyyy>/<mm>/<storedName>?sign=<md5>&t=<hexUnixSec>
   ```
   using Tencent Cloud CDN **Type D (hex)** signing: `sign = md5(CDN_SIGN_KEY + pathname + t)`.
2. **Public static assets (`cdn.marktion.cn`)**: Requested directly from `https://cdn.marktion.cn/bubai/public/...` without signature (e.g. Web build assets).
3. **Overseas (Cloudflare)**: `files.marktion.cn` routes to `bubai-cf-cdn-worker` and verifies `sign` + `t` for private uploads. `cdn.marktion.cn` routes to `bubai-cf-public-worker`, which only serves `bubai/public/*`. Both use Edge Cache / a private `R2_BUCKET` binding.
4. **Mainland China (Tencent Cloud CDN)**:
   - `files.marktion.cn`: enforces Type D `sign` + `t` on **all files**, caches by clean path (Type D automatically strips `sign`/`t`), and pulls origin from `r2-cdn.microvoid.io` with custom origin header `X-Origin-Secret`.
   - `cdn.marktion.cn`: no hotlink protection, pulls origin from **`r2-public.microvoid.io`**, whose public Worker rejects every path outside `bubai/public/*`.

---

## Deploy

```bash
cd apps/cf-cdn-worker

# Run local unit tests (zero dependencies, Node >= 22)
pnpm test

# Generate two random hex secrets:
#   openssl rand -hex 16   -> CDN_SIGN_KEY   (32 chars — Tencent Cloud CDN Type D max length is 32)
#   openssl rand -hex 32   -> ORIGIN_SECRET  (64 chars — custom origin pull header)

npx wrangler secret put CDN_SIGN_KEY --config ../deploy-cloudflare/bubai-cf-cdn-worker.toml
npx wrangler secret put ORIGIN_SECRET --config ../deploy-cloudflare/bubai-cf-cdn-worker.toml
pnpm run deploy

# Separate public-only deployment; do not copy secrets to this Worker.
pnpm run deploy:public
```

### CI / Tag Deployment (GitHub Actions)

Workflow: [`.github/workflows/deploy-cf-cdn-worker.yml`](../../.github/workflows/deploy-cf-cdn-worker.yml)

The workflow deploys both configurations. Optional secret synchronization targets only the authenticated Worker.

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
- **Authenticated origin**: `r2-cdn.microvoid.io` is already a Worker Custom Domain on `bubai-cf-cdn-worker`; its managed DNS and SaaS Fallback Origin have been verified active. Keep this binding.
- **Public origin DNS (`microvoid.io`)**: Proxied `AAAA` record `r2-public` → `100::` (originless placeholder for Worker-as-origin).
- **Workers Routes (`microvoid.io` → Workers Routes)**:
  - `files.marktion.cn/*` → `bubai-cf-cdn-worker`
  - `r2-public.microvoid.io/*` → `bubai-cf-public-worker`
  - `cdn.marktion.cn/*` → `bubai-cf-public-worker`
- **Alternative for a new authenticated origin**: A proxied `AAAA r2-cdn → 100::` plus route `r2-cdn.microvoid.io/*` → `bubai-cf-cdn-worker` can replace a Custom Domain. Do not add or replace this over the existing managed binding.
- **Cloudflare for SaaS (`microvoid.io` → SSL/TLS → Custom Hostnames)**:
  - Fallback Origin: `r2-cdn.microvoid.io`
  - Custom Hostnames: `files.marktion.cn` and `cdn.marktion.cn` (TXT validation); the explicit hostname routes above select the correct Worker.

### 2. Tencent Cloud CDN (Mainland China only)
- **`files.marktion.cn`** (authenticated uploads):
  - **Origin**: HTTPS `r2-cdn.microvoid.io` (Origin Host / SNI: `r2-cdn.microvoid.io`).
  - **Origin Pull Custom Header**: `X-Origin-Secret: <ORIGIN_SECRET>`.
  - **Timestamp Hotlink Protection (时间戳防盗链)**:
    - Scope: **All files (所有文件)**
    - Mode: **Type D**
    - Sign parameter: `sign`, Timestamp parameter: `t`
    - Timestamp format: **Hex (十六进制)**, issued-time mode
    - Primary key: `<CDN_SIGN_KEY>` (max 32 chars)
    - Expiration / TTL: `1800` seconds
  - **Cache Key**: Ignore query parameters (`sign`, `t`) so edge cache hits per canonical path.
  - **CORS Response Header**: Ensure `Access-Control-Allow-Origin: *` and `Access-Control-Expose-Headers: Content-Range, Content-Length, Accept-Ranges, ETag`.
- **`cdn.marktion.cn`** (public static assets, e.g. Web build under `bubai/public/`):
  - **Origin**: HTTPS **`r2-public.microvoid.io`** (Origin Host / SNI: `r2-public.microvoid.io`).
  - **Origin Pull Secret**: None. Do not set `X-Origin-Secret`.
  - **Timestamp Hotlink Protection**: **Off** (unsigned public access).
  - **CORS Response Header**: Same as the authenticated domain.
  - **Acceptance**: Private paths must return `403` even with valid `sign`/`t` or `X-Origin-Secret`, before and after a cache hit. Public paths remain unsigned.

### 3. BubAI `.env`
```env
S3_PREFIX=bubai
S3_PUBLIC_URL=https://files.marktion.cn
S3_CDN_SIGN_KEY=<CDN_SIGN_KEY>
S3_CDN_SIGN_TTL_SEC=1800
```
