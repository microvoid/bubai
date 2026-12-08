# BubAI Telemetry — GCP Cloud Logging 成本护栏与 Log Analytics SQL 手册

> **目标**：将 BubAI 全端埋点、错误追踪与服务端日志稳定控制在 **GCP Cloud Logging 免费 50 GiB/月** 额度内，自动触发 Cloud Error Reporting 聚合，并用 Log Analytics 免费 SQL 提供核心观测看板。

---

## 1. Cloud Logging Exclusion Filter（丢弃高噪健康检查与静态探针）

在目标 GCP 项目的 `_Default` Log Router Sink 上添加 Exclusion Filter，丢弃 `/healthz`、`OPTIONS` 预检及静态资源访问噪音：

```bash
export GCP_PROJECT_ID="<your-gcp-project-id>"

gcloud logging sinks update _Default \
  --project="$GCP_PROJECT_ID" \
  --add-exclusion='name=bubai-drop-healthz-and-options,description="Drop /healthz, OPTIONS preflight, and static asset probe noise",filter=(httpRequest.requestUrl:"/healthz" OR httpRequest.requestMethod="OPTIONS" OR jsonPayload.req.url:"/healthz" OR textPayload:"GET /healthz" OR httpRequest.requestUrl=~"\.(png|jpg|jpeg|webp|svg|woff2|ico|css|js)$")'
```

校验已生效的 Exclusion Filter：

```bash
gcloud logging sinks describe _Default --project="$GCP_PROJECT_ID" --format="yaml(exclusions)"
```

---

## 2. 35 GiB / 月写入预算告警（提前在 50 GiB 免费额度 70% 触发）

### 2.1 在 Cloud Monitoring 创建通知通道（Webhook 推 BubAI 运维频道或邮件）

```bash
gcloud beta monitoring channels create \
  --project="$GCP_PROJECT_ID" \
  --display-name="BubAI Telemetry Ops Webhook" \
  --type=webhook_tokenauth \
  --channel-labels="url=https://bubai.app/api/webhooks/<ops-channel-webhook>"
```

### 2.2 创建日志月度摄入量告警策略（35 GiB = 37,580,963,840 bytes）

指标：`logging.googleapis.com/billing/bytes_ingested`（按 30 天滑动窗口或按日 `> 1.2 GiB` 双重保护，推荐同时配置每日 `1.15 GiB` 预警 + 月累计 `35 GiB` 告警）。

保存为 `logging-budget-alert.json` 后执行：

```json
{
  "displayName": "BubAI Cloud Logging Ingestion > 35 GiB / 30d (70% Free Tier)",
  "combiner": "OR",
  "conditions": [
    {
      "displayName": "Daily Cloud Logging bytes_ingested > 1.15 GiB",
      "conditionThreshold": {
        "filter": "metric.type=\"logging.googleapis.com/billing/bytes_ingested\" AND resource.type=\"global\"",
        "aggregations": [
          {
            "alignmentPeriod": "86400s",
            "perSeriesAligner": "ALIGN_SUM",
            "crossSeriesReducer": "REDUCE_SUM"
          }
        ],
        "comparison": "COMPARISON_GT",
        "thresholdValue": 1234803097,
        "duration": "0s",
        "trigger": { "count": 1 }
      }
    },
    {
      "displayName": "30-Day Cumulative Cloud Logging bytes_ingested > 35 GiB",
      "conditionMonitoringQueryLanguage": {
        "query": "fetch global | metric 'logging.googleapis.com/billing/bytes_ingested' | group_by [], [value_bytes_sum: sum(value.bytes_ingested)] | window 30d | condition val() > 37580963840 'By'",
        "duration": "0s",
        "trigger": { "count": 1 }
      }
    }
  ],
  "documentation": {
    "content": "BubAI Cloud Logging 写入量接近 50 GiB 免费额度。请立即检查 `https://telemetry.bubai.app/healthz` 确认 `dailyBytesUsed`、`circuitOpen` 与各端上报频率，必要时下调 `TELEMETRY_DAILY_BYTE_BUDGET`。",
    "mimeType": "text/markdown"
  },
  "enabled": true
}
```

```bash
gcloud alpha monitoring policies create \
  --project="$GCP_PROJECT_ID" \
  --policy-from-file=logging-budget-alert.json
