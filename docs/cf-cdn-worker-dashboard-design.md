# CF CDN Worker 可观测性 Dashboard 与全球拨测设计方案

> 基于 [apps/cf-cdn-worker](../apps/cf-cdn-worker/src/worker.ts) 的**零额外服务器、极简只读**监控面板方案。  
> 坚持「**配置靠 Agent Skill，观测靠只读 Dashboard**」原则：不做重型 SaaS 配置后台，只解决双 CDN 上线后最关键的 3 件事——**流量与费用可控、全球/国内速度可视、盗链与配置异常可自检**。

---

## 1. 拨测选型：腾讯云有拨测吗？

**有，而且强烈推荐作为国内主力拨测源！**

| 拨测源 | 覆盖优势 | 接入成本 | 推荐角色 |
| --- | --- | --- | --- |
| **腾讯云云拨测（CAT）** | 国内 31 省市 **电信 / 联通 / 移动** 真实运营商节点 + 部分海外节点；提供 DNS / TCP / TLS / TTFB / 下载总耗时分段指标 | **与腾讯云 CDN 共用同一套 `TENCENT_SECRET_ID` / `TENCENT_SECRET_KEY`**（同 TC3-HMAC-SHA256 签名协议），无需新增云账号 | **国内主力（推荐）** |
| **Globalping** | 全球 500+ 开源探针（美西/美东/欧洲/新加坡/东京/香港等） | **完全免费、无需注册 API Key**，HTTP API 直接发起即时拨测 | **海外主力 + 开源零配置默认** |
| **阿里云云监控（站点监控）** | 国内运营商节点丰富 | 需额外维护一套阿里云 AK/SK | **可选 Provider**（预留适配器） |

### 统一 Provider 抽象
拨测层采用统一的 `ProbeResult` 数据模型，Dashboard 不耦合任何云厂商：

```ts
interface ProbeSample {
  id: string;
  provider: 'globalping' | 'tencent-cat' | 'aliyun-cms';
  targetHost: string;          // 如 cdn.marktion.cn
  region: string;              // CN-East / CN-North / CN-South / US-West / EU-Central / SG / JP
  city: string;                // 上海 / 北京 / 广州 / 洛杉矶 / 法兰克福 / 新加坡
  isp: string;                 // 电信 / 联通 / 移动 / Cloudflare / AWS ...
  statusCode: number;
  dnsMs: number | null;
  tcpMs: number | null;
  tlsMs: number | null;
  ttfbMs: number;
  totalMs: number;
  cacheStatus: string | null;  // HIT / MISS / UNKNOWN（从 X-Cache-Lookup / CF-Cache-Status 解析）
  resolvedIp: string | null;   // 用于验证 GeoDNS 是否正确分流到境内腾讯云 / 境外 CF
  checkedAt: number;           // Unix ms
}
```

---

## 2. 总体架构（零额外服务器，全部托管在 Cloudflare）

```mermaid
flowchart TB
    subgraph Edge["apps/cf-cdn-worker (同一 Worker)"]
        Traffic["GET /* 文件请求\n(Public / Type D 验签 / R2)"]
        ProbeEP["GET /__probe\n(受控 10KB 拨测探针)"]
        Cron["Cron Trigger\n(每 15 分钟)"]
        AdminAPI["GET /__dashboard/api/*\n(Token / CF Access 鉴权)"]
        AdminUI["GET /__dashboard\n(单页只读 HTML/JS)"]
    end

    subgraph CFStorage["Cloudflare 原生存储（免费额度内）"]
        AE[("Workers Analytics Engine\n1000 万点/月免费\n存每次请求埋点")]
        D1[("Cloudflare D1 (SQLite)\n存拨测历史 / 腾讯云汇总 / 告警记录")]
    end

    subgraph External["外部数据源（按需启用）"]
        GP["Globalping API\n(海外免费探针)"]
        TC_CAT["腾讯云 CAT 云拨测\n(国内电信/联通/移动)"]
        TC_CDN["腾讯云 CDN API\n(DescribeCdnData 国内边缘 HIT 流量)"]
        WH["Webhook 告警\n(BubAI 频道 / 飞书 / Telegram)"]
    end

    Traffic -->|"ctx.waitUntil 零延迟异步写"| AE
    Cron -->|"1. 发起海外即时拨测"| GP
    Cron -->|"2. 拉取国内拨测指标"| TC_CAT
    Cron -->|"3. 拉取国内边缘流量与命中率"| TC_CDN
    Cron -->|"写入聚合快照"| D1
    Cron -->|"超流量/高 403/节点异常"| WH

    GP -.->|"请求签名探针 URL"| ProbeEP
    TC_CAT -.->|"请求签名/专用探针 URL"| ProbeEP

    AdminUI --> AdminAPI
    AdminAPI --> AE
    AdminAPI --> D1
```

