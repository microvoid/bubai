# Bubai 生产部署

把要发布的提交合入 `microvoid/bubai` 的 `main` 后，推送 `deploy-v*` 标签即可由 GitHub Actions 触发 Coolify 部署。手动发布时，可以在 Bubai 应用点 **Redeploy** 或调用应用的 Deploy Webhook。[Bubai 应用](https://dev-hk-coolify.vsh.cc/project/q6iikamchztszcenemj99civ/environment/pqgk4fueczc1bo6zmaas0nio/application/iqghnb5oh9f3afhresce3qbb)

## 从 Coolify 发布

1. **记录版本。** 确认准备发布的提交已在远端 `main` 上，记下 SHA。Coolify 会构建触发后解析到的 `main` 提交。
2. **开始部署。** 在 `beta-bubai → production → Bubai` 点 **Redeploy**。应用使用仓库根目录的 [Dockerfile](Dockerfile)，容器内部端口为 `4000`。
3. **跟踪结果。** 打开 **Deployment Logs**，确认日志里的提交 SHA 正确，等待状态变为 `Success`，然后执行下方验证。

## 从本机调用 Deploy Webhook

1. **复制应用 Webhook。** 在 Bubai 应用打开 **Webhooks**，复制 **Deploy Webhook URL**。这是需要 Bearer 令牌的发布地址。[Coolify Deploy Webhooks](https://coolify.io/docs/core/automation/deploy-webhooks)
2. **准备令牌。** 实例的 **Settings → Advanced → API access** 已启用。本机仓库的 `.env` 使用 `COOLIFY_TOKEN='…'` 保存令牌。现有令牌只对 Bubai 有 `Deploy` 权限，有效期 30 天。过期后在 **Keys & Tokens → API Tokens** 创建同范围的新令牌，并更新实际调用方持有的值。
3. **发起部署。** 在仓库根目录执行下方命令，先把占位值替换成刚复制的 URL。响应中的 `deployment_uuid` 表示 Coolify 已将任务入队。到 **Deployment Logs** 确认结果。

```sh
(
  set -eu
  COOLIFY_DEPLOY_WEBHOOK='粘贴应用的 Deploy Webhook URL'
  COOLIFY_TOKEN=$(sed -n "s/^COOLIFY_TOKEN='\([^']*\)'$/\1/p" .env)
  : "${COOLIFY_TOKEN:?请先在 .env 配置 COOLIFY_TOKEN}"
  printf 'header = "Authorization: Bearer %s"\n' "$COOLIFY_TOKEN" |
    curl --silent --show-error --fail-with-body \
      --request POST --config - "$COOLIFY_DEPLOY_WEBHOOK"
)
```

## Git 标签发布（统一 Release Tag 约定）

| 发布目标 | 标签格式 | 自动触发的工作流 | 所需 GitHub Secrets / 配置 |
| --- | --- | --- | --- |
| **Web + Server 生产部署** | `deploy-v*` | [.github/workflows/deploy-production.yml](.github/workflows/deploy-production.yml) | `production` 环境（或仓库）Secrets：`COOLIFY_DEPLOY_WEBHOOK`、`COOLIFY_TOKEN` |
| **CLI (`@bubx/cli`)** | `cli-v*` | [.github/workflows/publish-cli.yml](.github/workflows/publish-cli.yml) | npm OIDC Trusted Publishing（标签需匹配 `apps/cli/package.json` 版本） |
| **Desktop (macOS Universal)** | `desktop-v*` | [.github/workflows/desktop-release.yml](.github/workflows/desktop-release.yml) | `desktop-release` 环境 Secrets（Apple 签名/公证 + Tauri Updater 密钥） |

推送 `deploy-v*` 标签后，GitHub Actions 会校验标签位于 `origin/main` 并调用上面的 Coolify Deploy Webhook 触发生产构建。也支持在 GitHub Actions 页面通过 `workflow_dispatch` 手动输入已有标签重放。

在默认 `HEAD` 配置下，Webhook 构建 `main` 当时指向的提交。Webhook 的 `tag` 参数指的是 Coolify 的资源分组。工作流若需自动查询部署状态，还需要有 `Read` 权限的凭证。[Coolify v4.7.10 Webhook 源码](https://github.com/coollabsio/coolify/blob/v4.7.10/app/Http/Controllers/Api/DeployController.php#L381-L395) · [部署状态 API 权限](https://github.com/coollabsio/coolify/blob/v4.7.10/routes/api.php#L161-L166)

### 手动发布标签指向的确切提交

1. **解析标签。** 将示例里的 `deploy-vX.Y.Z` 换成要发布的远端标签，取得完整提交 SHA。

   ```sh
   git fetch origin tag deploy-vX.Y.Z &&
     git rev-parse --verify 'refs/tags/deploy-vX.Y.Z^{commit}'
   ```

2. **固定本次提交。** 在 Bubai 应用打开 **Git Source → Repository → Commit SHA**，记下原值（通常为 `HEAD`），填入完整 SHA 并保存，再点 **Redeploy**。这个字段影响应用的所有部署，操作期间请避免并发触发。[Coolify v4.7.10 Git Source 源码](https://github.com/coollabsio/coolify/blob/v4.7.10/resources/views/livewire/project/application/source.blade.php#L1-L36)
3. **核对并恢复。** 到 **Deployment Logs** 核对部署 SHA。本次任务结束后恢复 **Commit SHA** 的原值并保存，让后续普通部署继续按原配置取代码。

## 验证滚动更新

- **容器配置。** **Advanced → Container naming** 使用 `Generated name (rolling updates)`。端口 `4000` 供容器内部使用，应用通过 Coolify 代理对外提供服务。绑定固定宿主机端口会使新旧容器无法同时运行。[Coolify 滚动更新](https://coolify.io/docs/applications/deployments/rolling-updates)
- **健康检查。** **Healthcheck** 页面保留 `Dockerfile HEALTHCHECK in use`。镜像用 Bun 请求 `GET /healthz`，默认端口 `4000`，每 `5` 秒检查一次，单次超时 `3` 秒，连续失败 `3` 次判为不健康，启动宽限 `5` 秒。启用面板的 HTTP 检查会覆盖镜像检查，且要求镜像内有 `curl` 或 `wget`。[Dockerfile](Dockerfile#L50-L53) · [Coolify 健康检查](https://coolify.io/docs/applications/configuration/health-checks)
- **线上检查。** 从部署开始到完成，重复运行下方命令检查域名。部署结束后核对日志里新容器先就绪、旧容器后退出，再用测试账号确认登录和收发消息。保留一个已经打开的会话，确认切换后连接恢复。

```sh
curl --fail --silent --show-error --max-time 5 https://bubai.app/healthz
```

## 回滚

在 Bubai 应用的 **Rollback** 中，按提交 SHA 选上一次正常运行的镜像，再点 **Roll back to this image**。完成后重新检查健康接口和登录收发。镜像回滚只恢复应用版本。涉及数据库迁移时，发布前备份 PostgreSQL，并确认旧版本能否读取变更后的数据。[Coolify 回滚](https://coolify.io/docs/applications/deployments/rollbacks)
