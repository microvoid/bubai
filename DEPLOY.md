# Bubai 发布与生产部署指南

> 线上应用入口：[Coolify Bubai 应用](https://dev-hk-coolify.vsh.cc/project/q6iikamchztszcenemj99civ/environment/pqgk4fueczc1bo6zmaas0nio/application/iqghnb5oh9f3afhresce3qbb) · 线上健康检查：`https://bubai.app/healthz`
>
> **部署配置目录**：仓库内所有部署配置文件统一收口至 [apps/deploy-cloudflare/](apps/deploy-cloudflare/README.md)（全部 5 个 Cloudflare Workers `.toml`）与 [apps/deploy-docker/](apps/deploy-docker/README.md)（主服务 / Telemetry Dockerfile、Compose 及 GCE Caddy / GCP 护栏；根目录 `.dockerignore` 保留不动）。

---

## 一、快速发布速查（推荐：Git Tag 自动触发）

所有发布标签都要求**指向 `origin/main` 上已有的提交**。如果本次推送包含 `.github/workflows/` 改动，直接用 SSH 地址推送（避免 HTTPS OAuth 缺少 `workflow` 权限被拦截）。

### 1. Web + Server 生产部署（`deploy-v*`）

```sh
# 1) 先把代码推上 origin/main
git push git@github.com:microvoid/bubai.git main

# 2) 打 deploy-v* 标签并推送（自动触发 GitHub Actions -> Coolify 滚动部署）
TAG="deploy-v$(date +%Y.%m.%d)-1"
git tag "$TAG" origin/main && git push git@github.com:microvoid/bubai.git "$TAG"

# 3) 查看触发结果（约 10s 完成入队，返回 deployment_uuid）
gh run list --repo microvoid/bubai --workflow deploy-production.yml --limit 3
```

等待 Coolify 构建滚动更新完成后验证线上健康状态：

```sh
curl --fail --silent --show-error --max-time 5 https://bubai.app/healthz
```

### 2. CLI 发布到 npm（`cli-v*`）

标签版本号必须与 `apps/cli/package.json` 的 `version` 一致：

```sh
VERSION=$(node -p 'require("./apps/cli/package.json").version')
git tag "cli-v$VERSION" origin/main && git push git@github.com:microvoid/bubai.git "cli-v$VERSION"
```

### 3. Desktop 打包发布（`desktop-v*`）

需先在 GitHub `desktop-release` 环境配好 Apple 签名/公证与 Tauri Updater Secrets（详见 [apps/desktop/README.md](apps/desktop/README.md)）：

```sh
git tag desktop-v0.1.0 origin/main && git push git@github.com:microvoid/bubai.git desktop-v0.1.0
```

### 4. Mobile iOS TestFlight 发布（`ios-v*`）

标签格式为 `ios-v<version>-<build>`（例如 `ios-v1.0.0-26`，其中 `<version>` 为三位语义化版本、`<build>` 为正整数构建号）。从 `origin/main` 打标签并通过 SSH 推送后，会自动触发 GitHub Actions `macos-latest` 云端完成 Expo Prebuild、CocoaPods、Apple Distribution 手动签名归档、`xcrun altool` 上传，并轮询 App Store Connect 直至 `VALID` 且绑定至 **Bub AI Internal**（`IN_BETA_TESTING`），全程不触碰本机钥匙串：

```sh
# 1) 先确保代码已推送到 origin/main
git push git@github.com:microvoid/bubai.git main

# 2) 从 origin/main 打 ios-v<version>-<build> 标签并用 SSH 推送
TAG="ios-v1.0.0-26"
git tag "$TAG" origin/main && git push git@github.com:microvoid/bubai.git "$TAG"

# 3) 查询触发的工作流 Run 状态
gh run list --repo microvoid/bubai --workflow mobile-ios-testflight.yml --limit 3
```

需预先在 GitHub `mobile-ios-release` 环境配置以下 **Secrets** 与 **Variables**（仅列出名称，严禁将密钥值写入仓库或日志）：

- **必需 Secrets**：`IOS_DIST_CERT_P12_BASE64`、`IOS_DIST_CERT_PASSWORD`、`IOS_PROVISIONING_PROFILE_BASE64`、`ASC_API_KEY_ID`、`ASC_API_ISSUER_ID`、`ASC_API_KEY_P8`
- **必需 Variables**（亦支持作为同名 Secret 回退读取）：`IOS_TEAM_ID`、`IOS_PROFILE_NAME`、`ASC_APP_ID`、`ASC_BETA_GROUP_ID`
- **可选 Variables**（生产遥测配置）：`TELEMETRY_ENDPOINT`、`EXPO_PUBLIC_TELEMETRY_SENTRY_KEY_MOBILE`、`VITE_TELEMETRY_POSTHOG_KEY`

### 标签与工作流总览

| 发布目标 | 标签格式 | 自动触发的工作流 | 所需 GitHub Secrets / 配置 |
| --- | --- | --- | --- |
| **Web + Server 生产部署** | `deploy-v*` | [.github/workflows/deploy-production.yml](.github/workflows/deploy-production.yml) | `production` 环境 Secrets：`COOLIFY_DEPLOY_WEBHOOK`、`COOLIFY_TOKEN`（已配置） |
| **CLI (`@bubx/cli`)** | `cli-v*` | [.github/workflows/publish-cli.yml](.github/workflows/publish-cli.yml) | npm OIDC Trusted Publishing（标签需匹配 `apps/cli/package.json` 版本） |
| **Desktop (macOS Universal)** | `desktop-v*` | [.github/workflows/desktop-release.yml](.github/workflows/desktop-release.yml) | `desktop-release` 环境 Secrets（Apple 签名/公证 + Tauri Updater 密钥） |
| **Mobile iOS TestFlight** | `ios-v<version>-<build>` | [.github/workflows/mobile-ios-testflight.yml](.github/workflows/mobile-ios-testflight.yml) | `mobile-ios-release` 环境 Secrets（签名证书 / Profile / ASC API Key）与 Variables（`IOS_TEAM_ID`、`IOS_PROFILE_NAME`、`ASC_APP_ID`、`ASC_BETA_GROUP_ID` 等） |

> 也支持在 GitHub Actions 页面通过 `workflow_dispatch` 手动输入已有标签重放发布。

---

## 二、Secrets 与 Token 轮换（每 30 天）

- **Webhook URL**：`https://dev-hk-coolify.vsh.cc/api/v1/deploy?uuid=iqghnb5oh9f3afhresce3qbb&force=false`
- **Token 有效期**：Coolify `Deploy` 权限 API Token 有效期 **30 天**，同时保存在本机 `.env`（`COOLIFY_TOKEN='…'`）和 GitHub `production` 环境 Secrets。
- **过期轮换**：在 Coolify **Keys & Tokens → API Tokens** 新建同范围 `Deploy` 令牌，更新本机 `.env`，再同步更新 GitHub Secret：

```sh
# 从本机 .env 同步 COOLIFY_TOKEN 到 GitHub production 环境
node -e 'const m=require("fs").readFileSync(".env","utf8").match(/^COOLIFY_TOKEN=(.*)$/m);let v=m[1].trim();if((v[0]==="\x27"&&v.at(-1)==="\x27")||(v[0]==="\""&&v.at(-1)==="\""))v=v.slice(1,-1);process.stdout.write(v)' \
  | gh secret set COOLIFY_TOKEN --repo microvoid/bubai --env production
```

---

## 三、手动发布与兜底方式

### 1. 在 Coolify 控制台手动点 Redeploy

1. 确认目标提交已在远端 `main` 上，记下 SHA。
2. 打开 `beta-bubai → production → Bubai`，点 **Redeploy**（使用 [apps/deploy-docker/bubai/Dockerfile](apps/deploy-docker/bubai/Dockerfile)，容器端口 `4000`）。
3. 在 **Deployment Logs** 核对提交 SHA，等待状态变为 `Success`。

### 2. 从本机直接调 Deploy Webhook

```sh
(
  set -eu
  COOLIFY_DEPLOY_WEBHOOK='https://dev-hk-coolify.vsh.cc/api/v1/deploy?uuid=iqghnb5oh9f3afhresce3qbb&force=false'
  COOLIFY_TOKEN=$(sed -n "s/^COOLIFY_TOKEN='\([^']*\)'$/\1/p" .env)
  : "${COOLIFY_TOKEN:?请先在 .env 配置 COOLIFY_TOKEN}"
  printf 'header = "Authorization: Bearer %s"\n' "$COOLIFY_TOKEN" |
    curl --silent --show-error --fail-with-body \
      --request POST --config - "$COOLIFY_DEPLOY_WEBHOOK"
)
```

### 3. 发布历史标签指向的确切提交

在默认 `HEAD` 配置下，Webhook 构建 `main` 当时指向的最新提交。若要回放旧标签对应的精确 SHA：

1. 解析完整 SHA：
   ```sh
   git fetch origin tag deploy-vX.Y.Z &&
     git rev-parse --verify 'refs/tags/deploy-vX.Y.Z^{commit}'
   ```
2. 在 Coolify 打开 **Git Source → Repository → Commit SHA**，记下原值（通常为 `HEAD`），填入完整 SHA 保存并点 **Redeploy**。
3. 部署完成后把 **Commit SHA** 恢复为原值并保存。

---

## 四、滚动更新验证与回滚

- **容器配置**：**Advanced → Container naming** 保持 `Generated name (rolling updates)`，容器内端口 `4000` 经 Coolify 代理对外服务。
- **健康检查**：使用 [apps/deploy-docker/bubai/Dockerfile](apps/deploy-docker/bubai/Dockerfile#L115-L116) 内置 `HEALTHCHECK`（启动宽限 30s，每 5s 请求 `GET /healthz`，超时 3s，连续失败 5 次判不健康）。
- **上线验收**：确认 `https://bubai.app/healthz` 返回 `200`，在 **Deployment Logs** 确认新容器先就绪、旧容器再退出，刷新页面验证登录、收发消息与 WS 重连。
- **快速回滚**：在 Coolify 应用的 **Rollback** 页面按提交 SHA 选中上一个稳定镜像，点 **Roll back to this image**（若含数据库变更，先备份 PostgreSQL）。
