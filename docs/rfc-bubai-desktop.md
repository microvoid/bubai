# RFC: BubAI Desktop（Tauri v2 · macOS）

- **状态**：Approved / In Implementation
- **目标目录**：`apps/desktop`（联动 `apps/server`、`apps/web`、`apps/cli`、`packages/chat-client`）
- **目标平台**：macOS（Apple Silicon `aarch64-apple-darwin` + Intel `x86_64-apple-darwin` Universal）
- **更新日期**：2026-12-01

---

## 1. 背景与决策结论

当前 BubAI 已具备 Web 端（`apps/web`）、服务端（`apps/server`）、移动端（`apps/mobile`）与本地 CLI Bridge（`apps/cli`）。在桌面端协作场景下，浏览器标签页与手动命令行维护 `bub` 存在以下痛点：
1. 需要用户手动安装 Node/Bun、运行 `bub login` 与 `bub daemon`，门槛高；
2. 浏览器标签页后台休眠、缺少原生托盘常驻、Dock 未读角标与 `@mention` / `pendingAsks` 系统通知点击直达；
3. 多服务器 / 私有部署切换与凭据安全存储体验不足。

经评审确认的四项核心技术决策：
- **桌面框架**：Tauri v2（Rust 主进程 + macOS WKWebView，轻量化、低内存、与 Buzz 架构一致）
- **前端加载**：内置 `apps/web` 静态产物（`tauri://localhost`）+ 运行时可配置 `SERVER_URL`（秒开、支持私有/本地部署）
- **目标平台**：macOS Universal（`aarch64` + `x86_64`）
- **交付范围**：完整 D1 → D4 闭环（骨架融合 → Sidecar 托管 → 原生体验与更新 → 签名公证与 CI 发布）

---

## 2. 总体架构与进程模型

```mermaid
flowchart TB
    subgraph Tauri["BubAI Desktop (apps/desktop · Tauri v2)"]
        subgraph RustCore["Rust Core（主进程）"]
            WinMgr["Window & DeepLink\n(Overlay 标题栏 / 窗口记忆 / bubai://)"]
            Tray["Tray & Native Notifications\n(托盘菜单 / Dock Badge / 通知点击路由)"]
            CredStore["Credential Store\n(私有凭据文件 credentials.json · 0600，禁止访问操作系统钥匙串)"]
            Updater["Auto Updater\n(tauri-plugin-updater)"]
            ShellEnv["Login Shell Env Resolver\n($SHELL -ilc 'env -0')"]
            Supervisor["Bridge Supervisor\n(Sidecar 生命周期 / 日志流 / 互斥接管)"]
        end

        subgraph WebView["macOS WKWebView（tauri://localhost）"]
            WebApp["内置 apps/web 静态产物\n(React 19 + Vite + @buzz-botmux/chat-client)"]
            DesktopBridge["Desktop Adapter\n(apps/web/src/shared/desktop-bridge.ts)"]
        end

        subgraph Sidecar["Tauri externalBin Sidecar"]
            BubBin["bub-{target-triple}\n(@bubx/cli 原生编译产物)"]
        end
    end

    subgraph Remote["BubAI Server (apps/server)"]
        API["Hono REST /api/* & Better Auth"]
        WS["Client /ws & Bot /ws/bot"]
    end

    subgraph LocalTools["本机 Agent CLI"]
        CLIs["claude / codex / grok / pi / botmux"]
    end

    WebApp <--> DesktopBridge
    DesktopBridge <-->|"Typed Tauri IPC"| RustCore
    ShellEnv --> Supervisor
    Supervisor -->|"spawn / stdout-stderr / signal"| BubBin
    WebApp <-->|"HTTPS (Bearer Token)"| API
    WebApp <-->|"WSS (?token=...)"| WS
    BubBin <-->|"/ws/bot + /api/bot/*"| WS
    BubBin <-->|"本地子进程 / HTTP"| CLIs
```

