const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8');

const TICKET_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CLOUD_LOGGING_SCOPE = 'https://www.googleapis.com/auth/logging.write';
const CLOUD_PLATFORM_SCOPE = 'https://www.googleapis.com/auth/cloud-platform';
const DEFAULT_GOOGLE_TOKEN_URI = 'https://oauth2.googleapis.com/token';
const DEFAULT_GCP_STS_TOKEN_URI = 'https://sts.googleapis.com/v1/token';
const DEFAULT_GCP_IAM_CREDENTIALS_BASE_URL = 'https://iamcredentials.googleapis.com';
const DEFAULT_WIF_SUBJECT = 'bubai-telemetry-worker';
const DEFAULT_WIF_KEY_ID = 'cf-worker-v1';
const WIF_OIDC_JWT_LIFETIME_SEC = 300;
const WIF_SA_TOKEN_LIFETIME_SEC = 3600;
const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;

interface CachedGcpToken {
  accessToken: string;
  expiresAtMs: number;
}

const gcpTokenCache = new Map<string, CachedGcpToken>();

export class PayloadTooLargeError extends Error {
  readonly limitBytes: number;

  constructor(limitBytes: number) {
    super(`Payload exceeds maximum allowed size of ${limitBytes} bytes`);
    this.name = 'PayloadTooLargeError';
    this.limitBytes = limitBytes;
  }
}

export class InvalidEncodingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidEncodingError';
  }
}

export function utf8Encode(input: string): Uint8Array {
  return textEncoder.encode(input);
}

export function utf8Decode(bytes: Uint8Array): string {
  return textDecoder.decode(bytes);
}

export function utf8ByteLength(input: string): number {
  return textEncoder.encode(input).byteLength;
}

