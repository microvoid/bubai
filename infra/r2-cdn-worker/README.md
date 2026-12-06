# BubAI R2 Signed CDN Worker

Edge gateway for keeping the R2 bucket (`cyber-express`) **100% private** while accelerating both domestic (Tencent Cloud CDN) and overseas (Cloudflare) traffic with short-lived signed URLs.

## Architecture

1. Messages in BubAI **always** store `/api/uploads/<storedName>` (never static public CDN links).
2. `GET /api/uploads/<storedName>` checks workspace/channel permissions first, then returns `302 Found` to:
   ```
   https://cdn.marktion.cn/<objectKey>?sign=<md5>&t=<hexUnixSec>
   ```
   using Tencent Cloud CDN **Type D (hex)** signing: `sign = md5(CDN_SIGN_KEY + pathname + t)`.
3. **Overseas (Cloudflare)**: `cdn.marktion.cn` (via Cloudflare for SaaS) routes to this Worker, which verifies `sign` + `t`, checks Cloudflare Edge Cache by clean path, and reads from the private R2 binding.
4. **Mainland China (Tencent Cloud CDN)**: Tencent CDN verifies Type D `sign` + `t` at the edge, caches by clean path (ignoring `sign`/`t`), and pulls origin from `r2-cdn.microvoid.io` with custom origin header `X-Origin-Secret`.

## Deploy

```bash
cd infra/r2-cdn-worker

# 1. Generate two 32-byte random hex secrets:
#    openssl rand -hex 32   -> CDN_SIGN_KEY
#    openssl rand -hex 32   -> ORIGIN_SECRET

npx wrangler secret put CDN_SIGN_KEY
npx wrangler secret put ORIGIN_SECRET
npx wrangler deploy
```

## Console Configuration

### 1. Cloudflare
- **R2 (`cyber-express`)**: Do **not** connect a public Custom Domain or enable `r2.dev`. Keep the bucket completely private.
- **Worker (`bubai-r2-cdn`)**: Add Custom Domain `r2-cdn.microvoid.io`.
- **Cloudflare for SaaS (`microvoid.io` → SSL/TLS → Custom Hostnames)**:
  - Fallback Origin: `r2-cdn.microvoid.io`
  - Custom Hostname: `cdn.marktion.cn` (TXT validation)

### 2. Tencent Cloud CDN (`cdn.marktion.cn`, Mainland China only)
- **Origin**: HTTPS `r2-cdn.microvoid.io` (Origin Host / SNI: `r2-cdn.microvoid.io`).
- **Origin Pull Custom Header**: `X-Origin-Secret: <ORIGIN_SECRET>`.
- **Timestamp Hotlink Protection (时间戳防盗链)**:
  - Mode: **Type D**
  - Sign parameter: `sign`, Timestamp parameter: `t`
  - Timestamp format: **Hex (十六进制)**
  - Primary key: `<CDN_SIGN_KEY>`
  - Expiration / TTL: `1800` seconds
- **Cache Key**: Ignore query parameters (`sign`, `t`) so edge cache hits per canonical path.

### 3. BubAI `.env`
```env
S3_PUBLIC_URL=https://cdn.marktion.cn
S3_CDN_SIGN_KEY=<CDN_SIGN_KEY>
S3_CDN_SIGN_TTL_SEC=1800
```
