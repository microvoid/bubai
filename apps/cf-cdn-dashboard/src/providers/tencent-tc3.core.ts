import { createHash, createHmac } from 'node:crypto';

export interface TencentApiRequest {
  service: 'cdn' | 'cat';
  host: string;
  action: string;
  version: string;
  region?: string;
  payload: Record<string, unknown>;
  secretId: string;
  secretKey: string;
  now?: Date;
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

function hmac(key: string | Buffer, data: string): Buffer {
  return createHmac('sha256', key).update(data, 'utf8').digest();
}

export function signTencentTc3Headers(req: TencentApiRequest): Record<string, string> {
  const timestamp = Math.floor((req.now ?? new Date()).getTime() / 1000);
  const date = new Date(timestamp * 1000).toISOString().slice(0, 10);
  const body = JSON.stringify(req.payload);
  const hashedPayload = sha256Hex(body);

  const canonicalHeaders = `content-type:application/json; charset=utf-8\nhost:${req.host}\nx-tc-action:${req.action.toLowerCase()}\n`;
  const signedHeaders = 'content-type;host;x-tc-action';
  const canonicalRequest = [
    'POST',
    '/',
    '',
    canonicalHeaders,
    signedHeaders,
    hashedPayload,
  ].join('\n');

  const credentialScope = `${date}/${req.service}/tc3_request`;
  const stringToSign = [
    'TC3-HMAC-SHA256',
    String(timestamp),
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const secretDate = hmac(`TC3${req.secretKey}`, date);
  const secretService = hmac(secretDate, req.service);
  const secretSigning = hmac(secretService, 'tc3_request');
  const signature = createHmac('sha256', secretSigning).update(stringToSign).digest('hex');

  const authorization = `TC3-HMAC-SHA256 Credential=${req.secretId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  return {
    Authorization: authorization,
    'Content-Type': 'application/json; charset=utf-8',
    Host: req.host,
    'X-TC-Action': req.action,
    'X-TC-Timestamp': String(timestamp),
    'X-TC-Version': req.version,
    ...(req.region ? { 'X-TC-Region': req.region } : {}),
  };
}

export async function callTencentTc3Api<T>(req: TencentApiRequest): Promise<T> {
  const headers = signTencentTc3Headers(req);
  const res = await fetch(`https://${req.host}/`, {
    method: 'POST',
    headers,
    body: JSON.stringify(req.payload),
  });
  const json = (await res.json()) as {
    Response?: T & { Error?: { Code: string; Message: string } };
  };
  if (!res.ok || !json.Response || json.Response.Error) {
    const err = json.Response?.Error;
    throw new Error(
      `Tencent ${req.service}.${req.action} failed: ${err ? `${err.Code} ${err.Message}` : `HTTP ${res.status}`}`,
    );
  }
  return json.Response;
}