export function concatUint8Arrays(chunks: Uint8Array[], totalLength?: number): Uint8Array {
  const len = totalLength ?? chunks.reduce((acc, c) => acc + c.byteLength, 0);
  const out = new Uint8Array(len);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  if (
    bytes.buffer instanceof ArrayBuffer &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength
  ) {
    return bytes.buffer;
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

export function base64Encode(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.byteLength; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.byteLength));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export function base64Decode(input: string): Uint8Array {
  const cleaned = input.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (cleaned.length % 4)) % 4;
  const padded = cleaned + '='.repeat(padLen);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function base64UrlEncode(input: Uint8Array | string): string {
  const bytes = typeof input === 'string' ? utf8Encode(input) : input;
  return base64Encode(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

/**
 * Constant-time string comparison on UTF-8 bytes.
 * Returns false if either input is missing or empty.
 */
export function timingSafeEqual(a: string | undefined | null, b: string | undefined | null): boolean {
  if (!a || !b) return false;
  const bytesA = utf8Encode(a);
  const bytesB = utf8Encode(b);
  const maxLen = Math.max(bytesA.byteLength, bytesB.byteLength);
  let diff = bytesA.byteLength ^ bytesB.byteLength;
  for (let i = 0; i < maxLen; i += 1) {
    const va = i < bytesA.byteLength ? bytesA[i]! : 0;
    const vb = i < bytesB.byteLength ? bytesB[i]! : 0;
    diff |= va ^ vb;
  }
  return diff === 0;
}

export function randomHex(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < bytes.byteLength; i += 1) {
    out += bytes[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

export function generateTicketId(length = 6): string {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < length; i += 1) {
    out += TICKET_ALPHABET[bytes[i]! % TICKET_ALPHABET.length];
  }
  return out;
}

export function isGzipMagic(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

export async function readBodyWithLimit(request: Request, maxBytes: number): Promise<Uint8Array> {
  const contentLengthHeader = request.headers.get('content-length');
  if (contentLengthHeader) {
    const declared = Number.parseInt(contentLengthHeader.trim(), 10);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new PayloadTooLargeError(maxBytes);
    }
  }

  if (!request.body) {
    return new Uint8Array(0);
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // ignore cancel errors
        }
        throw new PayloadTooLargeError(maxBytes);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  return concatUint8Arrays(chunks, total);
}

/**
 * Streams gzip/deflate decompression via Web-standard DecompressionStream,
 * enforcing a hard byte limit on the decompressed output to prevent zip bombs.
 */
export async function decompressWithLimit(
  bytes: Uint8Array,
  encoding: 'gzip' | 'deflate',
  maxBytes: number,
): Promise<Uint8Array> {
  if (bytes.byteLength === 0) {
    return new Uint8Array(0);
  }

  const ds = new DecompressionStream(encoding);
  const writer = ds.writable.getWriter();
  const reader = ds.readable.getReader();

  const writePromise = (async () => {
    try {
      await writer.write(new Uint8Array(toArrayBuffer(bytes)));
      await writer.close();
    } catch {
      // Reader side will surface decompression or cancellation errors
    }
  })();

  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // ignore
        }
        try {
          await writer.abort();
        } catch {
          // ignore
        }
        throw new PayloadTooLargeError(maxBytes);
      }
      chunks.push(value);
    }
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      throw err;
    }
    throw new InvalidEncodingError(
      `Failed to decompress ${encoding} payload: ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    reader.releaseLock();
    await writePromise;
  }

  return concatUint8Arrays(chunks, total);
}

export async function gzipCompress(bytes: Uint8Array): Promise<Uint8Array> {
  const cs = new CompressionStream('gzip');
  const writer = cs.writable.getWriter();
  const reader = cs.readable.getReader();

  const writePromise = (async () => {
    await writer.write(new Uint8Array(toArrayBuffer(bytes)));
    await writer.close();
  })();

  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
    await writePromise;
  }

  return concatUint8Arrays(chunks, total);
}

export interface GcpServiceAccountCredentials {
  client_email: string;
  private_key: string;
  token_uri?: string;
}

export function parseServiceAccountJson(raw: string): GcpServiceAccountCredentials {
  const trimmed = raw.trim();
  const jsonText = trimmed.startsWith('{') ? trimmed : utf8Decode(base64Decode(trimmed)).trim();
  const parsed = JSON.parse(jsonText) as Record<string, unknown>;
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    typeof parsed.client_email !== 'string' ||
    typeof parsed.private_key !== 'string'
  ) {
    throw new Error('GCP_SERVICE_ACCOUNT_JSON must contain string "client_email" and "private_key"');
  }
  return {
    client_email: parsed.client_email,
    private_key: parsed.private_key,
    ...(typeof parsed.token_uri === 'string' && parsed.token_uri.trim()
      ? { token_uri: parsed.token_uri.trim() }
      : {}),
  };
}

export interface GcpWifConfig {
  audience: string;
  issuer: string;
  subject?: string;
  keyId?: string;
  serviceAccountEmail: string;
  signingKey: string;
  stsTokenUri?: string;
  iamCredentialsBaseUrl?: string;
}

export function normalizePrivateKeyPem(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('WIF signing key PEM is empty');
  }
  const unescaped = trimmed
    .replace(/\\r\\n/g, '\n')
    .replace(/\\n/g, '\n')
    .replace(/\r\n/g, '\n')
    .trim();
  if (unescaped.includes('-----BEGIN ')) {
    return unescaped;
  }

  let decoded: string;
  try {
    decoded = utf8Decode(base64Decode(trimmed)).trim();
  } catch {
    throw new Error('WIF signing key must be a valid PEM or Base64-encoded PEM');
  }

  const decodedUnescaped = decoded
    .replace(/\\r\\n/g, '\n')
    .replace(/\\n/g, '\n')
    .replace(/\r\n/g, '\n')
    .trim();
  if (!decodedUnescaped.includes('-----BEGIN ')) {
    throw new Error('WIF signing key must be a valid PEM or Base64-encoded PEM');
  }
  return decodedUnescaped;
}

export function normalizeWifAudiences(rawAudience: string): {
  stsAudience: string;
  jwtAudience: string;
} {
  const trimmed = rawAudience.trim();
  if (!trimmed) {
    throw new Error('WIF audience must not be empty');
  }
  if (trimmed.startsWith('https://iam.googleapis.com/')) {
    return {
      stsAudience: `//${trimmed.slice('https://'.length)}`,
      jwtAudience: trimmed,
    };
  }
  if (trimmed.startsWith('//iam.googleapis.com/')) {
    return {
      stsAudience: trimmed,
      jwtAudience: `https:${trimmed}`,
    };
  }
  return {
    stsAudience: trimmed,
    jwtAudience: trimmed,
  };
}

