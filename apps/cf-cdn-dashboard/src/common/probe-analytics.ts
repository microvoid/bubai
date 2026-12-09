export type ProbeRange = '6h' | '24h' | '7d' | '30d' | 'custom';
export type ProbeScope = 'all' | 'cn' | 'overseas';
export type ProbeBucketOption = 'auto' | '15m' | '30m' | '1h' | '3h' | '6h' | '1d';
export type ProbeGrade = 'good' | 'fair' | 'poor' | 'down';
export type RegionGroup = '中国内地' | '亚太' | '欧美' | '其他';

export const HOUR_MS = 3_600_000;
export const DAY_MS = 24 * HOUR_MS;
export const MAX_PROBE_WINDOW_MS = 90 * DAY_MS;
export const DEFAULT_EXACT_AGGREGATION_THRESHOLD = 12_000;
export const DEFAULT_NODE_HISTORY_LIMIT = 240;
export const MAX_NODE_HISTORY_LIMIT = 500;

export const REGION_GROUP_ORDER: readonly RegionGroup[] = ['中国内地', '亚太', '欧美', '其他'];

const RANGE_DURATIONS_MS: Record<Exclude<ProbeRange, 'custom'>, number> = {
  '6h': 6 * HOUR_MS,
  '24h': 24 * HOUR_MS,
  '7d': 7 * DAY_MS,
  '30d': 30 * DAY_MS,
};

const VALID_RANGES = new Set<string>(['6h', '24h', '7d', '30d', 'custom']);
const VALID_SCOPES = new Set<string>(['all', 'cn', 'overseas']);

const BUCKET_DURATIONS_MS: Record<Exclude<ProbeBucketOption, 'auto'>, number> = {
  '15m': 15 * 60 * 1000,
  '30m': 30 * 60 * 1000,
  '1h': HOUR_MS,
  '3h': 3 * HOUR_MS,
  '6h': 6 * HOUR_MS,
  '1d': DAY_MS,
};

const VALID_BUCKETS = new Set<string>(['auto', '15m', '30m', '1h', '3h', '6h', '1d']);

const APAC_REGIONS = new Set([
  'HK',
  'TW',
  'JP',
  'KR',
  'SG',
  'MY',
  'TH',
  'VN',
  'ID',
  'PH',
  'IN',
  'BD',
  'AU',
  'NZ',
]);

const EU_US_REGIONS = new Set([
  'CA',
  'MX',
  'GB',
  'IE',
  'DE',
  'FR',
  'NL',
  'ES',
  'PT',
  'IT',
  'CH',
  'PL',
  'SE',
  'FI',
  'NO',
  'GR',
  'TR',
  'RU',
]);

const ISO_8601_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(?:Z|([+-])(\d{2}):?(\d{2}))?)?$/i;

export class ProbeQueryError extends Error {
  readonly statusCode: number;

  constructor(message: string, statusCode = 400) {
    super(message);
    this.name = 'ProbeQueryError';
    this.statusCode = statusCode;
  }
}

export interface ParseProbeTimeWindowInput {
  range?: string | null;
  from?: string | number | null;
  to?: string | number | null;
  bucket?: string | null;
  nowMs?: number;
}

export interface ParsedProbeTimeWindow {
  range: ProbeRange;
  fromMs: number;
  toMs: number;
  bucket: ProbeBucketOption;
  bucketMs: number;
}

export interface ParseProbesQueryInput extends ParseProbeTimeWindowInput {
  scope?: string | null;
}

export interface ParsedProbesQuery extends ParsedProbeTimeWindow {
  scope: ProbeScope;
}

export interface ParseNodeHistoryQueryInput {
  region?: string | null;
  city?: string | null;
  isp?: string | null;
  provider?: string | null;
  range?: string | null;
  from?: string | number | null;
  to?: string | number | null;
  limit?: string | number | null;
  nowMs?: number;
}

export interface ParsedNodeHistoryQuery {
  region: string;
  city: string;
  isp: string | null;
  provider: string | null;
  range: ProbeRange;
  fromMs: number;
  toMs: number;
  limit: number;
}

export interface ProbeSampleRecord {
  id: string;
  provider: string;
  targetHost: string;
  region: string;
  city: string;
  isp: string;
  statusCode: number;
  dnsMs: number | null;
  tcpMs: number | null;
  tlsMs: number | null;
  ttfbMs: number;
  totalMs: number;
  cacheStatus: string | null;
  resolvedIp: string | null;
  checkedAt: number;
}

export interface ProbeSampleSqlRow {
  id: string;
  provider: string;
  target_host: string;
  region: string;
  city: string;
  isp: string;
  status_code: number | bigint;
  dns_ms: number | bigint | null;
  tcp_ms: number | bigint | null;
  tls_ms: number | bigint | null;
  ttfb_ms: number | bigint;
  total_ms: number | bigint;
  cache_status: string | null;
  resolved_ip: string | null;
  checked_at: number | bigint;
}

export interface ProbeAvailableWindow {
  minCheckedAt: number | null;
  maxCheckedAt: number | null;
  totalSamples: number;
}

export interface ProbeWindowMeta {
  fromMs: number;
  toMs: number;
  bucketMs: number;
  totalSamples: number;
  okSamples: number;
}

export interface ProbeSummary {
  avgTtfbMs: number | null;
  p50TtfbMs: number | null;
  p95TtfbMs: number | null;
  avgTotalMs: number | null;
  availabilityPct: number | null;
  nodeCount: number;
  sampleCount: number;
}

export interface ProbeNodeSummary {
  id: string;
  targetHost: string;
  region: string;
  city: string;
  isp: string;
  provider: string;
  isChina: boolean;
  statusCode: number;
  ttfbMs: number;
  totalMs: number;
  dnsMs: number | null;
  tcpMs: number | null;
  tlsMs: number | null;
  cacheStatus: string | null;
  resolvedIp: string | null;
  routingLabel: string;
  grade: ProbeGrade;
  checkedAt: number;
  sampleCount: number;
  okCount: number;
  availabilityPct: number | null;
  avgTtfbMs: number | null;
  p95TtfbMs: number | null;
  minTtfbMs: number | null;
  maxTtfbMs: number | null;
  avgTotalMs: number | null;
  avgGrade: ProbeGrade;
}

export interface ProbeRegionAverage {
  group: RegionGroup;
  avgTtfbMs: number | null;
  p50TtfbMs: number | null;
  p95TtfbMs: number | null;
  minTtfbMs: number | null;
  maxTtfbMs: number | null;
  avgTotalMs: number | null;
  sampleCount: number;
  okCount: number;
  availabilityPct: number | null;
}

export interface ProbeTimeseriesGroupStats {
  avgTtfbMs: number | null;
  p95TtfbMs: number | null;
  avgTotalMs: number | null;
  sampleCount: number;
  okCount: number;
}

export interface ProbeTimeseriesPoint {
  bucketTs: number;
  sampleCount: number;
  okCount: number;
  availabilityPct: number | null;
  avgTtfbMs: number | null;
  p95TtfbMs: number | null;
  avgTotalMs: number | null;
  byGroup: Record<string, ProbeTimeseriesGroupStats>;
}

export interface ProbesResponse {
  range: ProbeRange;
  scope: ProbeScope;
  window: ProbeWindowMeta;
  availableWindow: ProbeAvailableWindow;
  summary: ProbeSummary;
  latestByNode: ProbeNodeSummary[];
  regionAverages: ProbeRegionAverage[];
  timeseries: ProbeTimeseriesPoint[];
}

export interface ProbeNodeHistoryStats {
  sampleCount: number;
  okCount: number;
  availabilityPct: number | null;
  avgTtfbMs: number | null;
  p50TtfbMs: number | null;
  p95TtfbMs: number | null;
  minTtfbMs: number | null;
  maxTtfbMs: number | null;
  avgTotalMs: number | null;
}

export interface ProbeNodeHistoryPoint {
  checkedAt: number;
  statusCode: number;
  dnsMs: number | null;
  tcpMs: number | null;
  tlsMs: number | null;
  ttfbMs: number;
  totalMs: number;
  cacheStatus: string | null;
  resolvedIp: string | null;
  grade: ProbeGrade;
}

export interface ProbeNodeHistoryResponse {
  window: {
    fromMs: number;
    toMs: number;
  };
  node: {
    region: string;
    city: string;
    isp: string | null;
    provider: string | null;
  };
  stats: ProbeNodeHistoryStats;
  points: ProbeNodeHistoryPoint[];
}

export interface ProbeSqlExecutor {
  queryAll<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  queryFirst<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T | null>;
}

export interface ProbeQueryExecutionOptions {
  exactThreshold?: number;
  nowMs?: number;
}

function isProvided(value: string | number | null | undefined): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  return true;
}

function daysInUtcMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function parseTimestampMs(raw: string | number, fieldName: string): number {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || !Number.isInteger(raw) || raw <= 0 || !Number.isSafeInteger(raw)) {
      throw new ProbeQueryError(
        `Invalid "${fieldName}" timestamp: expected a finite positive Unix millisecond integer or ISO-8601 string`,
        400,
      );
    }
    return raw;
  }

  if (typeof raw !== 'string') {
    throw new ProbeQueryError(
      `Invalid "${fieldName}" timestamp: expected a Unix millisecond integer or ISO-8601 string`,
      400,
    );
  }

  const trimmed = raw.trim();
  if (!trimmed) {
    throw new ProbeQueryError(`Invalid "${fieldName}" timestamp: value cannot be empty`, 400);
  }

  // Handle numeric-looking strings explicitly to avoid Date.parse quirks on integers/negatives/floats
  if (/^[+-]?\d+(?:\.\d+)?$/.test(trimmed)) {
    if (!/^\d+$/.test(trimmed)) {
      throw new ProbeQueryError(
        `Invalid "${fieldName}" timestamp "${trimmed}": Unix milliseconds must be a positive integer`,
        400,
      );
    }
    const ms = Number(trimmed);
    if (!Number.isFinite(ms) || !Number.isSafeInteger(ms) || ms <= 0) {
      throw new ProbeQueryError(
        `Invalid "${fieldName}" timestamp "${trimmed}": must be a finite positive integer`,
        400,
      );
    }
    return ms;
  }

  const match = ISO_8601_RE.exec(trimmed);
  if (!match) {
    throw new ProbeQueryError(
      `Invalid "${fieldName}" timestamp "${trimmed}": expected Unix milliseconds or ISO-8601 date string`,
      400,
    );
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > daysInUtcMonth(year, month)) {
    throw new ProbeQueryError(
      `Invalid "${fieldName}" date "${trimmed}": calendar date does not exist`,
      400,
    );
  }

  let hour = 0;
  let minute = 0;
  let second = 0;
  let fractionMs = 0;
  if (match[4] !== undefined) {
    hour = Number(match[4]);
    minute = Number(match[5]);
    second = match[6] !== undefined ? Number(match[6]) : 0;
    if (hour > 23 || minute > 59 || second > 59) {
      throw new ProbeQueryError(
        `Invalid "${fieldName}" time "${trimmed}": time component out of range`,
        400,
      );
    }
    if (match[7] !== undefined) {
      fractionMs = Number(match[7].slice(0, 3).padEnd(3, '0'));
    }
  }

  let tzOffsetMs = 0;
  if (match[8] !== undefined) {
    const tzHour = Number(match[9]);
    const tzMinute = Number(match[10]);
    if (tzHour > 23 || tzMinute > 59) {
      throw new ProbeQueryError(
        `Invalid "${fieldName}" timezone offset "${trimmed}": offset out of range`,
        400,
      );
    }
    const sign = match[8] === '+' ? 1 : -1;
    tzOffsetMs = sign * (tzHour * 60 + tzMinute) * 60_000;
  }

  // Compute UTC deterministically from parsed components so timezone-less ISO strings
  // resolve identically on Cloudflare Workers (UTC) and local/NestJS runtimes (any TZ).
  const ms = Date.UTC(year, month - 1, day, hour, minute, second, fractionMs) - tzOffsetMs;
  if (!Number.isFinite(ms) || ms <= 0) {
    throw new ProbeQueryError(
      `Invalid "${fieldName}" timestamp "${trimmed}": must resolve to a positive timestamp`,
      400,
    );
  }
  return ms;
}

export function resolveAutoBucketMs(spanMs: number): number {
  if (spanMs <= 6 * HOUR_MS) return 30 * 60 * 1000;
  if (spanMs <= 48 * HOUR_MS) return HOUR_MS;
  if (spanMs <= 7 * DAY_MS) return 3 * HOUR_MS;
  if (spanMs <= 14 * DAY_MS) return 6 * HOUR_MS;
  return DAY_MS;
}

export function parseProbeTimeWindow(input: ParseProbeTimeWindowInput = {}): ParsedProbeTimeWindow {
  const nowMs = input.nowMs !== undefined ? input.nowMs : Date.now();
  if (!Number.isFinite(nowMs) || nowMs <= 0) {
    throw new ProbeQueryError('Invalid reference timestamp "nowMs"', 400);
  }

  const rawRange = isProvided(input.range) ? String(input.range).trim() : undefined;
  if (rawRange !== undefined && !VALID_RANGES.has(rawRange)) {
    throw new ProbeQueryError(
      `Invalid "range" parameter "${rawRange}": expected one of 6h, 24h, 7d, 30d, custom`,
      400,
    );
  }

  const rawBucket = isProvided(input.bucket) ? String(input.bucket).trim() : 'auto';
  if (!VALID_BUCKETS.has(rawBucket)) {
    throw new ProbeQueryError(
      `Invalid "bucket" parameter "${rawBucket}": expected one of auto, 15m, 30m, 1h, 3h, 6h, 1d`,
      400,
    );
  }
  const bucket = rawBucket as ProbeBucketOption;

  const hasFrom = isProvided(input.from);
  const hasTo = isProvided(input.to);

  let range: ProbeRange;
  let fromMs: number;
  let toMs: number;

  if (hasFrom && hasTo) {
    fromMs = parseTimestampMs(input.from!, 'from');
    toMs = parseTimestampMs(input.to!, 'to');
    if (fromMs >= toMs) {
      throw new ProbeQueryError('Invalid time window: "from" must be earlier than "to"', 400);
    }
    if (toMs - fromMs > MAX_PROBE_WINDOW_MS) {
      throw new ProbeQueryError('Invalid time window: time span cannot exceed 90 days', 400);
    }
    range = 'custom';
  } else if (hasFrom) {
    fromMs = parseTimestampMs(input.from!, 'from');
    toMs = Math.floor(nowMs);
    if (fromMs >= toMs) {
      throw new ProbeQueryError('Invalid time window: "from" must be earlier than current time', 400);
    }
    if (toMs - fromMs > MAX_PROBE_WINDOW_MS) {
      throw new ProbeQueryError('Invalid time window: time span cannot exceed 90 days', 400);
    }
    range = 'custom';
  } else if (hasTo) {
    toMs = parseTimestampMs(input.to!, 'to');
    fromMs = toMs - 24 * HOUR_MS;
    if (fromMs <= 0) {
      throw new ProbeQueryError('Invalid time window: "to" must be greater than 24h after Unix epoch', 400);
    }
    range = 'custom';
  } else {
    const resolved = (rawRange ?? '24h') as ProbeRange;
    if (resolved === 'custom') {
      throw new ProbeQueryError('Invalid time window: range="custom" requires "from" or "to"', 400);
    }
    range = resolved;
    toMs = Math.floor(nowMs);
    fromMs = toMs - RANGE_DURATIONS_MS[resolved];
  }

  const spanMs = toMs - fromMs;
  const bucketMs = bucket === 'auto' ? resolveAutoBucketMs(spanMs) : BUCKET_DURATIONS_MS[bucket];

  return { range, fromMs, toMs, bucket, bucketMs };
}

export function parseProbeScope(rawScope?: string | null): ProbeScope {
  if (!isProvided(rawScope)) return 'all';
  const trimmed = String(rawScope).trim();
  if (!VALID_SCOPES.has(trimmed)) {
    throw new ProbeQueryError(
      `Invalid "scope" parameter "${trimmed}": expected one of all, cn, overseas`,
      400,
    );
  }
  return trimmed as ProbeScope;
}

export function parseProbesQuery(input: ParseProbesQueryInput = {}): ParsedProbesQuery {
  const scope = parseProbeScope(input.scope);
  const window = parseProbeTimeWindow(input);
  return { ...window, scope };
}

export function parseNodeHistoryQuery(input: ParseNodeHistoryQueryInput): ParsedNodeHistoryQuery {
  const region = typeof input.region === 'string' ? input.region.trim() : '';
  if (!region) {
    throw new ProbeQueryError('Query parameter "region" is required', 400);
  }
  const city = typeof input.city === 'string' ? input.city.trim() : '';
  if (!city) {
    throw new ProbeQueryError('Query parameter "city" is required', 400);
  }

  const isp = isProvided(input.isp) ? String(input.isp).trim() : null;
  const provider = isProvided(input.provider) ? String(input.provider).trim() : null;

  let limit = DEFAULT_NODE_HISTORY_LIMIT;
  if (isProvided(input.limit)) {
    const rawLimit = typeof input.limit === 'number' ? String(input.limit) : String(input.limit).trim();
    if (!/^\d+$/.test(rawLimit)) {
      throw new ProbeQueryError(
        `Invalid "limit" parameter "${rawLimit}": expected a positive integer (max ${MAX_NODE_HISTORY_LIMIT})`,
        400,
      );
    }
    const parsed = Number(rawLimit);
    if (!Number.isSafeInteger(parsed) || parsed < 1) {
      throw new ProbeQueryError(
        `Invalid "limit" parameter "${rawLimit}": expected a positive integer (max ${MAX_NODE_HISTORY_LIMIT})`,
        400,
      );
    }
    limit = Math.min(MAX_NODE_HISTORY_LIMIT, parsed);
  }

  const window = parseProbeTimeWindow({
    range: input.range,
    from: input.from,
    to: input.to,
    nowMs: input.nowMs,
  });

  return {
    region,
    city,
    isp,
    provider,
    range: window.range,
    fromMs: window.fromMs,
    toMs: window.toMs,
    limit,
  };
}