---

## 3. 关键技术设计

### 3.1 内置 `apps/web` 静态产物、可配 `SERVER_URL` 与鉴权

1. **服务端 CORS 与可信源**：
   - `apps/server/src/auth.ts` 的 `resolveTrustedOrigins()` 默认放行 `tauri://localhost`、`https://tauri.localhost` 与开发态 `http://localhost:1420`。
   - `packages/auth/src/index.ts` 已放行 `bubai://`，无需重复改动。
2. **WKWebView 强制走 Bearer Token**：
   - WKWebView ITP 会拦截跨站 Cookie（`tauri://localhost` → `https://bubai.app`）。
   - `apps/web/src/features/auth/auth-client.ts` 支持运行时可配置 `SERVER_URL`（默认 `https://bubai.app`，Web 端保持同源默认）与 `Authorization: Bearer <token>` 注入（复用 Better Auth 已启用的 `bearer()` 插件）；捕获响应头 `set-auth-token` 并持久化；WebSocket 握手通过 `?token=` 携带 Token。
3. **单点登录与本地 Bridge 凭证同步**：
   - 登录成功后前端经 IPC 调用 `auth_save_token(serverUrl, token)` 写入私有凭据文件 `credentials.json`（0600 权限，禁止访问操作系统钥匙串）。
   - Rust 主进程同步写入 `~/.bubai/config.json`（与 `@bubx/cli` 同构），实现登录桌面端即自动完成本地 Bridge 鉴权。

### 3.2 本地 `@bubx/cli` Sidecar 托管（`externalBin`）

1. **打包形态**：
   - 通过 `bun build --compile` 将 `apps/cli/src/index.ts` 编译为独立原生二进制 `bub-aarch64-apple-darwin` 与 `bub-x86_64-apple-darwin`，经 `tauri.conf.json` 的 `bundle.externalBin` 随 App 分发（零 Node/Bun 环境依赖）。
   - 若未来引入不兼容 `bun build --compile` 的原生模块，可通过 `bundle.resources` 降级为精简 Node 22 + `apps/cli/dist/main.js`，Rust `BridgeSupervisor` 抽象不变。
2. **`BridgeSupervisor` 生命周期管理**：
   - 异常退出采用指数退避重启（上限 5 次后上报告警事件 `bridge:status`）；
   - `stdout`/`stderr` 写入 2000 行环形缓冲并通过 `bridge:log` 实时推送前端；
   - 与全局 `bub` CLI 共享 `~/.bubai/` 配置与 daemon PID 文件：检测到外部 `bub` daemon 运行时标记 `external_cli` 状态，并提供 `bridge_takeover` 一键接管。

### 3.3 macOS Login Shell PATH 解析

- `shell_env.rs` 启动时异步执行 `$SHELL -ilc 'env -0'`（3 秒超时 + `/opt/homebrew/bin`、`~/.local/bin`、`~/.bun/bin`、`~/.nvm` 兜底），缓存完整环境变量并注入 Sidecar；
- `bridge_detect_clis` 探测本机 `claude`、`codex`、`grok`、`pi`、`botmux` 的路径与版本，供前端「本地 Agent 管理」面板展示。

### 3.4 WKWebView 融合与安全边界

- **窗口与菜单**：`titleBarStyle: "Overlay"` + `hiddenTitle: true` + `data-tauri-drag-region`；注册 macOS 原生 Edit 菜单确保 ProseMirror 中 `Cmd+C/V/X/Z/A` 正常。
- **外链与隔离**：外部链接通过 `tauri-plugin-opener` 交系统默认浏览器打开；Web Terminal iframe 不暴露任何 Tauri IPC。
- **Capabilities 最小权限**：`src-tauri/capabilities/default.json` 仅向 `main` 窗口开放必要命令与插件（`dialog`、`notification`、`opener`、`deep-link`、`updater`、`window-state`），目录选择仅通过原生 `NSOpenPanel` 返回用户授权路径。