function pemToPkcs8Bytes(pem: string): ArrayBuffer {
  const body = pem
    .replace(/-----BEGIN [A-Z0-9 ]+-----/g, '')
    .replace(/-----END [A-Z0-9 ]+-----/g, '')
    .replace(/\s+/g, '');
  return toArrayBuffer(base64Decode(body));
}

async function signRs256Jwt(
  privateKeyPem: string,
  header: Record<string, unknown>,
  claims: Record<string, unknown>,
): Promise<string> {
  const headerB64 = base64UrlEncode(JSON.stringify(header));
  const claimsB64 = base64UrlEncode(JSON.stringify(claims));
  const signingInput = `${headerB64}.${claimsB64}`;

  const cryptoKey = await crypto.subtle.importKey(
    'pkcs8',
    pemToPkcs8Bytes(privateKeyPem),
    {
      name: 'RSASSA-PKCS1-v1_5',
      hash: 'SHA-256',
    },
    false,
    ['sign'],
  );

  const signatureBuffer = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    cryptoKey,
    toArrayBuffer(utf8Encode(signingInput)),
  );
  const signatureB64 = base64UrlEncode(new Uint8Array(signatureBuffer));
  return `${signingInput}.${signatureB64}`;
}

export function invalidateGcpTokenCache(clientEmail?: string): void {
  if (clientEmail) {
    gcpTokenCache.delete(clientEmail);
    gcpTokenCache.delete(`wif:${clientEmail}`);
  } else {
    gcpTokenCache.clear();
  }
}

/**
 * Signs an RS256 JWT using pure WebCrypto (RSASSA-PKCS1-v1_5 + SHA-256)
 * and exchanges it at Google OAuth2 for a logging.write access token,
 * caching the token in isolate memory with a 5-minute early refresh margin.
 */
