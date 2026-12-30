# Docker 与 GCE 部署配置收口（`apps/deploy-docker/`）

本目录为纯部署配置目录（刻意不建立 `package.json`，避免影响 workspace 依赖图与 `pnpm-lock.yaml`），统一收口仓库内的 Docker 镜像构建、Docker Compose 编排及 GCE / GCP 运维配置。

> 注：仓库根目录 `.dockerignore` 保持在根目录不动——因为 Docker 构建上下文（`context`）仍为仓库根目录，BuildKit 会自动读取根目录 `.dockerignore`。

## 目录结构与文件清单

| 分组 | 路径 | 说明 |
| --- | --- | --- |
| `bubai/` | `apps/deploy-docker/bubai/Dockerfile` | 主服务（`apps/api` + `apps/web`）多阶段生产镜像（`runner` 与 `web-dist` 目标阶段，端口 `4000`，内置 `/healthz` HEALTHCHECK） |
| `bubai/` | `apps/deploy-docker/bubai/docker-compose.yml` | 主服务本地/自托管 Docker Compose 编排（`build.context: ../../..`、`env_file: ../../../.env`） |
| `telemetry/` | `apps/deploy-docker/telemetry/Dockerfile` | Telemetry 网关可选自托管兼容镜像（NestJS 11，端口 `4100`，内置 `/healthz` HEALTHCHECK） |
| `telemetry/` | `apps/deploy-docker/telemetry/docker-compose.telemetry.yml` | GCE `/opt/bubai` 可选独立 Telemetry 容器编排（挂载 `bubai_net`、使用 `/opt/bubai/telemetry.env`） |
| `gce/` | `apps/deploy-docker/gce/Caddyfile.static.snippet` | GCE `bubai-app` 隔离静态预览域 Caddy 片段（`static.bubai.app` → `bubai:4000`，仅在 DNS 生效后启用并配 `BUBAI_STATIC_ORIGIN`） |
| `gce/` | `apps/deploy-docker/gce/Caddyfile.site.snippet` | GCE `bubai-app` Bot 站点托管域 Caddy 片段（`site.bubai.app` → `bubai:4000`，需先挂载 `/opt/bubai/data/sites:/app/.data/sites` 并在 DNS 生效后配 `BUBAI_SITE_ORIGIN`） |
| `gce/` | `apps/deploy-docker/gce/Caddyfile.telemetry.snippet` | GCE `bubai-app` Caddy 反向代理片段（`telemetry.bubai.app` → `bubai-telemetry-worker`，携带 `X-Origin-Secret` 并阻断 `*.map`） |
| `gce/` | `apps/deploy-docker/gce/gcp-guardrails.md` | GCP Cloud Logging Exclusion Filter、35 GiB 预算告警与 Log Analytics 3 张看板 SQL 手册 |

## 常用构建与部署命令

### 1. BubAI 主服务（`bubai`）

在仓库根目录执行：

```bash
# 校验 Compose 解析配置
docker compose -f apps/deploy-docker/bubai/docker-compose.yml config

# 构建镜像
docker compose -f apps/deploy-docker/bubai/docker-compose.yml build bubai

# 启动 / 升级服务
docker compose -f apps/deploy-docker/bubai/docker-compose.yml up -d --wait bubai

# 或直接用 docker build（context 为仓库根目录）
docker build -f apps/deploy-docker/bubai/Dockerfile --target runner -t bubai:local .
```

> 线上生产由 `.github/workflows/deploy-production.yml` 使用 `file: ./apps/deploy-docker/bubai/Dockerfile` 构建并推送至 GHCR，再在 GCE `bubai-app` 的 `/opt/bubai` 执行零停机滚动更新。

### 2. Telemetry 网关自托管兼容容器（`telemetry`）

```bash
# 从仓库根目录构建可选自托管兼容镜像
docker build -f apps/deploy-docker/telemetry/Dockerfile -t bubai-telemetry:local .

# 在 GCE /opt/bubai（将 docker-compose.telemetry.yml 同步至 /opt/bubai 后）启动或滚动升级
docker compose -f docker-compose.telemetry.yml up -d
TELEMETRY_IMAGE_TAG=sha-xxxxxxxxxxxx docker compose -f docker-compose.telemetry.yml up -d --no-deps --scale telemetry=2 --no-recreate telemetry
```

### 3. GCE Caddy 与 GCP 成本护栏（`gce`）

- 将 `apps/deploy-docker/gce/Caddyfile.static.snippet` 在 `static.bubai.app` DNS A 记录指向 GCE IP 后追加至 `/opt/bubai/Caddyfile` 并重载 Caddy，确认 HTTPS 就绪后再在 `/opt/bubai/.env` 配置 `BUBAI_STATIC_ORIGIN=https://static.bubai.app`。
- 将 `apps/deploy-docker/gce/Caddyfile.site.snippet` 在 `site.bubai.app` DNS A 记录指向 GCE IP 后追加至 `/opt/bubai/Caddyfile` 并重载 Caddy，同时在 `/opt/bubai/docker-compose.yml` 挂载宿主机持久化卷 `/opt/bubai/data/sites:/app/.data/sites`，并在 `/opt/bubai/.env` 配置 `BUBAI_SITE_ORIGIN=https://site.bubai.app` 与 `BUBAI_SITE_DATA_DIR=/app/.data/sites`。
- 将 `apps/deploy-docker/gce/Caddyfile.telemetry.snippet` 追加至 GCE `bubai-app` 的 `/opt/bubai/Caddyfile`，并在 `/opt/bubai/.env` 配置与 Worker Secret `ORIGIN_SECRET` 一致的 `TELEMETRY_ORIGIN_SECRET`，随后重载 Caddy。
- 参考 `apps/deploy-docker/gce/gcp-guardrails.md` 配置 Cloud Logging Exclusion Filter、35 GiB 月预算告警与 Log Analytics 看板 SQL。