export function isChinaRegion(region: string): boolean {
  return region.trim().toUpperCase().startsWith('CN');
}

export function matchesProbeScope(region: string, scope: ProbeScope): boolean {
  if (scope === 'all') return true;
  const cn = isChinaRegion(region);
  return scope === 'cn' ? cn : !cn;
}

export function classifyRegionGroup(region: string): RegionGroup {
  const r = region.trim().toUpperCase();
  if (r.startsWith('CN')) return '中国内地';
  if (APAC_REGIONS.has(r)) return '亚太';
  if (r.startsWith('US') || r.startsWith('EU') || EU_US_REGIONS.has(r)) return '欧美';
  return '其他';
}

export function isProbeOk(statusCode: number): boolean {
  return statusCode >= 200 && statusCode < 400;
}

export function computeProbeGrade(statusCode: number, ttfbMs: number): ProbeGrade {
  if (!isProbeOk(statusCode)) return 'down';
  if (ttfbMs <= 80) return 'good';
  if (ttfbMs <= 220) return 'fair';
  return 'poor';
}

export function computeLatencyGrade(ttfbMs: number | null): ProbeGrade {
  if (ttfbMs === null) return 'down';
  if (ttfbMs <= 80) return 'good';
  if (ttfbMs <= 220) return 'fair';
  return 'poor';
}

export function computeRoutingLabel(
  provider: string,
  region: string,
  cacheStatus: string | null,
): string {
  const isChina = isChinaRegion(region);
  if (provider === 'tencent-cat') return '腾讯云边缘';
  if (isChina) {
    return cacheStatus ? `腾讯云边缘 (${cacheStatus})` : '腾讯云边缘';
  }
  return cacheStatus ? `CF Edge (${cacheStatus})` : 'CF Edge';
}

/**
 * Nearest-rank percentile on a pre-sorted ascending numeric array.
 * For p in (0, 100], rank (1-based) = ceil((p / 100) * n) = floor((n * p + 99) / 100).
 * Matches the SQL window-function calculation exactly.
 */
export function computeNearestRankPercentile(sortedAsc: readonly number[], percentile: number): number | null {
  const n = sortedAsc.length;
  if (n === 0) return null;
  const idx = Math.min(n - 1, Math.max(0, Math.floor((n * percentile + 99) / 100) - 1));
  return Math.round(sortedAsc[idx]!);
}

export function computeAvailabilityPct(okCount: number, sampleCount: number): number | null {
  if (sampleCount <= 0) return null;
  return Number(((okCount / sampleCount) * 100).toFixed(2));
}

export function computeRoundedAvg(sum: number, count: number): number | null {
  if (count <= 0) return null;
  return Math.round(sum / count);
}

export function mapSqlRowToProbeSample(row: ProbeSampleSqlRow): ProbeSampleRecord {
  return {
    id: String(row.id),
    provider: String(row.provider),
    targetHost: String(row.target_host),
    region: String(row.region),
    city: String(row.city),
    isp: String(row.isp),
    statusCode: Number(row.status_code),
    dnsMs: row.dns_ms === null || row.dns_ms === undefined ? null : Number(row.dns_ms),
    tcpMs: row.tcp_ms === null || row.tcp_ms === undefined ? null : Number(row.tcp_ms),
    tlsMs: row.tls_ms === null || row.tls_ms === undefined ? null : Number(row.tls_ms),
    ttfbMs: Number(row.ttfb_ms),
    totalMs: Number(row.total_ms),
    cacheStatus: row.cache_status ?? null,
    resolvedIp: row.resolved_ip ?? null,
    checkedAt: Number(row.checked_at),
  };
}

export function computeAvailableWindowFromSamples(
  samples: readonly Pick<ProbeSampleRecord, 'checkedAt'>[],
): ProbeAvailableWindow {
  if (samples.length === 0) {
    return { minCheckedAt: null, maxCheckedAt: null, totalSamples: 0 };
  }
  let minCheckedAt = samples[0]!.checkedAt;
  let maxCheckedAt = samples[0]!.checkedAt;
  for (let i = 1; i < samples.length; i++) {
    const ts = samples[i]!.checkedAt;
    if (ts < minCheckedAt) minCheckedAt = ts;
    if (ts > maxCheckedAt) maxCheckedAt = ts;
  }
  return {
    minCheckedAt,
    maxCheckedAt,
    totalSamples: samples.length,
  };
}

