# syntax=docker/dockerfile:1.7

FROM node:22-bookworm-slim AS builder
WORKDIR /app

RUN npm install --global pnpm@11.13.0

# Copy workspace manifests first for layer caching
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.json turbo.json ./
COPY patches ./patches
COPY packages/auth/package.json ./packages/auth/
COPY packages/better-auth-bot/package.json ./packages/better-auth-bot/
COPY packages/better-auth-llm-gateway/package.json ./packages/better-auth-llm-gateway/
COPY packages/db/package.json ./packages/db/
COPY packages/bub-agent/package.json ./packages/bub-agent/
COPY packages/bot-adapters/package.json ./packages/bot-adapters/
COPY packages/chat-client/package.json ./packages/chat-client/
COPY packages/design-tokens/package.json ./packages/design-tokens/
COPY packages/i18n/package.json ./packages/i18n/
COPY packages/telemetry/package.json ./packages/telemetry/
COPY apps/api/package.json ./apps/api/
COPY apps/web/package.json ./apps/web/

RUN pnpm install --filter @bubai/api... --filter @bubai/web... --frozen-lockfile

# Copy source code
COPY packages ./packages
COPY apps/api ./apps/api
COPY apps/web ./apps/web
COPY scripts ./scripts

RUN pnpm --filter @bubai/api... run build

# Build web frontend (defaults to window.location.origin and local '/' assets)
ARG VITE_SERVER_URL=""
ARG VITE_CDN_BASE=""
ARG VITE_TELEMETRY_ENDPOINT=""
ARG VITE_TELEMETRY_RELEASE=""
ARG VITE_TELEMETRY_ENV=""
ARG VITE_TELEMETRY_PERF_SAMPLE_RATE="1"
ENV VITE_SERVER_URL=${VITE_SERVER_URL}
ENV VITE_CDN_BASE=${VITE_CDN_BASE}
ENV VITE_TELEMETRY_ENDPOINT=${VITE_TELEMETRY_ENDPOINT}
ENV VITE_TELEMETRY_RELEASE=${VITE_TELEMETRY_RELEASE}
ENV VITE_TELEMETRY_ENV=${VITE_TELEMETRY_ENV}
ENV VITE_TELEMETRY_PERF_SAMPLE_RATE=${VITE_TELEMETRY_PERF_SAMPLE_RATE}
# Keep browser key inputs out of CI logs, build args and image provenance.
RUN --mount=type=secret,id=telemetry-sentry-web \
    --mount=type=secret,id=telemetry-posthog-keys <<'BUILD_WEB'
set -eu
node --input-type=module <<'NODE'
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

function readSecret(id) {
  return readFileSync(`/run/secrets/${id}`, "utf8").trim();
}

const optionalSecret = (id) => {
  try {
    return readSecret(id);
  } catch (error) {
    if (error.code === "ENOENT") return "";
    throw error;
  }
};
const sentryKey = optionalSecret("telemetry-sentry-web");
const posthogKeys = optionalSecret("telemetry-posthog-keys");
const posthogKey = posthogKeys.split(",", 1)[0].trim();
if (process.env.VITE_TELEMETRY_ENDPOINT && (!sentryKey || !posthogKey)) {
  process.stderr.write("Missing protected Web telemetry build inputs.\n");
  process.exit(1);
}
const result = spawnSync("./node_modules/.bin/vite", ["build"], {
  cwd: "apps/web",
  env: { ...process.env, VITE_TELEMETRY_SENTRY_KEY: sentryKey, VITE_TELEMETRY_POSTHOG_KEY: posthogKey },
  encoding: "utf8",
  maxBuffer: 32 * 1024 * 1024,
});
const redact = (output = "") => [sentryKey, posthogKeys, posthogKey]
  .filter(Boolean)
  .sort((a, b) => b.length - a.length)
  .reduce((text, key) => text.split(key).join("[REDACTED]"), output);
process.stdout.write(redact(result.stdout));
process.stderr.write(redact(result.stderr));
if (result.error) process.stderr.write("Could not run Vite build.\n");
process.exitCode = result.status ?? 1;
NODE
BUILD_WEB

# Export stage for CI so the exact dist/ baked into the image is uploaded to R2 CDN
FROM scratch AS web-dist
COPY --from=builder /app/apps/web/dist /

# Dedicated production-only API dependency stage:
# - Excludes @bubai/web and all devDependencies, then prunes unreachable non-server
#   optional peer trees (React Native, Expo, Prisma CLI/Studio, Drizzle, Vite/Vitest).
# - Copies only lockfile + API workspace manifests so code-only deploys hit 100%
#   Docker layer cache on GHCR and GCE (`Already exists`, 0s unpack).
FROM node:22-bookworm-slim AS prod-deps
WORKDIR /app

RUN npm install --global pnpm@11.13.0

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY patches ./patches
COPY scripts/prune-api-prod-node-modules.mjs ./scripts/prune-api-prod-node-modules.mjs
COPY packages/auth/package.json ./packages/auth/
COPY packages/better-auth-bot/package.json ./packages/better-auth-bot/
COPY packages/better-auth-llm-gateway/package.json ./packages/better-auth-llm-gateway/
COPY packages/db/package.json ./packages/db/
COPY packages/bot-adapters/package.json ./packages/bot-adapters/
COPY packages/chat-client/package.json ./packages/chat-client/
COPY packages/i18n/package.json ./packages/i18n/
COPY packages/telemetry/package.json ./packages/telemetry/
COPY apps/api/package.json ./apps/api/

