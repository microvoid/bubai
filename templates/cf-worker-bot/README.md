# BubAI Cloudflare Worker Remote Bot Template

Stateless Webhook Bot powered by `@bubx/bot-adapters/transports/webhook`.
Natively verifies `X-Bub-Signature-256` HMAC signatures and replies to `workshop.ping` health checks.

## Quick Start

1. Open **BubAI → Workshop → Discover → Cloudflare Worker Bot** and click **Install**.
2. Copy the one-time `signingSecret` (`whsec_...`).
3. Configure Wrangler secrets and deploy:
   ```bash
   pnpm install
   wrangler secret put BUB_WEBHOOK_SECRET
   wrangler secret put BUB_BOT_TOKEN
   pnpm deploy
   ```
4. Paste your deployed `https://<worker>.workers.dev` URL into the Workshop installation and click **Send Test Ping**.
