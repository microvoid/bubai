export interface R2RangeInfo {
  offset?: number;
  length?: number;
}

export interface R2ObjectLike {
  size: number;
  httpEtag?: string;
  body?: ReadableStream | Uint8Array | string | null;
  range?: R2RangeInfo;
  writeHttpMetadata?: (headers: Headers) => void;
}

export interface R2BucketLike {
  get(key: string, options?: { range?: Headers }): Promise<R2ObjectLike | null>;
  head(key: string): Promise<R2ObjectLike | null>;
}

export interface AnalyticsEnginePoint {
  blobs?: string[];
  doubles?: number[];
  indexes?: string[];
}

export interface AnalyticsEngineDatasetLike {
  writeDataPoint(point: AnalyticsEnginePoint): void | Promise<void>;
}

export interface ExecutionContextLike {
  waitUntil?: (promise: Promise<unknown>) => void;
}

export interface WorkerRequest extends Request {
  cf?: {
    country?: string;
    colo?: string;
  };
}

export interface WorkerEnv {
  R2_BUCKET: R2BucketLike;
  CDN_SIGN_KEY?: string;
  ORIGIN_SECRET?: string;
  CDN_SIGN_TTL_SEC?: string;
  PUBLIC_PREFIXES?: string;
  SIGNED_PREFIXES?: string;
  ORIGIN_HOSTNAMES?: string;
  PROBE_TOKEN?: string;
  PUBLIC_PROBE?: string;
  CDN_ANALYTICS?: AnalyticsEngineDatasetLike;
}

export type SignatureDenyReason =
  | ''
  | 'missing_key'
  | 'missing_sign'
  | 'bad_format'
  | 'expired'
  | 'invalid_sign'
  | 'empty_path'
  | 'path_traversal'
  | 'bad_prefix';

export interface MetricInfo {
  zone: 'public' | 'signed' | 'probe' | 'denied';
  source: 'tc-origin' | 'cf-direct';
  cacheStatus: 'HIT' | 'MISS' | 'RANGE' | 'HEAD' | 'BYPASS';
  denyReason?: SignatureDenyReason;
  pathBucket: string;
  statusCode: number;
  bytes: number;
  startedAt: number;
}