```

> **双层防线**：即便告警延迟，`apps/telemetry` 网关内置 `TELEMETRY_DAILY_BYTE_BUDGET=1288490188`（1.2 GiB/日）软熔断，触发后自动丢弃 `posthog_event` 并保留 `client_error` 与 `diagnostic_index`。

---

## 3. 开启 Log Analytics 与 3 张核心 SQL 看板

先在目标日志桶启用 Log Analytics（免费）并创建只读 BigQuery Link（`bubai_default_logs`）：

```bash
gcloud logging buckets update _Default \
  --project="$GCP_PROJECT_ID" \
  --location=global \
  --enable-analytics

gcloud logging links create bubai_default_logs \
  --bucket=_Default \
  --location=global \
  --project="$GCP_PROJECT_ID"
```

在 **GCP Console → Logging → Log Analytics** 或 **BigQuery** 中直接执行以下 3 条 SQL（已实测 `HTTP 200`，将 `<PROJECT_ID>` 替换为实际 GCP Project ID，Linked Dataset 为 `bubai_default_logs._AllLogs`）：

### SQL 1：近 7 天分端 DAU（PostHog 行为埋点）

```sql
SELECT
  DATE(timestamp, 'Asia/Shanghai') AS day,
  COALESCE(
    JSON_VALUE(json_payload.properties['$lib']),
    JSON_VALUE(labels.service),
    'unknown'
  ) AS app,
  COUNT(DISTINCT JSON_VALUE(json_payload.distinct_id)) AS dau,
  COUNT(*) AS total_events
FROM `<PROJECT_ID>.bubai_default_logs._AllLogs`
WHERE JSON_VALUE(json_payload.stream) = 'posthog_event'
  AND timestamp >= TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 7 DAY)
GROUP BY 1, 2
ORDER BY 1 DESC, 3 DESC;
```

### SQL 2：近 24 小时客户端报错 Top 10（已在线反解为 TS 源码文件与行号）

```sql
SELECT
  JSON_VALUE(json_payload.serviceContext.service) AS app,
  JSON_VALUE(json_payload.serviceContext.version) AS release,
  JSON_VALUE(json_payload.context.reportLocation.filePath) AS source_file,
  CAST(JSON_VALUE(json_payload.context.reportLocation.lineNumber) AS INT64) AS source_line,
  JSON_VALUE(json_payload.context.reportLocation.functionName) AS fn_name,
  COUNT(*) AS occurrences
FROM `<PROJECT_ID>.bubai_default_logs._AllLogs`
WHERE JSON_VALUE(json_payload.stream) = 'client_error'
  AND timestamp >= TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 24 HOUR)
GROUP BY 1, 2, 3, 4, 5
ORDER BY occurrences DESC
LIMIT 10;
```

### SQL 3：按 `bubai.turn_id` 串查单次 Agent 对话全链路时间线

```sql
SELECT
  timestamp,
  severity,
  JSON_VALUE(json_payload.stream) AS stream,
  COALESCE(
    JSON_VALUE(json_payload.serviceContext.service),
    JSON_VALUE(json_payload.properties['$lib']),
    'api'
  ) AS service,
  COALESCE(
    JSON_VALUE(json_payload.event),
    JSON_VALUE(json_payload.message),
    JSON_VALUE(json_payload.ticket_id)
  ) AS summary,
  JSON_VALUE(json_payload.req_id) AS req_id
FROM `<PROJECT_ID>.bubai_default_logs._AllLogs`
WHERE JSON_VALUE(json_payload['bubai.turn_id']) = 'turn_01J...'
ORDER BY timestamp ASC;
```

---

## 4. 可选：> 30 天长期分析留存（零代码 BigQuery Sink）

GCP Cloud Logging 默认保留 30 天。需要跨季度漏斗或留存分析时，只需在 Log Router 添加 BigQuery Sink（BigQuery 免费层含 10 GB 存储 + 1 TB 查询/月）：

```bash
bq mk --project_id="$GCP_PROJECT_ID" --dataset bubai_telemetry_archive

gcloud logging sinks create bubai-posthog-to-bq \
  "bigquery.googleapis.com/projects/$GCP_PROJECT_ID/datasets/bubai_telemetry_archive" \
  --project="$GCP_PROJECT_ID" \
  --log-filter='jsonPayload.stream="posthog_event"' \
  --use-partitioned-tables
```