### 为什么需要同时收「CF Analytics Engine + 腾讯云 CDN API」？
- **CF Worker** 只能观测到「海外直连流量」+「腾讯云回源 MISS 流量」，**看不到腾讯云边缘 HIT 命中的国内流量**。
- 定时拉取一次 **腾讯云 CDN `DescribeCdnData`**（与腾讯云 CAT 共用同一组 AK/SK），才能把「国内边缘流量 + 海外边缘流量」合并在一张面板里，并做**国内流量超额告警（防刷欠费）**。

---

## 3. 数据存储与路由设计

### 3.1 Workers Analytics Engine 埋点字段（`env.CDN_ANALYTICS`）
在 `worker.js` 中通过 `ctx.waitUntil` 异步写入，不增加任何请求延迟：
- `blobs`：
  1. `zone`: `public` | `signed` | `probe` | `denied`
  2. `source`: `tc-origin`（含有效 `X-Origin-Secret`）| `cf-direct`
  3. `cacheStatus`: `HIT` | `MISS` | `RANGE` | `HEAD` | `BYPASS`
  4. `country`: `request.cf?.country || 'XX'`
  5. `colo`: `request.cf?.colo || 'UNK'`
  6. `denyReason`: `''` | `missing_sign` | `bad_format` | `expired` | `invalid_sign` | `empty_path` | `path_traversal` | `bad_prefix`
  7. `pathBucket`: 前两段路径（如 `bubai/organization`、`bubai/user`、`bubai/public`，避免高基数）
- `doubles`：
  1. `statusCode`
  2. `bytes`（响应字节数）
  3. `latencyMs`（Worker 处理耗时）
  4. `count`（固定 `1`）
- `indexes`：`[source]`

### 3.2 D1 表结构（极简 3 张表）
```sql
-- 1. 全球 & 国内拨测样本（保留 30 天）
CREATE TABLE IF NOT EXISTS probe_samples (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  target_host TEXT NOT NULL,
  region TEXT NOT NULL,
  city TEXT NOT NULL,
  isp TEXT NOT NULL,
  status_code INTEGER NOT NULL,
  dns_ms INTEGER,
  tcp_ms INTEGER,
  tls_ms INTEGER,
  ttfb_ms INTEGER NOT NULL,
  total_ms INTEGER NOT NULL,
  cache_status TEXT,
  resolved_ip TEXT,
  checked_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_probe_checked_at ON probe_samples(checked_at DESC);
CREATE INDEX IF NOT EXISTS idx_probe_region ON probe_samples(region, checked_at DESC);

-- 2. 腾讯云 CDN 边缘用量小时快照（补齐国内 HIT 流量与成本估算）
CREATE TABLE IF NOT EXISTS tencent_cdn_hourly (
  hour_ts INTEGER PRIMARY KEY,     -- 整点 Unix 秒
  domain TEXT NOT NULL,
  flux_bytes INTEGER NOT NULL,     -- 边缘总流量（字节）
  requests INTEGER NOT NULL,
  hit_flux_bytes INTEGER NOT NULL, -- 缓存命中流量
  bandwidth_bps INTEGER NOT NULL,  -- 峰值带宽
  updated_at INTEGER NOT NULL
);

-- 3. 告警与一键体检历史
CREATE TABLE IF NOT EXISTS health_events (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,              -- 'verify' | 'alert_flux' | 'alert_403' | 'alert_probe'
  severity TEXT NOT NULL,          -- 'ok' | 'warn' | 'error'
  summary TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
```