function compareLatestSample(a: ProbeSampleRecord, b: ProbeSampleRecord): number {
  if (a.checkedAt !== b.checkedAt) return a.checkedAt - b.checkedAt;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function compareNodeSummaryOrder(a: ProbeNodeSummary, b: ProbeNodeSummary): number {
  if (b.checkedAt !== a.checkedAt) return b.checkedAt - a.checkedAt;
  if (a.region !== b.region) return a.region < b.region ? -1 : 1;
  if (a.city !== b.city) return a.city < b.city ? -1 : 1;
  if (a.isp !== b.isp) return a.isp < b.isp ? -1 : 1;
  return a.provider < b.provider ? -1 : a.provider > b.provider ? 1 : 0;
}

export interface AggregateProbeSamplesInput {
  samples: readonly ProbeSampleRecord[];
  range: ProbeRange;
  scope: ProbeScope;
  fromMs: number;
  toMs: number;
  bucketMs: number;
  availableWindow: ProbeAvailableWindow;
}

export function aggregateProbeSamples(input: AggregateProbeSamplesInput): ProbesResponse {
  const { samples, range, scope, fromMs, toMs, bucketMs, availableWindow } = input;

  const filtered: ProbeSampleRecord[] = [];
  for (const s of samples) {
    if (s.checkedAt < fromMs || s.checkedAt > toMs) continue;
    if (!matchesProbeScope(s.region, scope)) continue;
    filtered.push(s);
  }

  let okSamples = 0;
  let okTtfbSum = 0;
  let okTotalSum = 0;
  const allOkTtfbs: number[] = [];

  interface NodeAcc {
    latest: ProbeSampleRecord;
    sampleCount: number;
    okCount: number;
    okTtfbSum: number;
    okTotalSum: number;
    okTtfbs: number[];
    minTtfbMs: number | null;
    maxTtfbMs: number | null;
  }

  interface RegionAcc {
    sampleCount: number;
    okCount: number;
    okTtfbSum: number;
    okTotalSum: number;
    okTtfbs: number[];
    minTtfbMs: number | null;
    maxTtfbMs: number | null;
  }

  interface BucketGroupAcc {
    sampleCount: number;
    okCount: number;
    okTtfbSum: number;
    okTotalSum: number;
    okTtfbs: number[];
  }

  interface BucketAcc {
    bucketTs: number;
    sampleCount: number;
    okCount: number;
    okTtfbSum: number;
    okTotalSum: number;
    okTtfbs: number[];
    byGroup: Map<RegionGroup, BucketGroupAcc>;
  }

  const nodeMap = new Map<string, NodeAcc>();
  const regionMap = new Map<RegionGroup, RegionAcc>();
  const bucketMap = new Map<number, BucketAcc>();

  for (const s of filtered) {
    const ok = isProbeOk(s.statusCode);
    const group = classifyRegionGroup(s.region);
    const bucketTs = Math.floor(s.checkedAt / bucketMs) * bucketMs;

    if (ok) {
      okSamples++;
      okTtfbSum += s.ttfbMs;
      okTotalSum += s.totalMs;
      allOkTtfbs.push(s.ttfbMs);
    }

    // Per-node accumulation
    const nodeKey = `${s.provider}::${s.region}::${s.city}::${s.isp}`;
    let nodeAcc = nodeMap.get(nodeKey);
    if (!nodeAcc) {
      nodeAcc = {
        latest: s,
        sampleCount: 0,
        okCount: 0,
        okTtfbSum: 0,
        okTotalSum: 0,
        okTtfbs: [],
        minTtfbMs: null,
        maxTtfbMs: null,
      };
      nodeMap.set(nodeKey, nodeAcc);
    } else if (compareLatestSample(s, nodeAcc.latest) > 0) {
      nodeAcc.latest = s;
    }
    nodeAcc.sampleCount++;
    if (ok) {
      nodeAcc.okCount++;
      nodeAcc.okTtfbSum += s.ttfbMs;
      nodeAcc.okTotalSum += s.totalMs;
      nodeAcc.okTtfbs.push(s.ttfbMs);
      nodeAcc.minTtfbMs = nodeAcc.minTtfbMs === null ? s.ttfbMs : Math.min(nodeAcc.minTtfbMs, s.ttfbMs);
      nodeAcc.maxTtfbMs = nodeAcc.maxTtfbMs === null ? s.ttfbMs : Math.max(nodeAcc.maxTtfbMs, s.ttfbMs);
    }

    // Per-region accumulation
    let regAcc = regionMap.get(group);
    if (!regAcc) {
      regAcc = {
        sampleCount: 0,
        okCount: 0,
        okTtfbSum: 0,
        okTotalSum: 0,
        okTtfbs: [],
        minTtfbMs: null,
        maxTtfbMs: null,
      };
      regionMap.set(group, regAcc);
    }
    regAcc.sampleCount++;
    if (ok) {
      regAcc.okCount++;
      regAcc.okTtfbSum += s.ttfbMs;
      regAcc.okTotalSum += s.totalMs;
      regAcc.okTtfbs.push(s.ttfbMs);
      regAcc.minTtfbMs = regAcc.minTtfbMs === null ? s.ttfbMs : Math.min(regAcc.minTtfbMs, s.ttfbMs);
      regAcc.maxTtfbMs = regAcc.maxTtfbMs === null ? s.ttfbMs : Math.max(regAcc.maxTtfbMs, s.ttfbMs);
    }

    // Per-bucket accumulation
    let bAcc = bucketMap.get(bucketTs);
    if (!bAcc) {
      bAcc = {
        bucketTs,
        sampleCount: 0,
        okCount: 0,
        okTtfbSum: 0,
        okTotalSum: 0,
        okTtfbs: [],
        byGroup: new Map(),
      };
      bucketMap.set(bucketTs, bAcc);
    }
    bAcc.sampleCount++;
    if (ok) {
      bAcc.okCount++;
      bAcc.okTtfbSum += s.ttfbMs;
      bAcc.okTotalSum += s.totalMs;
      bAcc.okTtfbs.push(s.ttfbMs);
    }

    let bgAcc = bAcc.byGroup.get(group);
    if (!bgAcc) {
      bgAcc = {
        sampleCount: 0,
        okCount: 0,
        okTtfbSum: 0,
        okTotalSum: 0,
        okTtfbs: [],
      };
      bAcc.byGroup.set(group, bgAcc);
    }
    bgAcc.sampleCount++;
    if (ok) {
      bgAcc.okCount++;
      bgAcc.okTtfbSum += s.ttfbMs;
      bgAcc.okTotalSum += s.totalMs;
      bgAcc.okTtfbs.push(s.ttfbMs);
    }
  }

  allOkTtfbs.sort((a, b) => a - b);

  const latestByNode: ProbeNodeSummary[] = [];
  for (const acc of nodeMap.values()) {
    acc.okTtfbs.sort((a, b) => a - b);
    const s = acc.latest;
    const isChina = isChinaRegion(s.region);
    const avgTtfbMs = computeRoundedAvg(acc.okTtfbSum, acc.okCount);
    latestByNode.push({
      id: s.id,
      targetHost: s.targetHost,
      region: s.region,
      city: s.city,
      isp: s.isp,
      provider: s.provider,
      isChina,
      statusCode: s.statusCode,
      ttfbMs: s.ttfbMs,
      totalMs: s.totalMs,
      dnsMs: s.dnsMs,
      tcpMs: s.tcpMs,
      tlsMs: s.tlsMs,
      cacheStatus: s.cacheStatus,
      resolvedIp: s.resolvedIp,
      routingLabel: computeRoutingLabel(s.provider, s.region, s.cacheStatus),
      grade: computeProbeGrade(s.statusCode, s.ttfbMs),
      checkedAt: s.checkedAt,
      sampleCount: acc.sampleCount,
      okCount: acc.okCount,
      availabilityPct: computeAvailabilityPct(acc.okCount, acc.sampleCount),
      avgTtfbMs,
      p95TtfbMs: computeNearestRankPercentile(acc.okTtfbs, 95),
      minTtfbMs: acc.minTtfbMs,
      maxTtfbMs: acc.maxTtfbMs,
      avgTotalMs: computeRoundedAvg(acc.okTotalSum, acc.okCount),
      avgGrade: computeLatencyGrade(avgTtfbMs),
    });
  }
  latestByNode.sort(compareNodeSummaryOrder);

  const regionAverages: ProbeRegionAverage[] = [];
  for (const group of REGION_GROUP_ORDER) {
    const acc = regionMap.get(group);
    if (!acc || acc.sampleCount === 0) continue;
    acc.okTtfbs.sort((a, b) => a - b);
    regionAverages.push({
      group,
      avgTtfbMs: computeRoundedAvg(acc.okTtfbSum, acc.okCount),
      p50TtfbMs: computeNearestRankPercentile(acc.okTtfbs, 50),
      p95TtfbMs: computeNearestRankPercentile(acc.okTtfbs, 95),
      minTtfbMs: acc.minTtfbMs,
      maxTtfbMs: acc.maxTtfbMs,
      avgTotalMs: computeRoundedAvg(acc.okTotalSum, acc.okCount),
      sampleCount: acc.sampleCount,
      okCount: acc.okCount,
      availabilityPct: computeAvailabilityPct(acc.okCount, acc.sampleCount),
    });
  }

  const timeseries: ProbeTimeseriesPoint[] = [...bucketMap.values()]
    .sort((a, b) => a.bucketTs - b.bucketTs)
    .map((bAcc) => {
      bAcc.okTtfbs.sort((a, b) => a - b);
      const byGroup: Record<string, ProbeTimeseriesGroupStats> = {};
      for (const group of REGION_GROUP_ORDER) {
        const bg = bAcc.byGroup.get(group);
        if (!bg || bg.sampleCount === 0) continue;
        bg.okTtfbs.sort((a, b) => a - b);
        byGroup[group] = {
          avgTtfbMs: computeRoundedAvg(bg.okTtfbSum, bg.okCount),
          p95TtfbMs: computeNearestRankPercentile(bg.okTtfbs, 95),
          avgTotalMs: computeRoundedAvg(bg.okTotalSum, bg.okCount),
          sampleCount: bg.sampleCount,
          okCount: bg.okCount,
        };
      }
      return {
        bucketTs: bAcc.bucketTs,
        sampleCount: bAcc.sampleCount,
        okCount: bAcc.okCount,
        availabilityPct: computeAvailabilityPct(bAcc.okCount, bAcc.sampleCount),
        avgTtfbMs: computeRoundedAvg(bAcc.okTtfbSum, bAcc.okCount),
        p95TtfbMs: computeNearestRankPercentile(bAcc.okTtfbs, 95),
        avgTotalMs: computeRoundedAvg(bAcc.okTotalSum, bAcc.okCount),
        byGroup,
      };
    });

  return {
    range,
    scope,
    window: {
      fromMs,
      toMs,
      bucketMs,
      totalSamples: filtered.length,
      okSamples,
    },
    availableWindow,
    summary: {
      avgTtfbMs: computeRoundedAvg(okTtfbSum, okSamples),
      p50TtfbMs: computeNearestRankPercentile(allOkTtfbs, 50),
      p95TtfbMs: computeNearestRankPercentile(allOkTtfbs, 95),
      avgTotalMs: computeRoundedAvg(okTotalSum, okSamples),
      availabilityPct: computeAvailabilityPct(okSamples, filtered.length),
      nodeCount: latestByNode.length,
      sampleCount: filtered.length,
    },
    latestByNode,
    regionAverages,
    timeseries,
  };
}

/**
 * Uniform peak-preserving downsampling for sorted (checkedAt ASC) node history points.
 * Always preserves first point, last point, and the highest-TTFB peak within each uniform interior slice.
 */
export function downsampleNodeHistoryPoints<
  T extends Pick<ProbeSampleRecord, 'ttfbMs' | 'totalMs'>,
>(sortedAsc: readonly T[], limit: number): T[] {
  const n = sortedAsc.length;
  if (n <= limit) return [...sortedAsc];
  if (limit <= 1) return n > 0 ? [sortedAsc[n - 1]!] : [];
  if (limit === 2) return [sortedAsc[0]!, sortedAsc[n - 1]!];

  const middleSlots = limit - 2;
  const interiorCount = n - 2;
  const bestIdx = new Array<number>(middleSlots).fill(-1);

  for (let i = 0; i < interiorCount; i++) {
    const idx = i + 1;
    const slot = Math.floor((i * middleSlots) / interiorCount);
    const curBest = bestIdx[slot]!;
    if (curBest === -1) {
      bestIdx[slot] = idx;
    } else {
      const candidate = sortedAsc[idx]!;
      const existing = sortedAsc[curBest]!;
      if (
        candidate.ttfbMs > existing.ttfbMs ||
        (candidate.ttfbMs === existing.ttfbMs && candidate.totalMs > existing.totalMs)
      ) {
        bestIdx[slot] = idx;
      }
    }
  }

  const out: T[] = [sortedAsc[0]!];
  for (const idx of bestIdx) {
    if (idx !== -1) out.push(sortedAsc[idx]!);
  }
  out.push(sortedAsc[n - 1]!);
  return out;
}

export function mapSampleToNodeHistoryPoint(s: ProbeSampleRecord): ProbeNodeHistoryPoint {
  return {
    checkedAt: s.checkedAt,
    statusCode: s.statusCode,
    dnsMs: s.dnsMs,
    tcpMs: s.tcpMs,
    tlsMs: s.tlsMs,
    ttfbMs: s.ttfbMs,
    totalMs: s.totalMs,
    cacheStatus: s.cacheStatus,
    resolvedIp: s.resolvedIp,
    grade: computeProbeGrade(s.statusCode, s.ttfbMs),
  };
}

export interface AggregateNodeHistoryInput {
  samples: readonly ProbeSampleRecord[];
  query: ParsedNodeHistoryQuery;
}

export function aggregateNodeHistory(input: AggregateNodeHistoryInput): ProbeNodeHistoryResponse {
  const { samples, query } = input;
  const matching = samples
    .filter((s) => {
      if (s.checkedAt < query.fromMs || s.checkedAt > query.toMs) return false;
      if (s.region !== query.region || s.city !== query.city) return false;
      if (query.isp !== null && s.isp !== query.isp) return false;
      if (query.provider !== null && s.provider !== query.provider) return false;
      return true;
    })
    .sort((a, b) => (a.checkedAt !== b.checkedAt ? a.checkedAt - b.checkedAt : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  let okCount = 0;
  let okTtfbSum = 0;
  let okTotalSum = 0;
  let minTtfbMs: number | null = null;
  let maxTtfbMs: number | null = null;
  const okTtfbs: number[] = [];
  const uniqueIsps = new Set<string>();
  const uniqueProviders = new Set<string>();

  for (const s of matching) {
    uniqueIsps.add(s.isp);
    uniqueProviders.add(s.provider);
    if (isProbeOk(s.statusCode)) {
      okCount++;
      okTtfbSum += s.ttfbMs;
      okTotalSum += s.totalMs;
      okTtfbs.push(s.ttfbMs);
      minTtfbMs = minTtfbMs === null ? s.ttfbMs : Math.min(minTtfbMs, s.ttfbMs);
      maxTtfbMs = maxTtfbMs === null ? s.ttfbMs : Math.max(maxTtfbMs, s.ttfbMs);
    }
  }

  okTtfbs.sort((a, b) => a - b);

  const sampled = downsampleNodeHistoryPoints(matching, query.limit);

  return {
    window: {
      fromMs: query.fromMs,
      toMs: query.toMs,
    },
    node: {
      region: query.region,
      city: query.city,
      isp: query.isp ?? (uniqueIsps.size === 1 ? [...uniqueIsps][0]! : null),
      provider: query.provider ?? (uniqueProviders.size === 1 ? [...uniqueProviders][0]! : null),
    },
    stats: {
      sampleCount: matching.length,
      okCount,
      availabilityPct: computeAvailabilityPct(okCount, matching.length),
      avgTtfbMs: computeRoundedAvg(okTtfbSum, okCount),
      p50TtfbMs: computeNearestRankPercentile(okTtfbs, 50),
      p95TtfbMs: computeNearestRankPercentile(okTtfbs, 95),
      minTtfbMs,
      maxTtfbMs,
      avgTotalMs: computeRoundedAvg(okTotalSum, okCount),
    },
    points: sampled.map(mapSampleToNodeHistoryPoint),
  };
}

// ---------------------------------------------------------------------------
// Shared SQL query execution (used identically by Cloudflare Worker D1 & NestJS)
// ---------------------------------------------------------------------------

const SQL_REGION_GROUP_EXPR = `CASE
  WHEN UPPER(TRIM(region)) LIKE 'CN%' THEN '中国内地'
  WHEN UPPER(TRIM(region)) IN ('HK','TW','JP','KR','SG','MY','TH','VN','ID','PH','IN','BD','AU','NZ') THEN '亚太'
  WHEN UPPER(TRIM(region)) LIKE 'US%' OR UPPER(TRIM(region)) LIKE 'EU%' OR UPPER(TRIM(region)) IN ('CA','MX','GB','IE','DE','FR','NL','ES','PT','IT','CH','PL','SE','FI','NO','GR','TR','RU') THEN '欧美'
  ELSE '其他'
END`;

const SQL_OK_PREDICATE = 'status_code >= 200 AND status_code < 400';

function buildScopeWhereClause(scope: ProbeScope): string {
  if (scope === 'cn') return ` AND UPPER(TRIM(region)) LIKE 'CN%'`;
  if (scope === 'overseas') return ` AND NOT (UPPER(TRIM(region)) LIKE 'CN%')`;
  return '';
}

function toNullableNumber(val: number | bigint | string | null | undefined): number | null {
  if (val === null || val === undefined) return null;
  const num = Number(val);
  return Number.isFinite(num) ? num : null;
}

export async function queryAvailableWindowFromSql(
  executor: ProbeSqlExecutor,
): Promise<ProbeAvailableWindow> {
  const row = await executor.queryFirst<{
    min_checked_at: number | bigint | null;
    max_checked_at: number | bigint | null;
    total_samples: number | bigint | null;
  }>(
    `SELECT MIN(checked_at) AS min_checked_at, MAX(checked_at) AS max_checked_at, COUNT(*) AS total_samples FROM probe_samples`,
  );
  const totalSamples = Number(row?.total_samples ?? 0);
  if (totalSamples === 0) {
    return { minCheckedAt: null, maxCheckedAt: null, totalSamples: 0 };
  }
  return {
    minCheckedAt: toNullableNumber(row?.min_checked_at),
    maxCheckedAt: toNullableNumber(row?.max_checked_at),
    totalSamples,
  };
}

export async function queryProbesViaSqlAggregation(
  executor: ProbeSqlExecutor,
  query: ParsedProbesQuery,
  availableWindow: ProbeAvailableWindow,
): Promise<ProbesResponse> {
  const scopeWhere = buildScopeWhereClause(query.scope);
  const rangeParams = [query.fromMs, query.toMs];
  const bucketParams = [query.bucketMs, query.bucketMs, query.fromMs, query.toMs];

  const [summaryRow, regionRows, nodeRows, bucketRows, bucketGroupRows] = await Promise.all([
    executor.queryFirst<{
      sample_count: number | bigint;
      ok_count: number | bigint;
      ok_ttfb_sum: number | bigint | null;
      ok_total_sum: number | bigint | null;
      p50_ttfb_ms: number | bigint | null;
      p95_ttfb_ms: number | bigint | null;
    }>(
      `WITH base AS (
         SELECT status_code, ttfb_ms, total_ms
         FROM probe_samples
         WHERE checked_at >= ? AND checked_at <= ?${scopeWhere}
       ),
       agg AS (
         SELECT
           COUNT(*) AS sample_count,
           SUM(CASE WHEN ${SQL_OK_PREDICATE} THEN 1 ELSE 0 END) AS ok_count,
           SUM(CASE WHEN ${SQL_OK_PREDICATE} THEN ttfb_ms ELSE 0 END) AS ok_ttfb_sum,
           SUM(CASE WHEN ${SQL_OK_PREDICATE} THEN total_ms ELSE 0 END) AS ok_total_sum
         FROM base
       ),
       ok_ranked AS (
         SELECT
           ttfb_ms,
           ROW_NUMBER() OVER (ORDER BY ttfb_ms ASC) AS rn,
           COUNT(*) OVER () AS ok_cnt
         FROM base
         WHERE ${SQL_OK_PREDICATE}
       ),
       pct AS (
         SELECT
           MAX(CASE WHEN rn = (ok_cnt * 50 + 99) / 100 THEN ttfb_ms END) AS p50_ttfb_ms,
           MAX(CASE WHEN rn = (ok_cnt * 95 + 99) / 100 THEN ttfb_ms END) AS p95_ttfb_ms
         FROM ok_ranked
       )
       SELECT
         agg.sample_count,
         agg.ok_count,
         agg.ok_ttfb_sum,
         agg.ok_total_sum,
         pct.p50_ttfb_ms,
         pct.p95_ttfb_ms
       FROM agg
       LEFT JOIN pct ON 1 = 1`,
      rangeParams,
    ),
    executor.queryAll<{
      region_group: RegionGroup;
      sample_count: number | bigint;
      ok_count: number | bigint;
      ok_ttfb_sum: number | bigint | null;
      ok_total_sum: number | bigint | null;
      min_ttfb_ms: number | bigint | null;
      max_ttfb_ms: number | bigint | null;
      p50_ttfb_ms: number | bigint | null;
      p95_ttfb_ms: number | bigint | null;
    }>(
      `WITH base AS (
         SELECT ${SQL_REGION_GROUP_EXPR} AS region_group, status_code, ttfb_ms, total_ms
         FROM probe_samples
         WHERE checked_at >= ? AND checked_at <= ?${scopeWhere}
       ),
       agg AS (
         SELECT
           region_group,
           COUNT(*) AS sample_count,
           SUM(CASE WHEN ${SQL_OK_PREDICATE} THEN 1 ELSE 0 END) AS ok_count,
           SUM(CASE WHEN ${SQL_OK_PREDICATE} THEN ttfb_ms ELSE 0 END) AS ok_ttfb_sum,
           SUM(CASE WHEN ${SQL_OK_PREDICATE} THEN total_ms ELSE 0 END) AS ok_total_sum,
           MIN(CASE WHEN ${SQL_OK_PREDICATE} THEN ttfb_ms END) AS min_ttfb_ms,
           MAX(CASE WHEN ${SQL_OK_PREDICATE} THEN ttfb_ms END) AS max_ttfb_ms
         FROM base
         GROUP BY region_group
       ),
       ok_ranked AS (
         SELECT
           region_group,
           ttfb_ms,
           ROW_NUMBER() OVER (PARTITION BY region_group ORDER BY ttfb_ms ASC) AS rn,
           COUNT(*) OVER (PARTITION BY region_group) AS ok_cnt
         FROM base
         WHERE ${SQL_OK_PREDICATE}
       ),
       pct AS (
         SELECT
           region_group,
           MAX(CASE WHEN rn = (ok_cnt * 50 + 99) / 100 THEN ttfb_ms END) AS p50_ttfb_ms,
           MAX(CASE WHEN rn = (ok_cnt * 95 + 99) / 100 THEN ttfb_ms END) AS p95_ttfb_ms
         FROM ok_ranked
         GROUP BY region_group
       )
       SELECT
         agg.region_group,
         agg.sample_count,
         agg.ok_count,
         agg.ok_ttfb_sum,
         agg.ok_total_sum,
         agg.min_ttfb_ms,
         agg.max_ttfb_ms,
         pct.p50_ttfb_ms,
         pct.p95_ttfb_ms
       FROM agg
       LEFT JOIN pct ON pct.region_group = agg.region_group`,
      rangeParams,
    ),
    executor.queryAll<
      ProbeSampleSqlRow & {
        sample_count: number | bigint;
        ok_count: number | bigint;
        ok_ttfb_sum: number | bigint | null;
        ok_total_sum: number | bigint | null;
        min_ttfb_ms: number | bigint | null;
        max_ttfb_ms: number | bigint | null;
        p95_ttfb_ms: number | bigint | null;
      }
    >(
      `WITH base AS (
         SELECT
           id, provider, target_host, region, city, isp,
           status_code, dns_ms, tcp_ms, tls_ms, ttfb_ms, total_ms,
           cache_status, resolved_ip, checked_at
         FROM probe_samples
         WHERE checked_at >= ? AND checked_at <= ?${scopeWhere}
       ),
       latest AS (
         SELECT
           id, provider, target_host, region, city, isp,
           status_code, dns_ms, tcp_ms, tls_ms, ttfb_ms, total_ms,
           cache_status, resolved_ip, checked_at,
           ROW_NUMBER() OVER (
             PARTITION BY provider, region, city, isp
             ORDER BY checked_at DESC, id DESC
           ) AS rn
         FROM base
       ),
       agg AS (
         SELECT
           provider, region, city, isp,
           COUNT(*) AS sample_count,
           SUM(CASE WHEN ${SQL_OK_PREDICATE} THEN 1 ELSE 0 END) AS ok_count,
           SUM(CASE WHEN ${SQL_OK_PREDICATE} THEN ttfb_ms ELSE 0 END) AS ok_ttfb_sum,
           SUM(CASE WHEN ${SQL_OK_PREDICATE} THEN total_ms ELSE 0 END) AS ok_total_sum,
           MIN(CASE WHEN ${SQL_OK_PREDICATE} THEN ttfb_ms END) AS min_ttfb_ms,
           MAX(CASE WHEN ${SQL_OK_PREDICATE} THEN ttfb_ms END) AS max_ttfb_ms
         FROM base
         GROUP BY provider, region, city, isp
       ),
       ok_ranked AS (
         SELECT
           provider, region, city, isp,
           ttfb_ms,
           ROW_NUMBER() OVER (PARTITION BY provider, region, city, isp ORDER BY ttfb_ms ASC) AS rn,
           COUNT(*) OVER (PARTITION BY provider, region, city, isp) AS ok_cnt
         FROM base
         WHERE ${SQL_OK_PREDICATE}
       ),
       pct AS (
         SELECT
           provider, region, city, isp,
           MAX(CASE WHEN rn = (ok_cnt * 95 + 99) / 100 THEN ttfb_ms END) AS p95_ttfb_ms
         FROM ok_ranked
         GROUP BY provider, region, city, isp
       )
       SELECT
         l.id, l.provider, l.target_host, l.region, l.city, l.isp,
         l.status_code, l.dns_ms, l.tcp_ms, l.tls_ms, l.ttfb_ms, l.total_ms,
         l.cache_status, l.resolved_ip, l.checked_at,
         a.sample_count, a.ok_count, a.ok_ttfb_sum, a.ok_total_sum,
         a.min_ttfb_ms, a.max_ttfb_ms,
         p.p95_ttfb_ms
       FROM latest l
       JOIN agg a
         ON a.provider = l.provider AND a.region = l.region AND a.city = l.city AND a.isp = l.isp
       LEFT JOIN pct p
         ON p.provider = l.provider AND p.region = l.region AND p.city = l.city AND p.isp = l.isp
       WHERE l.rn = 1
       ORDER BY l.checked_at DESC, l.region ASC, l.city ASC, l.isp ASC, l.provider ASC`,
      rangeParams,
    ),
    executor.queryAll<{
      bucket_ts: number | bigint;
      sample_count: number | bigint;
      ok_count: number | bigint;
      ok_ttfb_sum: number | bigint | null;
      ok_total_sum: number | bigint | null;
      p95_ttfb_ms: number | bigint | null;
    }>(
      `WITH base AS (
         SELECT
           (CAST(checked_at AS INTEGER) / CAST(? AS INTEGER)) * CAST(? AS INTEGER) AS bucket_ts,
           status_code,
           ttfb_ms,
           total_ms
         FROM probe_samples
         WHERE checked_at >= ? AND checked_at <= ?${scopeWhere}
       ),
       agg AS (
         SELECT
           bucket_ts,
           COUNT(*) AS sample_count,
           SUM(CASE WHEN ${SQL_OK_PREDICATE} THEN 1 ELSE 0 END) AS ok_count,
           SUM(CASE WHEN ${SQL_OK_PREDICATE} THEN ttfb_ms ELSE 0 END) AS ok_ttfb_sum,
           SUM(CASE WHEN ${SQL_OK_PREDICATE} THEN total_ms ELSE 0 END) AS ok_total_sum
         FROM base
         GROUP BY bucket_ts
       ),
       ok_ranked AS (
         SELECT
           bucket_ts,
           ttfb_ms,
           ROW_NUMBER() OVER (PARTITION BY bucket_ts ORDER BY ttfb_ms ASC) AS rn,
           COUNT(*) OVER (PARTITION BY bucket_ts) AS ok_cnt
         FROM base
         WHERE ${SQL_OK_PREDICATE}
       ),
       pct AS (
         SELECT
           bucket_ts,
           MAX(CASE WHEN rn = (ok_cnt * 95 + 99) / 100 THEN ttfb_ms END) AS p95_ttfb_ms
         FROM ok_ranked
         GROUP BY bucket_ts
       )
       SELECT
         a.bucket_ts,
         a.sample_count,
         a.ok_count,
         a.ok_ttfb_sum,
         a.ok_total_sum,
         p.p95_ttfb_ms
       FROM agg a
       LEFT JOIN pct p ON p.bucket_ts = a.bucket_ts
       ORDER BY a.bucket_ts ASC`,
      bucketParams,
    ),
    executor.queryAll<{
      bucket_ts: number | bigint;
      region_group: RegionGroup;
      sample_count: number | bigint;
      ok_count: number | bigint;
      ok_ttfb_sum: number | bigint | null;
      ok_total_sum: number | bigint | null;
      p95_ttfb_ms: number | bigint | null;
    }>(
      `WITH base AS (
         SELECT
           (CAST(checked_at AS INTEGER) / CAST(? AS INTEGER)) * CAST(? AS INTEGER) AS bucket_ts,
           ${SQL_REGION_GROUP_EXPR} AS region_group,
           status_code,
           ttfb_ms,
           total_ms
         FROM probe_samples
         WHERE checked_at >= ? AND checked_at <= ?${scopeWhere}
       ),
       agg AS (
         SELECT
           bucket_ts,
           region_group,
           COUNT(*) AS sample_count,
           SUM(CASE WHEN ${SQL_OK_PREDICATE} THEN 1 ELSE 0 END) AS ok_count,
           SUM(CASE WHEN ${SQL_OK_PREDICATE} THEN ttfb_ms ELSE 0 END) AS ok_ttfb_sum,
           SUM(CASE WHEN ${SQL_OK_PREDICATE} THEN total_ms ELSE 0 END) AS ok_total_sum
         FROM base
         GROUP BY bucket_ts, region_group
       ),
       ok_ranked AS (
         SELECT
           bucket_ts,
           region_group,
           ttfb_ms,
           ROW_NUMBER() OVER (PARTITION BY bucket_ts, region_group ORDER BY ttfb_ms ASC) AS rn,
           COUNT(*) OVER (PARTITION BY bucket_ts, region_group) AS ok_cnt
         FROM base
         WHERE ${SQL_OK_PREDICATE}
       ),
       pct AS (
         SELECT
           bucket_ts,
           region_group,
           MAX(CASE WHEN rn = (ok_cnt * 95 + 99) / 100 THEN ttfb_ms END) AS p95_ttfb_ms
         FROM ok_ranked
         GROUP BY bucket_ts, region_group
       )
       SELECT
         a.bucket_ts,
         a.region_group,
         a.sample_count,
         a.ok_count,
         a.ok_ttfb_sum,
         a.ok_total_sum,
         p.p95_ttfb_ms
       FROM agg a
       LEFT JOIN pct p ON p.bucket_ts = a.bucket_ts AND p.region_group = a.region_group
       ORDER BY a.bucket_ts ASC`,
      bucketParams,
    ),
  ]);

  const totalSamples = Number(summaryRow?.sample_count ?? 0);
  const okSamples = Number(summaryRow?.ok_count ?? 0);
  const okTtfbSum = Number(summaryRow?.ok_ttfb_sum ?? 0);
  const okTotalSum = Number(summaryRow?.ok_total_sum ?? 0);

  const latestByNode: ProbeNodeSummary[] = nodeRows
    .map((r) => {
      const base = mapSqlRowToProbeSample(r);
      const sampleCount = Number(r.sample_count);
      const okCount = Number(r.ok_count);
      const avgTtfbMs = computeRoundedAvg(Number(r.ok_ttfb_sum ?? 0), okCount);
      const p95 = toNullableNumber(r.p95_ttfb_ms);
      return {
        id: base.id,
        targetHost: base.targetHost,
        region: base.region,
        city: base.city,
        isp: base.isp,
        provider: base.provider,
        isChina: isChinaRegion(base.region),
        statusCode: base.statusCode,
        ttfbMs: base.ttfbMs,
        totalMs: base.totalMs,
        dnsMs: base.dnsMs,
        tcpMs: base.tcpMs,
        tlsMs: base.tlsMs,
        cacheStatus: base.cacheStatus,
        resolvedIp: base.resolvedIp,
        routingLabel: computeRoutingLabel(base.provider, base.region, base.cacheStatus),
        grade: computeProbeGrade(base.statusCode, base.ttfbMs),
        checkedAt: base.checkedAt,
        sampleCount,
        okCount,
        availabilityPct: computeAvailabilityPct(okCount, sampleCount),
        avgTtfbMs,
        p95TtfbMs: p95 === null ? null : Math.round(p95),
        minTtfbMs: toNullableNumber(r.min_ttfb_ms),
        maxTtfbMs: toNullableNumber(r.max_ttfb_ms),
        avgTotalMs: computeRoundedAvg(Number(r.ok_total_sum ?? 0), okCount),
        avgGrade: computeLatencyGrade(avgTtfbMs),
      };
    })
    .sort(compareNodeSummaryOrder);

  const regionByGroup = new Map<RegionGroup, ProbeRegionAverage>();
  for (const r of regionRows) {
    const sampleCount = Number(r.sample_count);
    const okCount = Number(r.ok_count);
    const p50 = toNullableNumber(r.p50_ttfb_ms);
    const p95 = toNullableNumber(r.p95_ttfb_ms);
    regionByGroup.set(r.region_group, {
      group: r.region_group,
      avgTtfbMs: computeRoundedAvg(Number(r.ok_ttfb_sum ?? 0), okCount),
      p50TtfbMs: p50 === null ? null : Math.round(p50),
      p95TtfbMs: p95 === null ? null : Math.round(p95),
      minTtfbMs: toNullableNumber(r.min_ttfb_ms),
      maxTtfbMs: toNullableNumber(r.max_ttfb_ms),
      avgTotalMs: computeRoundedAvg(Number(r.ok_total_sum ?? 0), okCount),
      sampleCount,
      okCount,
      availabilityPct: computeAvailabilityPct(okCount, sampleCount),
    });
  }

  const regionAverages: ProbeRegionAverage[] = [];
  for (const group of REGION_GROUP_ORDER) {
    const entry = regionByGroup.get(group);
    if (entry && entry.sampleCount > 0) regionAverages.push(entry);
  }

  const bucketGroupMap = new Map<number, Map<RegionGroup, ProbeTimeseriesGroupStats>>();
  for (const r of bucketGroupRows) {
    const bTs = Number(r.bucket_ts);
    let gMap = bucketGroupMap.get(bTs);
    if (!gMap) {
      gMap = new Map();
      bucketGroupMap.set(bTs, gMap);
    }
    const sampleCount = Number(r.sample_count);
    const okCount = Number(r.ok_count);
    const p95 = toNullableNumber(r.p95_ttfb_ms);
    gMap.set(r.region_group, {
      avgTtfbMs: computeRoundedAvg(Number(r.ok_ttfb_sum ?? 0), okCount),
      p95TtfbMs: p95 === null ? null : Math.round(p95),
      avgTotalMs: computeRoundedAvg(Number(r.ok_total_sum ?? 0), okCount),
      sampleCount,
      okCount,
    });
  }

  const timeseries: ProbeTimeseriesPoint[] = bucketRows.map((r) => {
    const bucketTs = Number(r.bucket_ts);
    const sampleCount = Number(r.sample_count);
    const okCount = Number(r.ok_count);
    const p95 = toNullableNumber(r.p95_ttfb_ms);
    const gMap = bucketGroupMap.get(bucketTs);
    const byGroup: Record<string, ProbeTimeseriesGroupStats> = {};
    if (gMap) {
      for (const group of REGION_GROUP_ORDER) {
        const entry = gMap.get(group);
        if (entry && entry.sampleCount > 0) byGroup[group] = entry;
      }
    }
    return {
      bucketTs,
      sampleCount,
      okCount,
      availabilityPct: computeAvailabilityPct(okCount, sampleCount),
      avgTtfbMs: computeRoundedAvg(Number(r.ok_ttfb_sum ?? 0), okCount),
      p95TtfbMs: p95 === null ? null : Math.round(p95),
      avgTotalMs: computeRoundedAvg(Number(r.ok_total_sum ?? 0), okCount),
      byGroup,
    };
  });

  const p50 = toNullableNumber(summaryRow?.p50_ttfb_ms);
  const p95 = toNullableNumber(summaryRow?.p95_ttfb_ms);

  return {
    range: query.range,
    scope: query.scope,
    window: {
      fromMs: query.fromMs,
      toMs: query.toMs,
      bucketMs: query.bucketMs,
      totalSamples,
      okSamples,
    },
    availableWindow,
    summary: {
      avgTtfbMs: computeRoundedAvg(okTtfbSum, okSamples),
      p50TtfbMs: p50 === null ? null : Math.round(p50),
      p95TtfbMs: p95 === null ? null : Math.round(p95),
      avgTotalMs: computeRoundedAvg(okTotalSum, okSamples),
      availabilityPct: computeAvailabilityPct(okSamples, totalSamples),
      nodeCount: latestByNode.length,
      sampleCount: totalSamples,
    },
    latestByNode,
    regionAverages,
    timeseries,
  };
}

export async function queryProbesFromSql(
  executor: ProbeSqlExecutor,
  query: ParsedProbesQuery,
  options: ProbeQueryExecutionOptions = {},
): Promise<ProbesResponse> {
  const exactThreshold = options.exactThreshold ?? DEFAULT_EXACT_AGGREGATION_THRESHOLD;
  const scopeWhere = buildScopeWhereClause(query.scope);

  const [availableWindow, countRow] = await Promise.all([
    queryAvailableWindowFromSql(executor),
    executor.queryFirst<{ cnt: number | bigint }>(
      `SELECT COUNT(*) AS cnt FROM probe_samples WHERE checked_at >= ? AND checked_at <= ?${scopeWhere}`,
      [query.fromMs, query.toMs],
    ),
  ]);

  const count = Number(countRow?.cnt ?? 0);
  if (count === 0) {
    return aggregateProbeSamples({
      samples: [],
      range: query.range,
      scope: query.scope,
      fromMs: query.fromMs,
      toMs: query.toMs,
      bucketMs: query.bucketMs,
      availableWindow,
    });
  }

  if (count <= exactThreshold) {
    const rows = await executor.queryAll<ProbeSampleSqlRow>(
      `SELECT
         id, provider, target_host, region, city, isp,
         status_code, dns_ms, tcp_ms, tls_ms, ttfb_ms, total_ms,
         cache_status, resolved_ip, checked_at
       FROM probe_samples
       WHERE checked_at >= ? AND checked_at <= ?${scopeWhere}
       ORDER BY checked_at DESC, id DESC`,
      [query.fromMs, query.toMs],
    );
    return aggregateProbeSamples({
      samples: rows.map(mapSqlRowToProbeSample),
      range: query.range,
      scope: query.scope,
      fromMs: query.fromMs,
      toMs: query.toMs,
      bucketMs: query.bucketMs,
      availableWindow,
    });
  }

  return queryProbesViaSqlAggregation(executor, query, availableWindow);
}

export async function queryNodeHistoryFromSql(
  executor: ProbeSqlExecutor,
  query: ParsedNodeHistoryQuery,
  options: ProbeQueryExecutionOptions = {},
): Promise<ProbeNodeHistoryResponse> {
  const exactThreshold = options.exactThreshold ?? DEFAULT_EXACT_AGGREGATION_THRESHOLD;
  const whereParts = ['checked_at >= ?', 'checked_at <= ?', 'region = ?', 'city = ?'];
  const params: unknown[] = [query.fromMs, query.toMs, query.region, query.city];
  if (query.isp !== null) {
    whereParts.push('isp = ?');
    params.push(query.isp);
  }
  if (query.provider !== null) {
    whereParts.push('provider = ?');
    params.push(query.provider);
  }
  const whereSql = whereParts.join(' AND ');

  const countRow = await executor.queryFirst<{ cnt: number | bigint }>(
    `SELECT COUNT(*) AS cnt FROM probe_samples WHERE ${whereSql}`,
    params,
  );
  const count = Number(countRow?.cnt ?? 0);

  if (count === 0) {
    return aggregateNodeHistory({ samples: [], query });
  }

  if (count <= exactThreshold) {
    const rows = await executor.queryAll<ProbeSampleSqlRow>(
      `SELECT
         id, provider, target_host, region, city, isp,
         status_code, dns_ms, tcp_ms, tls_ms, ttfb_ms, total_ms,
         cache_status, resolved_ip, checked_at
       FROM probe_samples
       WHERE ${whereSql}
       ORDER BY checked_at ASC, id ASC`,
      params,
    );
    return aggregateNodeHistory({
      samples: rows.map(mapSqlRowToProbeSample),
      query,
    });
  }

  // Large history fallback: SQL stats + SQL uniform peak-preserving downsampling
  const limit = query.limit;
  const [statsRow, distinctMetaRow, pointRows] = await Promise.all([
    executor.queryFirst<{
      sample_count: number | bigint;
      ok_count: number | bigint;
      ok_ttfb_sum: number | bigint | null;
      ok_total_sum: number | bigint | null;
      min_ttfb_ms: number | bigint | null;
      max_ttfb_ms: number | bigint | null;
      p50_ttfb_ms: number | bigint | null;
      p95_ttfb_ms: number | bigint | null;
    }>(
      `WITH base AS (
         SELECT status_code, ttfb_ms, total_ms
         FROM probe_samples
         WHERE ${whereSql}
       ),
       agg AS (
         SELECT
           COUNT(*) AS sample_count,
           SUM(CASE WHEN ${SQL_OK_PREDICATE} THEN 1 ELSE 0 END) AS ok_count,
           SUM(CASE WHEN ${SQL_OK_PREDICATE} THEN ttfb_ms ELSE 0 END) AS ok_ttfb_sum,
           SUM(CASE WHEN ${SQL_OK_PREDICATE} THEN total_ms ELSE 0 END) AS ok_total_sum,
           MIN(CASE WHEN ${SQL_OK_PREDICATE} THEN ttfb_ms END) AS min_ttfb_ms,
           MAX(CASE WHEN ${SQL_OK_PREDICATE} THEN ttfb_ms END) AS max_ttfb_ms
         FROM base
       ),
       ok_ranked AS (
         SELECT
           ttfb_ms,
           ROW_NUMBER() OVER (ORDER BY ttfb_ms ASC) AS rn,
           COUNT(*) OVER () AS ok_cnt
         FROM base
         WHERE ${SQL_OK_PREDICATE}
       ),
       pct AS (
         SELECT
           MAX(CASE WHEN rn = (ok_cnt * 50 + 99) / 100 THEN ttfb_ms END) AS p50_ttfb_ms,
           MAX(CASE WHEN rn = (ok_cnt * 95 + 99) / 100 THEN ttfb_ms END) AS p95_ttfb_ms
         FROM ok_ranked
       )
       SELECT
         agg.sample_count, agg.ok_count, agg.ok_ttfb_sum, agg.ok_total_sum,
         agg.min_ttfb_ms, agg.max_ttfb_ms, pct.p50_ttfb_ms, pct.p95_ttfb_ms
       FROM agg
       LEFT JOIN pct ON 1 = 1`,
      params,
    ),
    executor.queryFirst<{
      isp_cnt: number | bigint;
      isp_val: string | null;
      provider_cnt: number | bigint;
      provider_val: string | null;
    }>(
      `SELECT
         COUNT(DISTINCT isp) AS isp_cnt,
         MIN(isp) AS isp_val,
         COUNT(DISTINCT provider) AS provider_cnt,
         MIN(provider) AS provider_val
       FROM probe_samples
       WHERE ${whereSql}`,
      params,
    ),
    count <= limit
      ? executor.queryAll<ProbeSampleSqlRow>(
          `SELECT
             id, provider, target_host, region, city, isp,
             status_code, dns_ms, tcp_ms, tls_ms, ttfb_ms, total_ms,
             cache_status, resolved_ip, checked_at
           FROM probe_samples
           WHERE ${whereSql}
           ORDER BY checked_at ASC, id ASC`,
          params,
        )
      : limit <= 1
        ? executor.queryAll<ProbeSampleSqlRow>(
            `SELECT
               id, provider, target_host, region, city, isp,
               status_code, dns_ms, tcp_ms, tls_ms, ttfb_ms, total_ms,
               cache_status, resolved_ip, checked_at
             FROM probe_samples
             WHERE ${whereSql}
             ORDER BY checked_at DESC, id DESC
             LIMIT 1`,
            params,
          )
        : limit === 2
          ? executor.queryAll<ProbeSampleSqlRow>(
              `WITH ordered AS (
                 SELECT
                   id, provider, target_host, region, city, isp,
                   status_code, dns_ms, tcp_ms, tls_ms, ttfb_ms, total_ms,
                   cache_status, resolved_ip, checked_at,
                   ROW_NUMBER() OVER (ORDER BY checked_at ASC, id ASC) AS rn,
                   COUNT(*) OVER () AS total_cnt
                 FROM probe_samples
                 WHERE ${whereSql}
               )
               SELECT
                 id, provider, target_host, region, city, isp,
                 status_code, dns_ms, tcp_ms, tls_ms, ttfb_ms, total_ms,
                 cache_status, resolved_ip, checked_at
               FROM ordered
               WHERE rn = 1 OR rn = total_cnt
               ORDER BY rn ASC`,
              params,
            )
          : executor.queryAll<ProbeSampleSqlRow>(
              `WITH ordered AS (
                 SELECT
                   id, provider, target_host, region, city, isp,
                   status_code, dns_ms, tcp_ms, tls_ms, ttfb_ms, total_ms,
                   cache_status, resolved_ip, checked_at,
                   ROW_NUMBER() OVER (ORDER BY checked_at ASC, id ASC) AS rn,
                   COUNT(*) OVER () AS total_cnt
                 FROM probe_samples
                 WHERE ${whereSql}
               ),
               sliced AS (
                 SELECT
                   *,
                   CASE
                     WHEN rn = 1 THEN 0
                     WHEN rn = total_cnt THEN CAST(? AS INTEGER) - 1
                     ELSE 1 + ((rn - 2) * (CAST(? AS INTEGER) - 2)) / (total_cnt - 2)
                   END AS slice_idx
                 FROM ordered
               ),
               picked AS (
                 SELECT
                   *,
                   ROW_NUMBER() OVER (
                     PARTITION BY slice_idx
                     ORDER BY ttfb_ms DESC, total_ms DESC, rn ASC
                   ) AS slice_rn
                 FROM sliced
               )
               SELECT
                 id, provider, target_host, region, city, isp,
                 status_code, dns_ms, tcp_ms, tls_ms, ttfb_ms, total_ms,
                 cache_status, resolved_ip, checked_at
               FROM picked
               WHERE slice_rn = 1
               ORDER BY rn ASC`,
              [...params, limit, limit],
            ),
  ]);

  const sampleCount = Number(statsRow?.sample_count ?? 0);
  const okCount = Number(statsRow?.ok_count ?? 0);
  const p50 = toNullableNumber(statsRow?.p50_ttfb_ms);
  const p95 = toNullableNumber(statsRow?.p95_ttfb_ms);

  return {
    window: {
      fromMs: query.fromMs,
      toMs: query.toMs,
    },
    node: {
      region: query.region,
      city: query.city,
      isp:
        query.isp ??
        (Number(distinctMetaRow?.isp_cnt ?? 0) === 1 ? (distinctMetaRow?.isp_val ?? null) : null),
      provider:
        query.provider ??
        (Number(distinctMetaRow?.provider_cnt ?? 0) === 1
          ? (distinctMetaRow?.provider_val ?? null)
          : null),
    },
    stats: {
      sampleCount,
      okCount,
      availabilityPct: computeAvailabilityPct(okCount, sampleCount),
      avgTtfbMs: computeRoundedAvg(Number(statsRow?.ok_ttfb_sum ?? 0), okCount),
      p50TtfbMs: p50 === null ? null : Math.round(p50),
      p95TtfbMs: p95 === null ? null : Math.round(p95),
      minTtfbMs: toNullableNumber(statsRow?.min_ttfb_ms),
      maxTtfbMs: toNullableNumber(statsRow?.max_ttfb_ms),
      avgTotalMs: computeRoundedAvg(Number(statsRow?.ok_total_sum ?? 0), okCount),
    },
    points: pointRows.map((r) => mapSampleToNodeHistoryPoint(mapSqlRowToProbeSample(r))),
  };
}
