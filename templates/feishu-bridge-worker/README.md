# BubAI Feishu Direct Bridge Worker (Stateless)

Bridges Feishu (Lark) group/DM events into BubAI channels via `POST /api/workshop/bridge/messages`, and forwards BubAI outbound webhook turns back to Feishu Open API — with zero stateful processes inside `apps/api`.

## Endpoints

- `POST /feishu/events` — Configure as your Feishu App Event Subscription Request URL (handles `url_verification` challenge automatically).
- `POST /` — Configure as your BubAI Workshop Remote Bot `endpointUrl` (verifies `X-Bub-Signature-256` and responds to `workshop.ping`).