### 3.3 Worker 新增路由（默认关闭，配置 `DASHBOARD_TOKEN` 才启用）
| 路由 | 鉴权方式 | 用途 |
| --- | --- | --- |
| `GET /__probe` | 需携带 Type D 签名或 `X-Probe-Token` | 返回固定 10KB 二进制测试负载 + `X-Worker-Colo` / `X-Cache-Status` 头，供 Globalping / 腾讯云 CAT 拨测 |
| `GET /__dashboard` | Bearer Token / Cookie（或前置 Cloudflare Access） | 返回极简只读单页 Dashboard（零外部构建依赖或打包为单文件资产） |
| `GET /__dashboard/api/overview?range=24h\|7d\|30d` | 同上 | 返回合并后的 KPI、境内外流量趋势、缓存命中率、费用估算 |
| `GET /__dashboard/api/probes?range=24h\|7d` | 同上 | 返回各区域/运营商拨测延迟矩阵与分时曲线 |
| `GET /__dashboard/api/security?range=24h\|7d` | 同上 | 返回 403 原因分布、异常峰值、Top Path Bucket |
| `POST /__dashboard/api/verify` | 同上 | 实时执行 6 项协议与安全体检，返回红绿灯结果 |
| `POST /__dashboard/api/probe-now` | 同上 | 手动触发一次 Globalping 即时全球拨测并入库 |

---

## 4. 界面线框图（Wireframe）

设计原则：**一屏总览、信息高密度但克制、只读观测为主、仅保留「时间范围切换 / 立即拨测 / 一键体检」3 个轻动作**，不出现任何云厂商表单配置界面。

