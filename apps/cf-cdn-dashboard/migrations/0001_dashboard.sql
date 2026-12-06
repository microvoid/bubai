-- Cloudflare D1 / SQLite initial schema for @bubai/cf-cdn-dashboard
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
CREATE INDEX IF NOT EXISTS idx_probe_checked_at ON probe_samples (checked_at);
CREATE INDEX IF NOT EXISTS idx_probe_region ON probe_samples (region, checked_at);

CREATE TABLE IF NOT EXISTS tencent_cdn_hourly (
  hour_ts INTEGER PRIMARY KEY,
  domain TEXT NOT NULL,
  flux_bytes INTEGER NOT NULL,
  requests INTEGER NOT NULL,
  hit_flux_bytes INTEGER NOT NULL,
  bandwidth_bps INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tencent_cdn_domain_hour ON tencent_cdn_hourly (domain, hour_ts);

CREATE TABLE IF NOT EXISTS health_events (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  severity TEXT NOT NULL,
  summary TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_health_kind_created ON health_events (kind, created_at);