---

## 4. 前后端 IPC 契约

在 `apps/web/src/shared/desktop-bridge.ts` 通过 `isTauriDesktop()`（检测 `window.__TAURI_INTERNALS__`）无侵入探测，纯浏览器环境自动降级：

| 模块 | Tauri Command / Event | 职责 |
| :--- | :--- | :--- |
| **认证与配置** | `auth_save_token(serverUrl, token)` / `auth_load_token(serverUrl)` / `auth_clear_token(serverUrl)` | 读写私有凭据文件 `credentials.json`（0600 权限，禁止访问操作系统钥匙串），并同步凭证至 `~/.bubai/config.json` |
| **Bridge 托管** | `bridge_get_status()` / `bridge_start()` / `bridge_stop()` / `bridge_restart()` / `bridge_takeover()` | 控制内置 Sidecar 启停与接管外部 CLI |
| **本地 Agent** | `bridge_detect_clis()` / `bridge_list_agents()` / `bridge_add_agent(req)` / `bridge_remove_agent(id)` | 探测本机 CLI，可视化增删本地 Agent |
| **实时事件** | Event: `bridge:status` / `bridge:log` / `deeplink:navigate` / `notification:clicked` | 推送状态、日志与通知/深链跳转路由 |
| **原生交互** | `app_set_badge(count)` / `app_notify({ title, body, route })` / `app_pick_directory()` | Dock 角标、原生通知点击直达、目录选择 |
| **自动更新** | `updater_check()` / `updater_install()` + Event: `updater:progress` | 检查与安装签名更新，安装前优雅停止 Sidecar |

---

## 5. 分阶段实施路线（D1 → D4）

| 阶段 | 范围 | 核心交付物 | 验收标准 |
|---|---|---|---|
| **D1** | Tauri v2 骨架、WKWebView 融合与可配 `SERVER_URL` | `apps/desktop` 骨架、`resolveTrustedOrigins` 放行 `tauri://localhost`、Web 运行时 `SERVER_URL` + Bearer Token、私有凭据文件 `credentials.json`（0600 权限，禁止访问操作系统钥匙串）、Overlay 标题栏、Edit 菜单、`install-local.sh` | 双击 `/Applications/BubAI.app` 秒开，可连线上/本地服务器收发消息，快捷键/IME 正常 |
| **D2** | 内置 `@bubx/cli` Sidecar 与本地 Agent GUI | `apps/cli` `build:sidecar`、`shell_env.rs`、`bridge_supervisor.rs`、凭证同步 `~/.bubai/config.json`、Desktop Bridge 面板 | 无 Node/Bun 环境可直接登录并拉起本地 Agent 接活回写 |
| **D3** | 原生桌面体验闭环与自动更新 | 托盘常驻与动态菜单、原生通知点击直达 + Dock Badge、`bubai://` 深链 + 单实例 + 全局快捷键、`tauri-plugin-updater` | 关闭窗口后台常驻，通知点击直达上下文，支持跨版本自动更新 |
| **D4** | macOS Universal 签名公证与 CI 发布 | `.github/workflows/desktop-release.yml` 产出 Universal DMG + `latest.json`、Developer ID + Hardened Runtime 签名、`notarytool` 公证、`scripts/smoke.mjs` | CI 产出无 Gatekeeper 拦截的公证 Universal DMG，冒烟检查全绿 |

---

## 6. 发布前提（D4 CI Secrets）

D1–D3 本地研发使用 ad-hoc 签名即可推进；D4 正式发布前需在 GitHub Actions 配置：
- `APPLE_CERTIFICATE` / `APPLE_CERTIFICATE_PASSWORD`（Developer ID Application `.p12`）
- `APPLE_ID` / `APPLE_PASSWORD` / `APPLE_TEAM_ID`（或 App Store Connect API Key）
- `TAURI_SIGNING_PRIVATE_KEY` / `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`