```text
+======================================================================================+
|  ● BubAI Edge CDN   cdn.marktion.cn                    [ 24h | 7d | 30d ]  [↻ 刷新]  |
|  状态: 境内外双线路正常  ·  最近拨测: 3 分钟前                   [▶ 一键体检 Verify] |
+======================================================================================+

+--------------------+ +--------------------+ +--------------------+ +------------------+
| 今日总流量         | | 综合缓存命中率     | | 403 盗链拦截       | | 本月预估费用     |
| 18.4 GB            | | 96.8 %             | | 142 次             | | ¥ 12.60          |
| 境内 11.2G (腾讯)  | | 境内 98.1%         | | 缺签名 118 · 过期24| | R2 $0 · CF $0    |
| 境外  7.2G (CF)    | | 境外 94.6%         | | 异常率 0.08% (正常)| | 腾讯阈值 100GB   |
+--------------------+ +--------------------+ +--------------------+ +------------------+

+--------------------------------------------------+ +----------------------------------+
| 流量与回源趋势 (境内外合并)                      | | 线路与安全摘要                   |
|  GB                                              | |                                  |
|  2.0 |      ▄▄       ▄▄▄                         | | 境内外流量占比                   |
|  1.5 |    ▄████▄   ▄█████▄     ▄▄                | | ████████████░░░░░  61% 中国内地  |
|  1.0 |  ▄████████▄█████████▄ ▄████▄              | | ██████░░░░░░░░░░░  39% 海外 CF   |
|  0.5 |██████████████████████████████             | |                                  |
|  0.0 +----+----+----+----+----+----+             | | 回源效率 (腾讯云 -> R2 Worker)   |
|      00:00   06:00   12:00   18:00               | | 回源率: 1.9%  · 平均回源: 148ms  |
|  ■ 腾讯云边缘(境内)  ■ CF边缘(境外)  · 回源MISS  | |                                  |
|                                                  | | 403 拦截构成                     |
|                                                  | | • 缺少签名   118 (83%)           |
|                                                  | | • 签名过期    19 (13%)           |
|                                                  | | • 签名篡改     5 (4%)            |
+--------------------------------------------------+ +----------------------------------+

+--------------------------------------------------------------------------------------+
| 全球 & 国内分运营商访问速度 (10KB 探针 TTFB / 总耗时)      [全部 | 仅国内 | 仅海外]  [⚡ 立即拨测] |
+--------------------------------------------------------------------------------------+
| 区域 / 节点         | 运营商 / 来源      | 分流校验       | TTFB   | 总耗时 | 状态 |
|---------------------+--------------------+----------------+--------+--------+------|
| 🇨🇳 上海 · 华东     | 电信 (腾讯云 CAT)  | ✓ 腾讯云边缘   |  24 ms |  38 ms | ● 优 |
| 🇨🇳 北京 · 华北     | 联通 (腾讯云 CAT)  | ✓ 腾讯云边缘   |  31 ms |  49 ms | ● 优 |
| 🇨🇳 广州 · 华南     | 移动 (腾讯云 CAT)  | ✓ 腾讯云边缘   |  28 ms |  44 ms | ● 优 |
| 🇭🇰 香港            | Globalping         | ✓ CF HKG       |  35 ms |  52 ms | ● 优 |
| 🇸🇬 新加坡          | Globalping         | ✓ CF SIN       |  42 ms |  66 ms | ● 优 |
| 🇯🇵 东京            | Globalping         | ✓ CF NRT       |  48 ms |  71 ms | ● 优 |
| 🇺🇸 美西 (洛杉矶)   | Globalping         | ✓ CF LAX       |  39 ms |  61 ms | ● 优 |
| 🇩🇪 法兰克福        | Globalping         | ✓ CF FRA       |  44 ms |  68 ms | ● 优 |
+--------------------------------------------------------------------------------------+
| 趋势图:  [国内均值 28ms ──────]   [亚太均值 41ms ──────]   [欧美均值 42ms ──────]    |
+--------------------------------------------------------------------------------------+

+--------------------------------------------------------------------------------------+
| 一键协议体检 (Verify)                                     上次运行: 2026-12-06 15:20 |
+--------------------------------------------------------------------------------------+
| [✓] 未签名直访拦截 (403)    [✓] 签名篡改拦截 (403)       [✓] 过期签名拦截 (403)      |
| [✓] 合法签名命中 (200)      [✓] Range 拖动 (206)         [✓] CORS 跨域头完整         |
+--------------------------------------------------------------------------------------+
```

> **交互说明**：
> - 移动端/窄屏下自动折叠为单列卡片，表格保留「节点 / 分流 / TTFB / 状态」4 列。
> - 未配置腾讯云凭证时，国内卡片与 CAT 行自动显示「未接入腾讯云 API（点此查看 Agent Skill 接入指引）」，海外与 CF 数据照常展示（保持渐进增强）。

---

## 5. 实现清单（Implementation Checklist）

### Phase 1：Worker 埋点 + 拨测探针 + 免费海外拨测 + MVP Dashboard
- [ ] **1.1 Worker 绑定与配置**（`apps/cf-cdn-worker/wrangler.toml`）
  - 新增 `[[analytics_engine_datasets]]`（binding: `CDN_ANALYTICS`）
  - 新增 `[[d1_databases]]`（binding: `CDN_DB`）与 `migrations/0001_dashboard.sql`
  - 新增 `[triggers] crons = ["*/15 * * * *"]`
  - 新增可选 Secret/Var：`DASHBOARD_TOKEN`、`PROBE_TOKEN`、`CDN_PUBLIC_DOMAIN`（如 `cdn.marktion.cn`）
- [ ] **1.2 Analytics Engine 埋点**（`apps/cf-cdn-worker/src/worker.js` + `src/analytics.js`）
  - 区分 `denyReason`（`missing_sign` / `bad_format` / `expired` / `invalid_sign` / `empty_path` / `path_traversal` / `bad_prefix`）
  - 所有响应路径通过 `ctx.waitUntil` 异步写入 `CDN_ANALYTICS`，确保主链路 0 额外延迟
