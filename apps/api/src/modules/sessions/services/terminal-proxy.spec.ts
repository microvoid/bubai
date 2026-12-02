import { describe, expect, it } from 'vitest';
import type { TerminalProxyWsGateway } from '../../../realtime/gateways/terminal-proxy-ws.gateway.js';
import type { SessionAccessPolicy } from '../policies/session-access.policy.js';
import { TerminalProxyService } from './terminal-proxy.service.js';

describe('TerminalProxyService', () => {
  const createService = () =>
    new TerminalProxyService(
      {} as SessionAccessPolicy,
      { registerResolver: () => undefined } as unknown as TerminalProxyWsGateway,
    );

  it('builds proxied URLs and resolves valid nested paths while preserving tokens', () => {
    const service = createService();
    const proxied = service.buildProxiedTerminalUrl(
      'https://bubai.example.com/',
      'sess-123',
      'http://127.0.0.1:8080/term/abc?token=secret-tok',
    );
    expect(proxied).toBe(
      'https://bubai.example.com/api/terminal-proxy/sess-123/term/abc?token=secret-tok',
    );

    const resolved = service.resolveTerminalUpstreamUrl(
      '/api/terminal-proxy/sess-123/term/abc/ws',
      '?cols=120',
    );
    expect(resolved).toBe('http://127.0.0.1:8080/term/abc/ws?cols=120&token=secret-tok');
  });

  it('rejects path traversal and unregistered sessions', () => {
    const service = createService();
    service.registerSessionUpstream('sess-1', 'http://127.0.0.1:8080/term/abc');

    expect(service.resolveTerminalUpstreamUrl('/api/terminal-proxy/unknown/term/abc', '')).toBeNull();
    expect(service.resolveTerminalUpstreamUrl('/api/terminal-proxy/sess-1/term/../etc', '')).toBeNull();
    expect(service.resolveTerminalUpstreamUrl('/api/terminal-proxy/sess-1/term/%2e%2e/etc', '')).toBeNull();
    expect(service.resolveTerminalUpstreamUrl('/api/terminal-proxy/sess-1/other', '')).toBeNull();
  });
});
