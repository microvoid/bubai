import type { ExecutionContextLike, MetricInfo, WorkerEnv, WorkerRequest } from './types.js';

export function writeMetric(
  env: WorkerEnv | undefined,
  ctx: ExecutionContextLike | undefined,
  request: WorkerRequest,
  info: MetricInfo,
): void {
  const analytics = env?.CDN_ANALYTICS;
  if (!analytics || typeof analytics.writeDataPoint !== 'function') return;

  const cf = request.cf ?? {};
  const point = {
    blobs: [
      info.zone,
      info.source,
      info.cacheStatus,
      String(cf.country || 'XX'),
      String(cf.colo || 'UNK'),
      info.denyReason || '',
      info.pathBucket,
    ],
    doubles: [
      info.statusCode,
      info.bytes,
      Math.max(0, Date.now() - info.startedAt),
      1,
    ],
    indexes: [info.source],
  };

  try {
    const res = analytics.writeDataPoint(point);
    if (res && typeof (res as Promise<void>).then === 'function' && ctx?.waitUntil) {
      ctx.waitUntil(res as Promise<void>);
    }
  } catch {
    // Telemetry must never fail a CDN response.
  }
}

export function toPathBucket(key: string): string {
  return key.split('/').filter(Boolean).slice(0, 2).join('/');
}
