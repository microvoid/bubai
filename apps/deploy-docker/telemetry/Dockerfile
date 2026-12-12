# syntax=docker/dockerfile:1.7

FROM node:22-bookworm-slim AS builder
WORKDIR /app

RUN npm install --global pnpm@11.13.0

# Copy workspace manifests first for layer caching
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.json turbo.json ./
COPY patches ./patches
COPY packages/telemetry/package.json ./packages/telemetry/
COPY apps/telemetry/package.json ./apps/telemetry/

RUN pnpm install --filter @bubai/telemetry-server... --frozen-lockfile

# Copy source code
COPY packages/telemetry ./packages/telemetry
COPY apps/telemetry ./apps/telemetry

RUN pnpm --filter @bubai/telemetry-server... run build

# Runtime image (stateless lightweight Node.js 22 LTS)
FROM node:22-bookworm-slim AS runner
WORKDIR /app

ENV NODE_ENV=production
ENV PORT=4100
ENV TELEMETRY_SINK=gcp-stdout

COPY --from=builder --chown=node:node /app/package.json /app/pnpm-workspace.yaml ./
COPY --from=builder --chown=node:node /app/node_modules ./node_modules
COPY --from=builder --chown=node:node /app/packages/telemetry/package.json ./packages/telemetry/package.json
COPY --from=builder --chown=node:node /app/packages/telemetry/dist ./packages/telemetry/dist
COPY --from=builder --chown=node:node /app/apps/telemetry/package.json ./apps/telemetry/package.json
COPY --from=builder --chown=node:node /app/apps/telemetry/dist ./apps/telemetry/dist
COPY --from=builder --chown=node:node /app/apps/telemetry/node_modules ./apps/telemetry/node_modules
RUN chown -R node:node /app

EXPOSE 4100

HEALTHCHECK --interval=5s --timeout=3s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 4100) + '/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

WORKDIR /app/apps/telemetry
USER node
CMD ["node", "dist/main.js"]
