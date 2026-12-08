import { describe, expect, it } from 'vitest';
import worker, { constantTimeEqual, isAuthorized } from './worker.js';

describe('@bubai/cf-cdn-dashboard worker auth hardening', () => {
  it('fails closed with 503 when DASHBOARD_TOKEN is not configured and isAuthorized returns false', async () => {
    const req = new Request('https://dash.example.com/api/overview');
    expect(isAuthorized(req, {})).toBe(false);
    expect(isAuthorized(req, { DASHBOARD_TOKEN: '   ' })).toBe(false);

    const res = await worker.fetch(req, {});
    expect(res.status).toBe(503);

    // Healthz remains reachable
    const health = await worker.fetch(new Request('https://dash.example.com/api/healthz'), {});
    expect(health.status).toBe(200);
  });

  it('rejects URL query ?token= authentication and accepts only Authorization Bearer or Cookie', async () => {
    const env = { DASHBOARD_TOKEN: 'super-secret-dashboard-token' };

    const queryReq = new Request(
      'https://dash.example.com/api/overview?token=super-secret-dashboard-token',
    );
    expect(isAuthorized(queryReq, env)).toBe(false);
    const queryRes = await worker.fetch(queryReq, env);
    expect(queryRes.status).toBe(401);

    const wrongBearerReq = new Request('https://dash.example.com/api/overview', {
      headers: { Authorization: 'Bearer wrong-token' },
    });
    expect(isAuthorized(wrongBearerReq, env)).toBe(false);
    expect((await worker.fetch(wrongBearerReq, env)).status).toBe(401);

    const bearerReq = new Request('https://dash.example.com/api/overview', {
      headers: { Authorization: 'Bearer super-secret-dashboard-token' },
    });
    expect(isAuthorized(bearerReq, env)).toBe(true);
    expect((await worker.fetch(bearerReq, env)).status).toBe(200);

    const cookieReq = new Request('https://dash.example.com/api/overview', {
      headers: { Cookie: 'foo=bar; cdn_dash_token=super-secret-dashboard-token' },
    });
    expect(isAuthorized(cookieReq, env)).toBe(true);
    expect((await worker.fetch(cookieReq, env)).status).toBe(200);
  });

  it('constantTimeEqual compares strings accurately', () => {
    expect(constantTimeEqual('abc123', 'abc123')).toBe(true);
    expect(constantTimeEqual('abc123', 'abc124')).toBe(false);
    expect(constantTimeEqual('abc', 'abcdef')).toBe(false);
    expect(constantTimeEqual('', '')).toBe(false);
  });
});