RUN pnpm install --filter @bubai/api... --prod --frozen-lockfile --ignore-scripts \
  && node scripts/prune-api-prod-node-modules.mjs

# Runtime image (pure Node.js 22 LTS)
FROM node:22-bookworm-slim AS runner
WORKDIR /app

ENV NODE_ENV=production
ENV PORT=4000
ENV STATIC_DIR=/app/apps/web/dist

# Copy immutable prod dependency layers first so code-only deploys keep them cached on GCE
COPY --from=prod-deps --chown=node:node /app/package.json /app/pnpm-workspace.yaml ./
COPY --from=prod-deps --chown=node:node /app/node_modules ./node_modules
COPY --from=prod-deps --chown=node:node /app/apps/api/package.json ./apps/api/package.json
COPY --from=prod-deps --chown=node:node /app/apps/api/node_modules ./apps/api/node_modules
COPY --from=prod-deps --chown=node:node /app/packages ./packages

# Overlay only compiled runtime artifacts from builder (small, fast-unpacking layers)
COPY --from=builder --chown=node:node /app/packages/auth/dist ./packages/auth/dist
COPY --from=builder --chown=node:node /app/packages/better-auth-bot/dist ./packages/better-auth-bot/dist
COPY --from=builder --chown=node:node /app/packages/better-auth-llm-gateway/dist ./packages/better-auth-llm-gateway/dist
COPY --from=builder --chown=node:node /app/packages/db/dist ./packages/db/dist
COPY --from=builder --chown=node:node /app/packages/bot-adapters/dist ./packages/bot-adapters/dist
COPY --from=builder --chown=node:node /app/packages/chat-client/src ./packages/chat-client/src
COPY --from=builder --chown=node:node /app/packages/i18n/dist ./packages/i18n/dist
COPY --from=builder --chown=node:node /app/packages/telemetry/dist ./packages/telemetry/dist
COPY --from=builder --chown=node:node /app/apps/api/dist ./apps/api/dist
COPY --from=builder --chown=node:node /app/apps/web/dist ./apps/web/dist
COPY --from=builder --chown=node:node /app/scripts/buzz-send.mjs ./scripts/buzz-send.mjs
RUN find /app/apps/web/dist -name '*.map' -delete \
  && mkdir -p /app/apps/api/.data/uploads \
  && chown node:node /app /app/apps /app/apps/api \
  && chown -R node:node /app/apps/api/.data

# Build-time production runtime smoke test: proves pruned node_modules boots API,
# passes /healthz + /api/auth/get-session, and exits cleanly with code 0 on SIGTERM.
RUN node --input-type=module <<'SMOKE'
import { spawn } from 'node:child_process';
import fs from 'node:fs';

const tmpDir = '/tmp/bubai-docker-smoke';
fs.rmSync(tmpDir, { recursive: true, force: true });
fs.mkdirSync(`${tmpDir}/uploads`, { recursive: true });
const port = 49991;
const child = spawn('node', ['/app/apps/api/dist/main.js'], {
  cwd: '/app/apps/api',
  env: {
    ...process.env,
    NODE_ENV: 'production',
    PORT: String(port),
    BUBAI_BIND_HOST: '127.0.0.1',
    BUBAI_AUTH_REQUIRED: 'true',
    BETTER_AUTH_URL: 'https://smoke.bubai.invalid',
    BETTER_AUTH_SECRET: 'docker-build-smoke-test-secret-0123456789abcdef',
    BOTMUX_DISABLED: 'true',
    DATABASE_URL: '',
    DATA_DIR: `${tmpDir}/db`,
    UPLOAD_DIR: `${tmpDir}/uploads`,
    STATIC_DIR: '/app/apps/web/dist',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let logs = '';
child.stdout.on('data', (d) => { logs += d.toString(); });
child.stderr.on('data', (d) => { logs += d.toString(); });

try {
  let healthy = false;
  for (let i = 0; i < 80; i += 1) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/healthz`);
      if (r.ok) {
        const body = await r.json();
        if (body.ok === true) { healthy = true; break; }
      }
    } catch {}
    if (child.exitCode !== null) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  if (!healthy) {
    throw new Error(`Production smoke boot failed (exit=${child.exitCode}):\n${logs}`);
  }
  const sessionRes = await fetch(`http://127.0.0.1:${port}/api/auth/get-session`);
  if (!sessionRes.ok) {
    throw new Error(`Expected 200 from /api/auth/get-session, got ${sessionRes.status}`);
  }
  const instRes = await fetch(`http://127.0.0.1:${port}/api/instance?authOnly=1`);
  if (!instRes.ok) {
    throw new Error(`Expected 200 from /api/instance, got ${instRes.status}`);
  }
  child.kill('SIGTERM');
  const exit = await Promise.race([
    new Promise((res) => child.once('exit', (code, signal) => res({ code, signal }))),
    new Promise((res) => setTimeout(() => res({ timeout: true }), 8_000)),
  ]);
  if (exit.timeout || exit.code !== 0) {
    child.kill('SIGKILL');
    throw new Error(`Expected clean exit code 0 on SIGTERM, got ${JSON.stringify(exit)}\n${logs}`);
  }
  console.log('[Docker smoke] Production boot + /healthz + /api/auth/get-session + SIGTERM exit 0 PASSED');
} finally {
  if (child.exitCode === null) child.kill('SIGKILL');
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
SMOKE

EXPOSE 4000

HEALTHCHECK --interval=5s --timeout=3s --start-period=60s --retries=6 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 4000) + '/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

WORKDIR /app/apps/api
USER node
CMD ["node", "dist/main.js"]
