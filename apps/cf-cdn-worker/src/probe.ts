import { writeMetric } from './analytics.js';
import { classifyTypeDSignature, constantTimeEqual, DEFAULT_TTL_SEC } from './crypto.js';
import type { ExecutionContextLike, WorkerEnv, WorkerRequest } from './types.js';

const PROBE_BYTES_LEN = 10240;
const PROBE_CACHE_CONTROL = 'public, max-age=86400';
let cachedProbePayload: Uint8Array<ArrayBuffer> | null = null;
let cachedJsProbePayload: Uint8Array<ArrayBuffer> | null = null;

function getProbePayload(isJs: boolean): Uint8Array<ArrayBuffer> {
  if (isJs) {
    if (!cachedJsProbePayload) {
      const header = '/* bubai cdn static probe */\nexport const probe = "ok";\n/* ';
      const footer = ' */\n';
      const padLen = Math.max(0, PROBE_BYTES_LEN - header.length - footer.length);
      const text = `${header}${'a'.repeat(padLen)}${footer}`;
      const encoded = new TextEncoder().encode(text);
      const buf = new ArrayBuffer(encoded.byteLength);
      const view = new Uint8Array(buf);
      view.set(encoded);
      cachedJsProbePayload = view;
    }
    return cachedJsProbePayload;
  }
  if (!cachedProbePayload) {
    cachedProbePayload = new Uint8Array(new ArrayBuffer(PROBE_BYTES_LEN));
    for (let i = 0; i < PROBE_BYTES_LEN; i++) {
      cachedProbePayload[i] = i & 0xff;
    }
  }
  return cachedProbePayload;
}

export function handleProbeRequest(params: {
  request: WorkerRequest;
  url: URL;
  env: WorkerEnv;
  ctx: ExecutionContextLike | undefined;
  corsHeaders: Record<string, string>;
  isTrustedOriginPull: boolean;
  source: 'tc-origin' | 'cf-direct';
  startedAt: number;
}): Response {
  const { request, url, env, ctx, corsHeaders, isTrustedOriginPull, source, startedAt } = params;
  const ttlSec = Math.max(
    60,
    Number.parseInt(env.CDN_SIGN_TTL_SEC || String(DEFAULT_TTL_SEC), 10) || DEFAULT_TTL_SEC,
  );
  const nowSec = Math.floor(Date.now() / 1000);
  const probeToken = request.headers.get('X-Probe-Token');
  const hasProbeToken = Boolean(
    env.PROBE_TOKEN && probeToken && constantTimeEqual(probeToken, env.PROBE_TOKEN),
  );
  const isPublicProbe = env.PUBLIC_PROBE === 'true';
  const sig = classifyTypeDSignature(url, env.CDN_SIGN_KEY, ttlSec, nowSec);

  if (!isPublicProbe && !isTrustedOriginPull && !hasProbeToken && !sig.ok) {
    writeMetric(env, ctx, request, {
      zone: 'probe',
      source,
      cacheStatus: 'BYPASS',
      denyReason: sig.reason,
      pathBucket: '__probe',
      statusCode: 403,
      bytes: 0,
      startedAt,
    });
    return new Response('Forbidden', { status: 403, headers: corsHeaders });
  }

  const isJs = url.pathname.endsWith('.js');
  const contentType = isJs ? 'application/javascript; charset=utf-8' : 'application/octet-stream';
  const etag = isJs ? '"bubai-probe-js-v1"' : '"bubai-probe-bin-v1"';
  const payload = getProbePayload(isJs);
  const rangeHeader = request.headers.get('Range');
  const colo = String(request.cf?.colo || 'LOCAL');

  if (rangeHeader) {
    const match = /^bytes=(\d+)-(\d*)$/.exec(rangeHeader.trim());
    if (match) {
      const start = Number(match[1]);
      const end = match[2] ? Math.min(payload.length - 1, Number(match[2])) : payload.length - 1;
      if (start <= end && start < payload.length) {
        const slice = payload.subarray(start, end + 1);
        const headers = new Headers({
          ...corsHeaders,
          'Content-Type': contentType,
          ETag: etag,
          'Accept-Ranges': 'bytes',
          'Content-Range': `bytes ${start}-${end}/${payload.length}`,
          'Content-Length': String(slice.length),
          'Cache-Control': PROBE_CACHE_CONTROL,
          'X-Worker-Colo': colo,
          'X-Worker-Cache': 'RANGE',
        });
        writeMetric(env, ctx, request, {
          zone: 'probe',
          source,
          cacheStatus: 'RANGE',
          pathBucket: '__probe',
          statusCode: 206,
          bytes: slice.length,
          startedAt,
        });
        return new Response(request.method === 'HEAD' ? null : slice, { status: 206, headers });
      }
    }
  }

  const headers = new Headers({
    ...corsHeaders,
    'Content-Type': contentType,
    ETag: etag,
    'Accept-Ranges': 'bytes',
    'Content-Length': String(payload.length),
    'Cache-Control': PROBE_CACHE_CONTROL,
    'X-Worker-Colo': colo,
    'X-Worker-Cache': 'PROBE',
  });
  writeMetric(env, ctx, request, {
    zone: 'probe',
    source,
    cacheStatus: 'HIT',
    pathBucket: '__probe',
    statusCode: 200,
    bytes: request.method === 'HEAD' ? 0 : payload.length,
    startedAt,
  });
  return new Response(request.method === 'HEAD' ? null : payload, { status: 200, headers });
}
