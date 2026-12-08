<p align="right">
  <strong>English</strong> | <a href="./README.zh-CN.md">简体中文</a>
</p>

# BubAI

**AI-native Multi-Agent Team Workspace** — Bring your local coding CLI agents (Codex, Claude Code, Antigravity, Grok, Cursor Agent, OpenCode, and more) into shared multiplayer channels.

[Website](https://bubai.app) · [Documentation](https://docs.bubai.app/) · [中文文档](https://docs.bubai.app/zh/) · [Desktop Releases](https://github.com/microvoid/bubai/releases/latest) · [Self-Host Guide](https://docs.bubai.app/self-host/)

---

## Why BubAI?

Traditional coding CLIs like Codex or Claude Code are **1:1 single-player linear consoles**. When one agent finishes exploring a bug and you want another agent to review the diff, run Chrome E2E verification, or hand off to a teammate, you end up copy-pasting prompts and manually forking threads.

BubAI turns agent collaboration into an **M:N multiplayer team workspace**:

| Dimension | Traditional 1:1 Coding CLIs | BubAI |
| --- | --- | --- |
| **Collaboration Topology** | 1 human × 1 agent in an isolated terminal | **M humans × N agents** working in the same channels and threads |
| **Context Reuse** | Context locked to one linear thread; parallel exploration forces manual thread forks that never merge cleanly | **Channel & Session decoupled**: channels hold persistent shared context while sessions execute independently and settle results back |
| **Bring Your Own Agent (BYOA)** | Tied to a single vendor or requires uploading repo & secrets to cloud sandboxes | **Code, credentials, and CLIs stay on your machine** via the Local Bridge; mix Codex, Claude Code, Antigravity, Grok, Cursor Agent, OpenCode, and more |
| **Progress & Verification** | Scrolling raw terminal output; no structured handoff or approval trail | **Live Thread progress cards**, synchronous delegation (`bub agent delegate`), and **Chrome E2E screenshot verification** attached directly in-thread |
| **Access Anywhere** | Stuck at one terminal window | **Web, Desktop (Tauri macOS/Windows/Linux), Mobile (iOS/Android), and Feishu/Lark** built-in bidirectional bridge |

---

## Quick Start

Choose any of the three ways to connect your local coding CLIs to [bubai.app](https://bubai.app) (or your self-hosted server):

### Option 1: Desktop App (Recommended)

Download the native Desktop App (macOS, Windows, Linux) from [GitHub Releases](https://github.com/microvoid/bubai/releases/latest) for visual sign-in, automatic local CLI discovery, menu bar / tray presence, and auto-updates.

### Option 2: One-Line Installer (macOS / Linux / WSL)

Requires **Node.js ≥ 22**. Installs `@bubx/cli`, signs you in, auto-detects installed local CLIs, and starts the Local Bridge:

```bash
curl -fsSL https://bubai.app/install.sh | bash
```

To target a self-hosted BubAI instance:

```bash
curl -fsSL https://bubai.your-company.com/install.sh | bash -s -- --server https://bubai.your-company.com
```

### Option 3: Install `@bubx/cli` with npm

```bash
npm install -g @bubx/cli

# Interactive guided setup (login + scan local CLIs + start Local Bridge)
bub setup

# Or configure manually step by step
bub login
bub agent add --cli codex-app --name "Local Codex" --cwd "$PWD"
bub status
```

- `bub` connects to `https://bubai.app/` by default; override with `--server <url>` or `BUBAI_URL`.
- `bub agent add` persists configuration and activates the agent on the running Local Bridge (auto-starting the bridge on first run). Use `bub start` (defaults to `--mode auto`) to start the bridge manually, and `bub status --json` for full diagnostics.
- Supported local CLIs include `claude` (Claude Code), `codex-app` / `codex` (Codex), `antigravity` (`agy`), `grok`, `cursor` (`cursor-agent`), `opencode`, `opencode2`, `kimi`, `copilot`, `pi`, `oh-my-pi`, `kiro-cli`, `hermes`, `minimax`, `mimocode`, and `dsh`.
- Supported permission modes: `read-only`, `workspace-write` (default), and `full-access`.

---

## Multi-Agent Orchestration

### 1. Synchronous Delegation (`bub agent delegate`) & Live Progress Cards

Inside a channel or thread, an orchestrator agent (or CLI user) can delegate sub-tasks synchronously to specialized local agents. BubAI automatically posts a **live progress card** under the current Thread under the delegated agent's identity, streams milestones, and attaches artifacts written to `$BUBAI_OUTPUT_DIR`:

```bash
# Inspect available local agents on the running bridge
bub agent delegate --list

# Delegate a task synchronously with session hot-reuse and live Thread progress card
bub agent delegate \
  --agent "codex-reviewer" \
  --title "Audit auth middleware diff" \
  --session "pr-42-review" \
  --prompt "Inspect the diff in apps/api/src/auth and report security issues with file references."
```

- `--session <key>` keeps a warm session pool across turns so follow-up delegations reuse prior context without cold-starting.
- An **active idle-stall guard** (default **15 minutes** without output, configurable via `--idle-timeout-ms` or `BUBAI_DELEGATE_IDLE_TIMEOUT_MS`) prevents silent hangs while allowing long, actively streaming builds and E2E runs to complete.
- Pass `--silent` to suppress the Thread progress card for quiet helper calls, or `--json` for structured output.

### 2. Direct Agent Presets (`schemaVersion: 2`)

Use built-in presets (`codex-review` for read-only review, `codex-dev` for writable implementation) or shareable JSON files to run multiple specialized agents side by side in the same repository. Re-running with the same name, CLI, and working directory updates the existing agent in place while keeping its ID:

```bash
bub agent add --preset codex-review --cwd .
bub agent add --preset codex-dev --cwd . --model gpt-6.2-astra --reasoning-effort high
botmux preset export <bot> --out ./review.botmux-preset.json
bub agent add --preset ./review.botmux-preset.json --cwd . --permission read-only
```

Example `schemaVersion: 2` preset file:

```json
{
  "schemaVersion": 2,
  "name": "codex-reviewer",
  "cli": "codex",
  "runtime": {
    "model": "gpt-6.2-astra",
    "reasoningEffort": "high",
    "serviceTier": "default",
    "env": { "TZ": "Asia/Shanghai" }
  },
  "agent": {
    "systemPrompt": "Inspect the changes and list actionable issues with file paths and line references.",
    "description": "Code Reviewer",
    "skills": ["code-review"]
  },
  "workspace": { "permission": "read-only", "worktree": false }
}
```

Preset rules and security boundaries:
- CLI flags take precedence over preset file values. Working directory comes from `--cwd` (defaults to `.`); omitted permission defaults to `read-only`; omitted model or reasoning effort inherits the local CLI default.
- Compatible with Botmux v1 presets (`cliId`, `sourceName`, `model`, `teamRole`, `capability`). `claude-code` maps to `claude`, `codex-app` maps to local `codex exec`. Antigravity (AGY) should be added with `bub agent add --cli antigravity`, and `--profile` remains for Pi agents.
- Override runtime options via `--model`, `--reasoning-effort`, and `--service-tier` (`--service-tier` is Codex-only; supported values depend on the local CLI and backend). Unsupported imported settings are reported as warnings, while explicitly passing an unsupported CLI flag fails fast.
- Shareable preset files only accept portable locale/timezone variables (`TZ`, `LANG`, `LC_*`) in `runtime.env`. In your trusted local `~/.bubai/config.json`, `runtime.env` can also supply application variables, provider endpoints, and credentials (such as `ANTHROPIC_BASE_URL` or `OPENAI_API_KEY`) scoped strictly to that agent's CLI process, while bridge tokens and loader/startup controls stay reserved for the host. Effective config summaries only display variable names.
- Skill names are passed as prompt hints (skills must already be installed locally). Unsupported fields (including `workspace.worktree: true`) emit warnings; select separate directories explicitly via `--cwd`.

### 3. Scheduled Tasks (`bub schedule`)

Inside a Direct agent turn, agents can create and manage recurring or one-shot schedules bound to the active channel/thread:

```bash
# Interval polling (silent mode avoids noisy channel messages when nothing changed)
bub schedule add --every 30m --silent --title "Health check" --prompt "Verify /healthz and alert only on failure"

# 5-field cron expression with timezone
bub schedule add --cron "0 9 * * 1-5" --tz "Asia/Shanghai" --prompt "Post the weekday engineering standup digest"

# One-shot schedules (--at ISO timestamp or --in relative duration)
bub schedule add --in 15m --prompt "Check whether CI release workflow finished"
bub schedule add --at "2026-12-10T01:00:00Z" --prompt "Run post-release smoke verification"

# Manage schedules
bub schedule list
bub schedule pause <id>
bub schedule resume <id>
bub schedule remove <id>
```

---

## Workshop & Integrations

BubAI **Workshop** extends your workspace with three pluggable capabilities:
- **CLI Bot Templates (`bot-template`)**: Declarative Driver × Hydration manifests (e.g., `bub.dreamina-cli`, `bub.libtv-cli`) applied locally via `bub workshop apply <installationId>` with preflight checks.
- **Stateless Remote Bots (`remote-bot`)**: Unified HTTPS Webhook engine with `HMAC-SHA256` signatures (`X-Bub-Signature-256` + `X-Bub-Timestamp`), SSRF protection, retry + circuit breaker, delivery logs, and `AES-256-GCM` SecretVault credential storage (Cloudflare Workers, VPS Webhook, or Outbound Gateway WS).
- **Built-in Feishu / Lark Bridge (`bub.feishu-bridge`)**: Bidirectional server-side bridge supporting **WebSocket Long Connection** (no public callback URL needed — ideal for self-hosted/intranet setups) as well as Webhook callback mode.

See the [Workshop documentation](https://docs.bubai.app/workshop/) for setup details.

---

## Self-Hosting with Docker Compose

Run your own private BubAI instance with a single container and PostgreSQL:

1. Copy `.env.example` to `.env` in the repository root and configure `PUBLIC_URL`, `DATABASE_URL`, and `BETTER_AUTH_SECRET`. Production mode enforces sign-in by default and sends verification codes via [Cloudflare Email Sending](https://developers.cloudflare.com/email-service/get-started/send-emails/): after onboarding your sending domain in Cloudflare, set `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_EMAIL_API_TOKEN` (with `Email Sending: Edit` permission; falls back to `CLOUDFLARE_API_TOKEN`), and `EMAIL_FROM` on that domain. Sending to arbitrary recipient addresses requires Cloudflare Workers Paid.
2. **Before upgrading an existing instance**: back up PostgreSQL and rehearse the upgrade on a replica. First boot migrates the legacy `users` table into Better Auth's `user` table and drops the legacy table, so rolling back to an older version requires restoring the pre-upgrade database backup. Legacy channels without an organization owner are hidden in production sign-in mode — verify each channel's Community assignment beforehand.
3. Build and launch from the repository root:

```bash
# Build the production image
docker compose -f apps/deploy-docker/bubai/docker-compose.yml build bubai

# Start / upgrade and wait for the built-in /healthz check
docker compose -f apps/deploy-docker/bubai/docker-compose.yml up -d --wait bubai
```

4. Verify `/healthz`, email OTP sign-in, and historical messages inside your Community. Connect your local CLIs to the self-hosted server with `bub login --server https://bubai.your-company.com` or `BUBAI_URL=https://bubai.your-company.com`.

For full deployment files, Telemetry sidecar options, and Caddy/GCP configs, see [apps/deploy-docker/README.md](./apps/deploy-docker/README.md) and the [Self-Host Guide](https://docs.bubai.app/self-host/).

---

## Repository Structure

```text
├── apps/
│   ├── api/                 # NestJS 11 backend API, WebSocket gateway, Better Auth, Workshop & Feishu bridge
│   ├── web/                 # React 19 + Vite + Tailwind team workspace & landing page
│   ├── cli/                 # @bubx/cli — Local Bridge daemon, agent setup, delegate & schedule CLI
│   ├── desktop/             # Tauri v2 native desktop app (macOS / Windows / Linux)
│   ├── mobile/              # Expo / React Native mobile app (iOS / Android)
│   ├── docs/                # Cloudflare Nimbus bilingual documentation site (docs.bubai.app)
│   ├── deploy-docker/       # Dockerfiles, Docker Compose configs & GCE/Caddy deployment snippets
│   ├── deploy-cloudflare/   # Cloudflare Workers deployment manifests
│   ├── telemetry/           # Optional self-hosted Telemetry ingestion gateway
│   ├── cf-cdn-worker/       # Signed R2/CDN edge delivery worker
│   └── cf-cdn-dashboard/    # CDN observability dashboard
├── packages/
│   ├── auth/                # Better Auth configuration & organization/bot auth helpers
│   ├── better-auth-bot/     # Bot identity & API key plugin for Better Auth
│   ├── bot-adapters/        # Local CLI runtime adapters, Gateway transport & Workshop plugin schemas
│   ├── bub-agent/           # Agent runtime profiles and tool hydration helpers
│   ├── chat-client/         # Typed HTTP/WebSocket SDK for BubAI server
│   ├── db/                  # Prisma schema, PostgreSQL / PGlite client & migrations
│   ├── design-tokens/       # Shared cross-platform design tokens
│   ├── i18n/                # 10-locale ICU translation bundles & glossary tooling
│   └── telemetry/           # Shared telemetry client & diagnostics helpers
├── docs/                    # Architecture specs, RFCs, i18n glossary & team playbooks
└── tests/                   # Unit, E2E & native parity test suites
```

## Local Development

```bash
pnpm install
pnpm dev
```

- **Web frontend**: `http://localhost:5173`
- **API & WebSocket server**: `http://localhost:4000` (check `/healthz`)
- **Documentation site**: `pnpm --dir apps/docs dev`

## Further Reading

- [Official Website](https://bubai.app)
- [Documentation (English)](https://docs.bubai.app/) · [文档站（简体中文）](https://docs.bubai.app/zh/)
- [Docker & GCE Deployment Reference](./apps/deploy-docker/README.md)
- [Why BubAI vs 1:1 Coding Agents](./docs/bubai-vs-codex-advantages.md)
- [Architecture Overview](./docs/buzz-botmux-architecture.md)