export async function createGcpAccessToken(
  serviceAccountJson: string,
  fetchFn: typeof fetch = globalThis.fetch.bind(globalThis),
): Promise<string> {
  const creds = parseServiceAccountJson(serviceAccountJson);
  const nowMs = Date.now();
  const cached = gcpTokenCache.get(creds.client_email);
  if (cached && cached.expiresAtMs > nowMs + TOKEN_REFRESH_MARGIN_MS) {
    return cached.accessToken;
  }

  const tokenUri = creds.token_uri || DEFAULT_GOOGLE_TOKEN_URI;
  const nowSec = Math.floor(nowMs / 1000);
  const assertion = await signRs256Jwt(
    creds.private_key,
    { alg: 'RS256', typ: 'JWT' },
    {
      iss: creds.client_email,
      scope: CLOUD_LOGGING_SCOPE,
      aud: tokenUri,
      iat: nowSec,
      exp: nowSec + 3600,
    },
  );

  const formBody = new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
    assertion,
  }).toString();

  const res = await fetchFn(tokenUri, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: formBody,
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Google OAuth2 token exchange failed (${res.status}): ${errText.slice(0, 400)}`);
  }

  const tokenResp = (await res.json()) as { access_token?: string; expires_in?: number };
  if (!tokenResp.access_token || typeof tokenResp.access_token !== 'string') {
    throw new Error('Google OAuth2 token response missing access_token');
  }

  const expiresInSec =
    typeof tokenResp.expires_in === 'number' && Number.isFinite(tokenResp.expires_in)
      ? tokenResp.expires_in
      : 3600;

  gcpTokenCache.set(creds.client_email, {
    accessToken: tokenResp.access_token,
    expiresAtMs: nowMs + expiresInSec * 1000,
  });

  return tokenResp.access_token;
}

/**
 * Exchanges a self-signed 5-minute OIDC RS256 JWT via GCP Workload Identity Federation
 * (STS token exchange -> IAM Credentials generateAccessToken) for a short-lived
 * Cloud Logging access token without any static GCP service account private key.
 */
export async function createGcpWifAccessToken(
  config: GcpWifConfig,
  fetchFn: typeof fetch = globalThis.fetch.bind(globalThis),
): Promise<string> {
  const serviceAccountEmail = config.serviceAccountEmail.trim();
  if (!serviceAccountEmail) {
    throw new Error('WIF serviceAccountEmail is required');
  }
  const issuer = config.issuer.trim();
  if (!issuer) {
    throw new Error('WIF issuer is required');
  }

  const cacheKey = `wif:${serviceAccountEmail}`;
  const nowMs = Date.now();
  const cached = gcpTokenCache.get(cacheKey);
  if (cached && cached.expiresAtMs > nowMs + TOKEN_REFRESH_MARGIN_MS) {
    return cached.accessToken;
  }

  const { stsAudience, jwtAudience } = normalizeWifAudiences(config.audience);
  const normalizedPem = normalizePrivateKeyPem(config.signingKey);
  const nowSec = Math.floor(nowMs / 1000);
  const keyId = config.keyId?.trim() || DEFAULT_WIF_KEY_ID;
  const subject = config.subject?.trim() || DEFAULT_WIF_SUBJECT;

  const oidcJwt = await signRs256Jwt(
    normalizedPem,
    { alg: 'RS256', typ: 'JWT', kid: keyId },
    {
      iss: issuer,
      sub: subject,
      aud: jwtAudience,
      iat: nowSec,
      exp: nowSec + WIF_OIDC_JWT_LIFETIME_SEC,
    },
  );

  // Step 1: Exchange OIDC JWT for a federated STS access token
  const stsTokenUri = config.stsTokenUri?.trim() || DEFAULT_GCP_STS_TOKEN_URI;
  const stsRes = await fetchFn(stsTokenUri, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      grantType: 'urn:ietf:params:oauth:grant-type:token-exchange',
      audience: stsAudience,
      scope: CLOUD_PLATFORM_SCOPE,
      requestedTokenType: 'urn:ietf:params:oauth:token-type:access_token',
      subjectToken: oidcJwt,
      subjectTokenType: 'urn:ietf:params:oauth:token-type:jwt',
    }),
  });

  if (!stsRes.ok) {
    const errText = await stsRes.text().catch(() => '');
    throw new Error(`Google STS token exchange failed (${stsRes.status}): ${errText.slice(0, 400)}`);
  }

  const stsResp = (await stsRes.json()) as { access_token?: string };
  if (!stsResp.access_token || typeof stsResp.access_token !== 'string') {
    throw new Error('Google STS token response missing access_token');
  }

  // Step 2: Impersonate target service account via IAM Credentials generateAccessToken
  const iamBaseUrl = (
    config.iamCredentialsBaseUrl?.trim() || DEFAULT_GCP_IAM_CREDENTIALS_BASE_URL
  ).replace(/\/+$/, '');
  const iamUrl = `${iamBaseUrl}/v1/projects/-/serviceAccounts/${encodeURIComponent(
    serviceAccountEmail,
  )}:generateAccessToken`;

  const iamRes = await fetchFn(iamUrl, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${stsResp.access_token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      scope: [CLOUD_LOGGING_SCOPE],
      lifetime: `${WIF_SA_TOKEN_LIFETIME_SEC}s`,
    }),
  });

  if (!iamRes.ok) {
    const errText = await iamRes.text().catch(() => '');
    throw new Error(
      `Google IAM Credentials generateAccessToken failed (${iamRes.status}): ${errText.slice(0, 400)}`,
    );
  }

  const iamResp = (await iamRes.json()) as { accessToken?: string; expireTime?: string };
  if (!iamResp.accessToken || typeof iamResp.accessToken !== 'string') {
    throw new Error('Google IAM Credentials response missing accessToken');
  }

  const parsedExpireMs =
    typeof iamResp.expireTime === 'string' ? Date.parse(iamResp.expireTime) : Number.NaN;
  const expiresAtMs = Number.isFinite(parsedExpireMs)
    ? parsedExpireMs
    : nowMs + WIF_SA_TOKEN_LIFETIME_SEC * 1000;

  gcpTokenCache.set(cacheKey, {
    accessToken: iamResp.accessToken,
    expiresAtMs,
  });

  return iamResp.accessToken;
}