- [ ] **1.3 受控拨测探针路由**（`GET /__probe`）
  - 返回确定性 10KB 负载 + `X-Worker-Colo` / `X-Probe-Region` / `Cache-Control: public, max-age=60`
  - 校验 Type D 签名或 `X-Probe-Token`（避免被滥用）
- [ ] **1.4 Globalping 拨测 Provider**（`apps/cf-cdn-worker/src/probes/globalping.js`）
  - Cron 定时发起香港/新加坡/东京/美西/法兰克福（及国内可用节点）HTTP 拨测，写入 D1 `probe_samples`
  - 自动清理超过 30 天的旧样本
- [ ] **1.5 Dashboard API + 体检 Verify**（`apps/cf-cdn-worker/src/dashboard-api.js`）
  - 实现 `/__dashboard/api/overview`、`/probes`、`/security`、`POST /verify`、`POST /probe-now`
  - Token 鉴权（支持 Cookie / `Authorization: Bearer`），未配置 `DASHBOARD_TOKEN` 时 `/__dashboard*` 直接 404
- [ ] **1.6 极简只读 Dashboard 页面**（`apps/cf-cdn-worker/src/dashboard-ui.js`）
  - 按上方线框图实现暗/亮自适应单页 UI（纯原生 HTML/CSS/SVG 图表，零前端打包依赖，体积 < 25KB）
- [ ] **1.7 单元测试**（`apps/cf-cdn-worker/test/`）
  - 覆盖埋点字段准确性、`/__probe` 鉴权、`/verify` 6 项检查、Dashboard Token 隔离

### Phase 2：腾讯云统一接入（CDN 用量 + 云拨测 CAT，共用一套 AK/SK）
- [ ] **2.1 轻量 TC3-HMAC-SHA256 签名客户端**（`apps/cf-cdn-worker/src/providers/tencent-tc3.js`）
  - 使用 Web Crypto `crypto.subtle` 实现，零 npm 依赖，原生兼容 Cloudflare Worker
- [ ] **2.2 腾讯云 CDN 边缘流量同步**（`apps/cf-cdn-worker/src/providers/tencent-cdn.js`）
  - Cron 每小时调用 `cdn.tencentcloudapi.com` `DescribeCdnData`（拉取 `flux` / `request` / `bandwidth` / `hitFlux`），写入 D1 `tencent_cdn_hourly`
  - Dashboard 总览合并腾讯云国内边缘流量 + CF 海外流量，并计算预估费用
- [ ] **2.3 腾讯云云拨测（CAT）Provider**（`apps/cf-cdn-worker/src/providers/tencent-cat.js`）
  - 对接 `cat.tencentcloudapi.com` `DescribeProbeMetricData`（或 `DescribeDetailedSingleTaskData`），拉取国内华东/华北/华南 × 电信/联通/移动的 DNS/TCP/TLS/TTFB/可用率，写入 D1 `probe_samples`
  - 校验回包 IP/Header，标记是否命中腾讯云边缘（验证 GeoDNS 分流）
- [ ] **2.4 可选阿里云拨测适配器**（`apps/cf-cdn-worker/src/providers/aliyun-cms.js`）
  - 预留接口，供使用阿里云账号的自托管用户按需启用

### Phase 3：防刷告警 + 开源 Agent Skill 化
- [ ] **3.1 异常告警推送**（`apps/cf-cdn-worker/src/alerts.js`）
  - 支持 `ALERT_WEBHOOK_URL`（BubAI 频道 / 飞书 / Telegram）：触发条件包含「单日国内流量超阈值」「15 分钟内 403 突增」「某区域拨测连续 2 次失败」
- [ ] **3.2 独立开源抽离与 `SKILL.md`**
  - 将 `signer` + `worker` + `dashboard` + `verify` + `SKILL.md` 整理为可直接 `npx skills add` 的独立开源仓库
