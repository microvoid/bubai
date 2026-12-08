import { Readable } from 'node:stream';
import { ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { AppConfigService } from '../config/app-config.service.js';

const GUARDS_METADATA = '__guards__';
import { ALLOW_DEFERRED_WORKSPACE_KEY } from '../common/decorators/allow-deferred-workspace.decorator.js';
import { ALLOW_TURN_UPLOAD_AUTH_KEY } from '../common/decorators/allow-turn-upload-auth.decorator.js';
import { IS_BOT_ROUTE_KEY } from '../common/decorators/bot-route.decorator.js';
import { IS_PUBLIC_KEY } from '../common/decorators/public.decorator.js';
import { RateLimitMiddleware } from '../common/middleware/rate-limit.middleware.js';
import { AgentSchedulesController } from '../modules/agents/agent-schedules.controller.js';
import { AgentsController } from '../modules/agents/agents.controller.js';
import { MessageRetryController } from '../modules/agents/message-retry.controller.js';
import { BootstrapController } from '../modules/bootstrap/bootstrap.controller.js';
import { ChannelCanvasController } from '../modules/channels/controllers/channel-canvas.controller.js';
import { ChannelMembersController } from '../modules/channels/controllers/channel-members.controller.js';
import { ChannelPinsController } from '../modules/channels/controllers/channel-pins.controller.js';
import { ChannelPreferencesController } from '../modules/channels/controllers/channel-preferences.controller.js';
import { ChannelsController } from '../modules/channels/controllers/channels.controller.js';
import { ChannelAccessGuard } from '../modules/channels/guards/channel-access.guard.js';
import { ChannelAccessPolicy } from '../modules/channels/policies/channel-access.policy.js';
import { HealthController } from '../modules/health/health.controller.js';
import { MessagesController } from '../modules/messages/controllers/messages.controller.js';
import { ThreadsController } from '../modules/messages/controllers/threads.controller.js';
import { ProfilePreferencesController } from '../modules/profile/profile-preferences.controller.js';
import { ProfileStatusController } from '../modules/profile/profile-status.controller.js';
import { PushController } from '../modules/push/push.controller.js';
import { AsksController } from '../modules/sessions/controllers/asks.controller.js';
import { SessionsController } from '../modules/sessions/controllers/sessions.controller.js';
import { SidebarGroupsController } from '../modules/sidebar-groups/sidebar-groups.controller.js';
import { WorkshopController } from '../modules/workshop/workshop.controller.js';
import { BroadcastService } from '../realtime/broadcast.service.js';
import { ChatWsGateway } from '../realtime/gateways/chat-ws.gateway.js';
import { TerminalProxyWsGateway } from '../realtime/gateways/terminal-proxy-ws.gateway.js';
import type { ChatWsData, GatewaySocket, TerminalProxyWsData } from '../realtime/interfaces/gateway-socket.interface.js';
import { WsUpgradeDispatcher } from '../realtime/ws-upgrade.dispatcher.js';
import { AuthService } from './auth.service.js';
import { BetterAuthMiddleware } from './better-auth.middleware.js';
import { WorkspaceAccessGuard } from './guards/workspace-access.guard.js';
import { WorkspaceAccessPolicy } from './workspace-access.policy.js';

describe('WorkspaceAccessGuard & controller mounting', () => {
  it('mounts WorkspaceAccessGuard on all workspace controllers and leaves onboarding/profile/health controllers open', () => {
    const guardedControllers = [
      AgentsController,
      AgentSchedulesController,
      WorkshopController,
      SidebarGroupsController,
      ChannelsController,
      ChannelMembersController,
      ChannelPinsController,
      ChannelPreferencesController,
      ChannelCanvasController,
      MessagesController,
      ThreadsController,
      MessageRetryController,
      SessionsController,
      AsksController,
    ];
    for (const ctrl of guardedControllers) {
      const guards = (Reflect.getMetadata(GUARDS_METADATA, ctrl) ?? []) as unknown[];
      expect(guards, `${ctrl.name} must mount WorkspaceAccessGuard`).toContain(WorkspaceAccessGuard);
    }

    const unguardedControllers = [
      BootstrapController,
      HealthController,
      ProfileStatusController,
      ProfilePreferencesController,
      PushController,
    ];
    for (const ctrl of unguardedControllers) {
      const guards = (Reflect.getMetadata(GUARDS_METADATA, ctrl) ?? []) as unknown[];
      expect(guards, `${ctrl.name} should stay available without WorkspaceAccessGuard`).not.toContain(
        WorkspaceAccessGuard,
      );
    }
  });

  it('skips @Public, @BotRoute, and @AllowTurnUploadAuth+x-bubai-turn routes while enforcing workspace access otherwise', async () => {
    const hasWorkspaceAccess = vi.fn(async () => false);
    const guard = new WorkspaceAccessGuard(
      new Reflector(),
      { hasWorkspaceAccess } as unknown as WorkspaceAccessPolicy,
    );

    const makeCtx = (meta: Record<string, boolean>, headers: Record<string, string> = {}) => {
      const handler = () => {};
      class DummyCtrl {}
      for (const [key, value] of Object.entries(meta)) {
        Reflect.defineMetadata(key, value, handler);
      }
      return {
        getType: () => 'http',
        getHandler: () => handler,
        getClass: () => DummyCtrl,
        switchToHttp: () => ({
          getRequest: () => ({
            headers,
            query: {},
            bubai: { authUserId: 'u-1', authOrgId: null, authenticated: true },
          }),
        }),
      } as never;
    };

    expect(await guard.canActivate(makeCtx({ [IS_PUBLIC_KEY]: true }))).toBe(true);
    expect(await guard.canActivate(makeCtx({ [IS_BOT_ROUTE_KEY]: true }))).toBe(true);
    expect(
      await guard.canActivate(
        makeCtx({ [ALLOW_TURN_UPLOAD_AUTH_KEY]: true }, { 'x-bubai-turn': 'turn-1' }),
      ),
    ).toBe(true);
    expect(hasWorkspaceAccess).not.toHaveBeenCalled();

    // Without x-bubai-turn header, @AllowTurnUploadAuth must still check workspace access
    await expect(
      guard.canActivate(makeCtx({ [ALLOW_TURN_UPLOAD_AUTH_KEY]: true })),
    ).rejects.toThrow(ForbiddenException);
    expect(hasWorkspaceAccess).toHaveBeenCalledWith('u-1', null);

    // @AllowDeferredWorkspace skips only when session activeOrganizationId is null;
    // a revoked user with a non-null stale activeOrganizationId is still blocked with 403.
    hasWorkspaceAccess.mockClear();
    expect(
      await guard.canActivate(makeCtx({ [ALLOW_DEFERRED_WORKSPACE_KEY]: true })),
    ).toBe(true);
    expect(hasWorkspaceAccess).not.toHaveBeenCalled();

    const makeStaleOrgCtx = () => {
      const handler = () => {};
      class DummyCtrl {}
      Reflect.defineMetadata(ALLOW_DEFERRED_WORKSPACE_KEY, true, handler);
      return {
        getType: () => 'http',
        getHandler: () => handler,
        getClass: () => DummyCtrl,
        switchToHttp: () => ({
          getRequest: () => ({
            headers: {},
            query: {},
            bubai: { authUserId: 'u-revoked', authOrgId: 'org-stale', authenticated: true },
          }),
        }),
      } as never;
    };
    await expect(guard.canActivate(makeStaleOrgCtx())).rejects.toThrow(ForbiddenException);
    expect(hasWorkspaceAccess).toHaveBeenCalledWith('u-revoked', 'org-stale');
  });
});

describe('Member removal revocation, ChannelAccessPolicy, BroadcastService, and BetterAuthMiddleware', () => {
  it('ChannelAccessPolicy.canReadChannel requires org membership even for public channels when authRequired=true', async () => {
    const isOrgMember = vi.fn(async () => false);
    const policy = new ChannelAccessPolicy(
      {} as never,
      { authRequired: true } as never,
      { isOrgMember } as unknown as WorkspaceAccessPolicy,
    );

    const publicCh = {
      id: '11111111-1111-4111-8111-111111111111',
      kind: 'channel',
      visibility: 'public',
      organizationId: 'org-1',
    } as never;

    expect(await policy.canReadChannel(publicCh, 'u-removed')).toBe(false);
    expect(isOrgMember).toHaveBeenCalledWith('u-removed', 'org-1');

    isOrgMember.mockResolvedValueOnce(true);
    expect(await policy.canReadChannel(publicCh, 'u-active')).toBe(true);
  });

  it('ChannelAccessGuard enforces workspaceAccess.hasWorkspaceAccess when authRequired=true', async () => {
    const guard = new ChannelAccessGuard(
      { channel: { findUnique: vi.fn() } } as never,
      {} as never,
      { hasWorkspaceAccess: vi.fn(async () => false) } as unknown as WorkspaceAccessPolicy,
      { authRequired: true } as never,
    );
    const ctx = {
      switchToHttp: () => ({
        getRequest: () => ({
          params: { channelId: '11111111-1111-4111-8111-111111111111' },
          query: {},
          bubai: { authUserId: 'u-removed', authOrgId: 'org-1', authenticated: true },
        }),
      }),
    } as never;
    await expect(guard.canActivate(ctx)).rejects.toThrow(ForbiddenException);
  });

  it('ChatWsGateway.authenticateUpgrade rejects removed org members when authRequired=true', async () => {
    const gateway = new ChatWsGateway(
      {} as never,
      {
        authRequired: true,
        buildSessionHeaders: () => new Headers(),
        resolveRequestIdentity: async () => ({
          authenticated: true,
          userId: 'u-removed',
          organizationId: 'org-1',
          user: { id: 'u-removed', name: 'Removed', email: 'r@example.com' },
        }),
      } as never,
      {} as never,
      { authRequired: true } as never,
      undefined,
      { isOrgMember: vi.fn(async () => false) } as unknown as WorkspaceAccessPolicy,
    );

    const res = await gateway.authenticateUpgrade(
      { headers: {} } as never,
      new URL('http://localhost/ws'),
    );
    expect(res).toBeNull();
  });

  it('BroadcastService.disconnectUserFromOrg closes matching sockets and channelRecipients evicts non-members on public channels', async () => {
    const broadcast = new BroadcastService(
      {} as never,
      { listOrgMemberIds: vi.fn(async () => new Set(['u-active'])) } as unknown as WorkspaceAccessPolicy,
    );

    const makeWs = (userId: string, organizationId: string) =>
      ({
        readyState: WebSocket.OPEN,
        data: { kind: 'chat', userId, organizationId, authenticated: true },
        send: vi.fn(),
        close: vi.fn(),
      }) as unknown as GatewaySocket<ChatWsData>;

    const activeWs = makeWs('u-active', 'org-1');
    const removedWs = makeWs('u-removed', 'org-1');
    const otherOrgWs = makeWs('u-removed', 'org-2');

    broadcast.addClient(activeWs);
    broadcast.addClient(removedWs);
    broadcast.addClient(otherOrgWs);

    // channelRecipients excludes and closes removedWs on a public channel
    const recipients = await broadcast.channelRecipients({
      id: 'ch-1',
      kind: 'channel',
      visibility: 'public',
      organizationId: 'org-1',
    } as never);
    expect(recipients).toEqual([activeWs]);
    expect(removedWs.close).toHaveBeenCalledWith(4003, 'Organization membership revoked');
    expect(otherOrgWs.close).not.toHaveBeenCalled();

    // disconnectUserFromOrg closes only the targeted (userId, orgId) socket
    const closedCount = broadcast.disconnectUserFromOrg('u-removed', 'org-2');
    expect(closedCount).toBe(1);
    expect(otherOrgWs.close).toHaveBeenCalledWith(4003, 'Organization membership revoked');
  });

  it('BetterAuthMiddleware revokes session & WS on remove-member/leave and returns 413 for >1MB body', async () => {
    const clearSessionCache = vi.fn();
    const updateMany = vi.fn(async () => ({ count: 1 }));
    const disconnectUserFromOrg = vi.fn(() => 1);

    const middleware = new BetterAuthMiddleware(
      {
        toWebHeaders: () => new Headers({ 'content-type': 'application/json' }),
        resolveAuthSession: vi.fn(async () => ({
          userId: 'u-admin',
          organizationId: 'org-1',
          user: { id: 'u-admin', name: 'Admin', email: 'a@test.local' },
        })),
        clearSessionCache,
        auth: {
          handler: vi.fn(async () =>
            new Response(
              JSON.stringify({
                member: { id: 'mem-1', userId: 'u-victim', organizationId: 'org-1' },
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            ),
          ),
        },
      } as never,
      {
        member: { findFirst: vi.fn(async () => ({ userId: 'u-victim', organizationId: 'org-1' })) },
        session: { updateMany },
      } as never,
      { disconnectUserFromOrg } as unknown as BroadcastService,
    );

    const makeReq = (
      pathname: string,
      payload: Buffer,
      extraHeaders: Record<string, string> = {},
    ) => {
      const stream = Readable.from([payload]);
      return Object.assign(stream, {
        method: 'POST',
        originalUrl: pathname,
        url: pathname,
        protocol: 'http',
        headers: { host: '127.0.0.1:4000', 'content-type': 'application/json', ...extraHeaders },
      });
    };

    let statusCode = 0;
    let jsonOut: unknown;
    const res = {
      status: vi.fn((code: number) => {
        statusCode = code;
        return res;
      }),
      setHeader: vi.fn(),
      json: vi.fn((payload: unknown) => {
        jsonOut = payload;
      }),
      end: vi.fn(),
    };

    await middleware.use(
      makeReq(
        '/api/auth/organization/remove-member',
        Buffer.from(JSON.stringify({ memberIdOrEmail: 'mem-1', organizationId: 'org-1' })),
      ) as never,
      res as never,
      vi.fn(),
    );

    expect(statusCode).toBe(200);
    expect(updateMany).toHaveBeenCalledWith({
      where: { userId: 'u-victim', activeOrganizationId: 'org-1' },
      data: { activeOrganizationId: null },
    });
    expect(clearSessionCache).toHaveBeenCalled();
    expect(disconnectUserFromOrg).toHaveBeenCalledWith('u-victim', 'org-1');

    // >1MB body rejected with HTTP 413 and localized message
    statusCode = 0;
    jsonOut = undefined;
    await middleware.use(
      makeReq('/api/auth/sign-in/email', Buffer.alloc(1024 * 1024 + 10, 65), {
        'x-bubai-locale': 'zh-CN',
      }) as never,
      res as never,
      vi.fn(),
    );
    expect(statusCode).toBe(413);
    expect(jsonOut).toMatchObject({
      statusCode: 413,
      code: 'PAYLOAD_TOO_LARGE',
      error: 'Payload Too Large',
      message: '请求内容超出允许的最大大小。',
    });
  });

  it('BetterAuthMiddleware enforces account-dimension email rate limit across rotating IPs', async () => {
    const rateLimiter = new RateLimitMiddleware(undefined, { windowMs: 60_000, authMax: 2, apiMax: 10 });
    const handler = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    const middleware = new BetterAuthMiddleware(
      {
        toWebHeaders: () => new Headers({ 'content-type': 'application/json' }),
        resolveAuthSession: vi.fn(async () => null),
        clearSessionCache: vi.fn(),
        auth: { handler },
      } as never,
      undefined,
      undefined,
      rateLimiter,
    );

    const invokeSignIn = async (ip: string, email: string) => {
      const payload = Buffer.from(JSON.stringify({ email, password: 'wrong' }));
      const req = Object.assign(Readable.from([payload]), {
        method: 'POST',
        originalUrl: '/api/auth/sign-in/email',
        url: '/api/auth/sign-in/email',
        protocol: 'http',
        ip,
        headers: {
          host: 'chat.example.com',
          'content-type': 'application/json',
          'x-bubai-locale': 'zh-CN',
        },
      });
      const headers: Record<string, string> = {};
      let statusCode = 0;
      let jsonOut: unknown;
      const res = {
        status: vi.fn((code: number) => {
          statusCode = code;
          return res;
        }),
        setHeader: vi.fn((k: string, v: string) => {
          headers[k] = String(v);
        }),
        json: vi.fn((body: unknown) => {
          jsonOut = body;
        }),
        end: vi.fn(),
      };
      await middleware.use(req as never, res as never, vi.fn());
      return { statusCode, headers, jsonOut };
    };

    try {
      expect((await invokeSignIn('198.51.100.1', 'Target@Example.com')).statusCode).toBe(200);
      expect((await invokeSignIn('198.51.100.2', ' target@example.com ')).statusCode).toBe(200);
      // 3rd attempt from yet another IP against the same email hits account rate limit (429)
      const blocked = await invokeSignIn('198.51.100.3', 'TARGET@example.com');
      expect(blocked.statusCode).toBe(429);
      expect(Number(blocked.headers['Retry-After'])).toBeGreaterThanOrEqual(1);
      expect(blocked.headers['X-RateLimit-Limit']).toBe('2');
      expect(blocked.headers['X-RateLimit-Remaining']).toBe('0');
      expect(blocked.jsonOut).toMatchObject({
        statusCode: 429,
        code: 'AUTH_RATE_LIMITED',
      });
      expect(handler).toHaveBeenCalledTimes(2);
    } finally {
      rateLimiter.onModuleDestroy();
    }
  });

  it('BetterAuthMiddleware enforces account-dimension email rate limit for x-www-form-urlencoded POSTs across rotating IPs', async () => {
    const rateLimiter = new RateLimitMiddleware(undefined, { windowMs: 60_000, authMax: 2, apiMax: 10 });
    const handler = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    const middleware = new BetterAuthMiddleware(
      {
        toWebHeaders: () => new Headers({ 'content-type': 'application/x-www-form-urlencoded' }),
        resolveAuthSession: vi.fn(async () => null),
        clearSessionCache: vi.fn(),
        auth: { handler },
      } as never,
      undefined,
      undefined,
      rateLimiter,
    );

    const invokeFormSignIn = async (ip: string, bodyStr: string, contentType = 'application/x-www-form-urlencoded; charset=utf-8') => {
      const payload = Buffer.from(bodyStr, 'utf8');
      const req = Object.assign(Readable.from([payload]), {
        method: 'POST',
        originalUrl: '/api/auth/sign-in/email',
        url: '/api/auth/sign-in/email',
        protocol: 'http',
        ip,
        headers: {
          host: 'chat.example.com',
          'content-type': contentType,
          'x-bubai-locale': 'zh-CN',
        },
      });
      const headers: Record<string, string> = {};
      let statusCode = 0;
      let jsonOut: unknown;
      const res = {
        status: vi.fn((code: number) => {
          statusCode = code;
          return res;
        }),
        setHeader: vi.fn((k: string, v: string) => {
          headers[k] = String(v);
        }),
        json: vi.fn((body: unknown) => {
          jsonOut = body;
        }),
        end: vi.fn(),
      };
      await middleware.use(req as never, res as never, vi.fn());
      return { statusCode, headers, jsonOut };
    };

    try {
      expect(
        (await invokeFormSignIn('203.0.113.1', 'email=User%40Example.com&password=wrong')).statusCode,
      ).toBe(200);
      expect(
        (await invokeFormSignIn('203.0.113.2', 'password=wrong&email=%20user%40example.com%20')).statusCode,
      ).toBe(200);
      // 3rd attempt from another IP with URL-encoded form body hits 429 AUTH_RATE_LIMITED
      const blocked = await invokeFormSignIn('203.0.113.3', 'email=USER%40example.com&password=bad');
      expect(blocked.statusCode).toBe(429);
      expect(Number(blocked.headers['Retry-After'])).toBeGreaterThanOrEqual(1);
      expect(blocked.headers['X-RateLimit-Limit']).toBe('2');
      expect(blocked.headers['X-RateLimit-Remaining']).toBe('0');
      expect(blocked.jsonOut).toMatchObject({
        statusCode: 429,
        code: 'AUTH_RATE_LIMITED',
      });
      expect(handler).toHaveBeenCalledTimes(2);
    } finally {
      rateLimiter.onModuleDestroy();
    }
  });

  it('BetterAuthMiddleware rejects multi-email form/JSON payloads with localized 400 VALIDATION_FAILED without polluting rate-limit buckets or forwarding to Better Auth', async () => {
    const rateLimiter = new RateLimitMiddleware(undefined, { windowMs: 60_000, authMax: 2, apiMax: 10 });
    const consumeSpy = vi.spyOn(rateLimiter, 'consumeAccountAuth');
    const handler = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    const middleware = new BetterAuthMiddleware(
      {
        toWebHeaders: () => new Headers({ 'content-type': 'application/x-www-form-urlencoded' }),
        resolveAuthSession: vi.fn(async () => null),
        clearSessionCache: vi.fn(),
        auth: { handler },
      } as never,
      undefined,
      undefined,
      rateLimiter,
    );

    expect(
      BetterAuthMiddleware.inspectAuthEmailPayload(
        'email=decoy@example.com&email=victim@example.com',
        'application/x-www-form-urlencoded',
      ),
    ).toEqual({ valid: false });
    expect(
      BetterAuthMiddleware.inspectAuthEmailPayload(
        'email=same@example.com&email=same@example.com',
        'application/x-www-form-urlencoded',
      ),
    ).toEqual({ valid: false });
    expect(
      BetterAuthMiddleware.inspectAuthEmailPayload(
        JSON.stringify({ email: ['a@example.com', 'b@example.com'] }),
        'application/json',
      ),
    ).toEqual({ valid: false });
    expect(
      BetterAuthMiddleware.inspectAuthEmailPayload(
        'email=%20User%40Example.com%20&password=bad',
        'application/x-www-form-urlencoded',
      ),
    ).toEqual({ valid: true, email: 'user@example.com' });

    const invokeSignIn = async (ip: string, bodyStr: string, contentType: string, locale = 'zh-CN') => {
      const payload = Buffer.from(bodyStr, 'utf8');
      const req = Object.assign(Readable.from([payload]), {
        method: 'POST',
        originalUrl: '/api/auth/sign-in/email',
        url: '/api/auth/sign-in/email',
        protocol: 'http',
        ip,
        headers: {
          host: 'chat.example.com',
          'content-type': contentType,
          'x-bubai-locale': locale,
        },
      });
      const headers: Record<string, string> = {};
      let statusCode = 0;
      let jsonOut: unknown;
      const res = {
        status: vi.fn((code: number) => {
          statusCode = code;
          return res;
        }),
        setHeader: vi.fn((k: string, v: string) => {
          headers[k] = String(v);
        }),
        json: vi.fn((body: unknown) => {
          jsonOut = body;
        }),
        end: vi.fn(),
      };
      await middleware.use(req as never, res as never, vi.fn());
      return { statusCode, headers, jsonOut };
    };

    try {
      // Multi-email form payload -> localized 400 VALIDATION_FAILED, zero rate-limit consumption, zero Better Auth calls
      const badForm = await invokeSignIn(
        '203.0.113.10',
        'email=a%40x.com&email=b%40x.com&password=wrong',
        'application/x-www-form-urlencoded; charset=utf-8',
        'zh-CN',
      );
      expect(badForm.statusCode).toBe(400);
      expect(badForm.jsonOut).toMatchObject({
        statusCode: 400,
        code: 'VALIDATION_FAILED',
        message: '请检查输入内容后重试。',
      });

      // Non-string JSON email payload -> 400 VALIDATION_FAILED
      const badJson = await invokeSignIn(
        '203.0.113.11',
        JSON.stringify({ email: ['a@x.com', 'b@x.com'], password: 'wrong' }),
        'application/json',
        'en',
      );
      expect(badJson.statusCode).toBe(400);
      expect(badJson.jsonOut).toMatchObject({ statusCode: 400, code: 'VALIDATION_FAILED' });

      expect(consumeSpy).not.toHaveBeenCalled();
      expect(handler).not.toHaveBeenCalled();

      // Single-value form + JSON payloads continue to enforce account 429 AUTH_RATE_LIMITED
      expect(
        (await invokeSignIn('203.0.113.12', 'email=victim%40x.com&password=bad', 'application/x-www-form-urlencoded'))
          .statusCode,
      ).toBe(200);
      expect(
        (await invokeSignIn('203.0.113.13', JSON.stringify({ email: 'victim@x.com', password: 'bad' }), 'application/json'))
          .statusCode,
      ).toBe(200);
      const blocked = await invokeSignIn('203.0.113.14', 'email=victim%40x.com&password=bad', 'application/x-www-form-urlencoded');
      expect(blocked.statusCode).toBe(429);
      expect(blocked.jsonOut).toMatchObject({ statusCode: 429, code: 'AUTH_RATE_LIMITED' });
      expect(handler).toHaveBeenCalledTimes(2);
    } finally {
      rateLimiter.onModuleDestroy();
    }
  });

  it('BetterAuthMiddleware enforces account email rate limits on request-password-reset, reset-password, and send-verification-email', async () => {
    const rateLimiter = new RateLimitMiddleware(undefined, { windowMs: 60_000, authMax: 2, apiMax: 10 });
    const handler = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    const middleware = new BetterAuthMiddleware(
      {
        toWebHeaders: () => new Headers({ 'content-type': 'application/json' }),
        resolveAuthSession: vi.fn(async () => null),
        clearSessionCache: vi.fn(),
        auth: { handler },
      } as never,
      undefined,
      undefined,
      rateLimiter,
    );

    const invokeRoute = async (pathname: string, ip: string, email: string) => {
      const payload = Buffer.from(JSON.stringify({ email }), 'utf8');
      const req = Object.assign(Readable.from([payload]), {
        method: 'POST',
        originalUrl: pathname,
        url: pathname,
        protocol: 'https',
        ip,
        headers: {
          host: 'chat.example.com',
          'content-type': 'application/json',
          'x-bubai-locale': 'en',
        },
      });
      let statusCode = 0;
      let jsonOut: unknown;
      const res = {
        status: vi.fn((code: number) => {
          statusCode = code;
          return res;
        }),
        setHeader: vi.fn(),
        json: vi.fn((body: unknown) => {
          jsonOut = body;
        }),
        end: vi.fn(),
      };
      await middleware.use(req as never, res as never, vi.fn());
      return { statusCode, jsonOut };
    };

    try {
      for (const [idx, route] of [
        '/api/auth/request-password-reset',
        '/api/auth/reset-password',
        '/api/auth/send-verification-email',
      ].entries()) {
        const email = `user-${idx}@example.com`;
        expect((await invokeRoute(route, `198.51.100.${10 + idx * 3}`, email)).statusCode).toBe(200);
        expect((await invokeRoute(route, `198.51.100.${11 + idx * 3}`, email)).statusCode).toBe(200);
        const blocked = await invokeRoute(route, `198.51.100.${12 + idx * 3}`, email);
        expect(blocked.statusCode, `${route} must return 429 on 3rd attempt`).toBe(429);
        expect(blocked.jsonOut).toMatchObject({ statusCode: 429, code: 'AUTH_RATE_LIMITED' });
      }
      expect(handler).toHaveBeenCalledTimes(6);
    } finally {
      rateLimiter.onModuleDestroy();
    }
  });

  it('BetterAuthMiddleware blocks untrusted HTTP and HTTPS loopback Origins (including trailing dot) with 403 in production', async () => {
    const handler = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    const middleware = new BetterAuthMiddleware(
      {
        isProduction: true,
        trustedOrigins: ['https://app.example.com', 'tauri://localhost', 'https://tauri.localhost'],
        isOriginTrusted: (o?: string | null) =>
          o === 'https://app.example.com' || o === 'tauri://localhost' || o === 'https://tauri.localhost',
        toWebHeaders: () => new Headers(),
        resolveAuthSession: vi.fn(async () => null),
        clearSessionCache: vi.fn(),
        auth: { handler },
      } as never,
    );

    const invoke = async (method: 'GET' | 'POST', origin: string) => {
      const req = Object.assign(Readable.from(method === 'POST' ? [Buffer.from('{}')] : []), {
        method,
        originalUrl: '/api/auth/get-session',
        url: '/api/auth/get-session',
        protocol: 'https',
        headers: { host: 'app.example.com', origin, 'x-bubai-locale': 'en' },
      });
      let statusCode = 0;
      let jsonOut: unknown;
      const res = {
        status: vi.fn((code: number) => {
          statusCode = code;
          return res;
        }),
        setHeader: vi.fn(),
        json: vi.fn((body: unknown) => {
          jsonOut = body;
        }),
        end: vi.fn(),
      };
      await middleware.use(req as never, res as never, vi.fn());
      return { statusCode, jsonOut };
    };

    for (const origin of [
      'http://localhost.:4000',
      'http://sub.localhost.:5173',
      'http://127.0.0.1:4000',
      'http://0.0.0.0:4000',
      'https://localhost:443',
      'https://localhost',
      'https://localhost.:443',
      'https://127.0.0.1:4000',
      'https://[::1]:443',
      'https://sub.localhost',
      'https://tauri.localhost:8443',
    ]) {
      for (const method of ['GET', 'POST'] as const) {
        const res = await invoke(method, origin);
        expect(res.statusCode, `${method} ${origin} must return 403`).toBe(403);
        expect(res.jsonOut).toMatchObject({ statusCode: 403, code: 'FORBIDDEN' });
      }
    }
    expect(handler).not.toHaveBeenCalled();

    const allowed = await invoke('GET', 'https://app.example.com');
    expect(allowed.statusCode).toBe(200);
    const allowedTauri = await invoke('GET', 'https://tauri.localhost');
    expect(allowedTauri.statusCode).toBe(200);
    expect(handler).toHaveBeenCalledTimes(2);
  });
});

describe('AuthService trustedOrigins, constant-time bot token, WsUpgradeDispatcher Origin & maxPayload, and TerminalProxy limits', () => {
  it('accepts valid non-loopback production AuthService config with zero HTTP loopback trustedOrigins and validates bot token', async () => {
    const authService = new AuthService(
      {} as never,
      {
        port: 4000,
        isProduction: true,
        authRequired: true,
        emailPasswordEnabled: false,
        betterAuthSecret: 'prod-secret-012345678901234567890123',
        betterAuthBaseUrl: 'https://api.example.com',
        explicitBetterAuthBaseUrl: 'https://api.example.com',
        betterAuthTrustedOriginsEnv: ['https://app.example.com'],
        bubaiBotToken: 'static-super-secret',
      } as never,
      { sendAccountLink: vi.fn(), sendVerificationOtp: vi.fn() } as never,
    );

    expect(AuthService.isLoopbackOrigin('http://localhost.:4000')).toBe(true);
    expect(AuthService.isLoopbackOrigin('http://sub.localhost.:5173')).toBe(true);
    expect(AuthService.isLoopbackOrigin('http://127.0.0.1:4000')).toBe(true);
    expect(AuthService.isLoopbackOrigin('http://0.0.0.0:4000')).toBe(true);
    expect(AuthService.isLoopbackOrigin('http://[::1]:4000')).toBe(true);
    expect(AuthService.isLoopbackOrigin('http://localhost:*')).toBe(true);
    expect(AuthService.isLoopbackOrigin('https://127.0.0.1:4000', { allowTauriHttps: true })).toBe(true);
    expect(AuthService.isLoopbackOrigin('https://localhost', { allowTauriHttps: true })).toBe(true);
    expect(AuthService.isLoopbackOrigin('https://localhost.:443', { allowTauriHttps: true })).toBe(true);
    expect(AuthService.isLoopbackOrigin('https://[::1]:443', { allowTauriHttps: true })).toBe(true);
    expect(AuthService.isLoopbackOrigin('https://sub.localhost', { allowTauriHttps: true })).toBe(true);
    expect(AuthService.isLoopbackOrigin('https://tauri.localhost', { allowTauriHttps: false })).toBe(true);
    expect(AuthService.isLoopbackOrigin('https://tauri.localhost', { allowTauriHttps: true })).toBe(false);
    expect(AuthService.isLoopbackOrigin('https://tauri.localhost:8443', { allowTauriHttps: true })).toBe(true);
    expect(AuthService.isLoopbackOrigin('tauri://localhost', { allowTauriHttps: false })).toBe(false);
    expect(AuthService.isLoopbackOrigin('https://app.example.com', { allowTauriHttps: false })).toBe(false);

    expect(authService.trustedOrigins).toEqual([
      'https://api.example.com',
      'tauri://localhost',
      'https://tauri.localhost',
      'https://app.example.com',
    ]);
    expect(authService.isOriginTrusted('https://api.example.com')).toBe(true);
    expect(authService.isOriginTrusted('https://app.example.com')).toBe(true);
    expect(authService.isOriginTrusted('tauri://localhost')).toBe(true);
    expect(authService.isOriginTrusted('https://tauri.localhost')).toBe(true);
    expect(authService.isOriginTrusted('http://localhost:5173')).toBe(false);
    expect(authService.isOriginTrusted('http://localhost.:4000')).toBe(false);
    expect(authService.isOriginTrusted('http://sub.localhost.:5173')).toBe(false);
    expect(authService.isOriginTrusted('http://127.0.0.1:4000')).toBe(false);
    expect(authService.isOriginTrusted('http://[::1]:4000')).toBe(false);
    expect(authService.isOriginTrusted('https://evil.attacker.com')).toBe(false);

    const okBot = await authService.verifyBotRequest({ authorization: 'Bearer static-super-secret' });
    expect(okBot).toEqual({ ok: true, method: 'static-token' });
    const badBot = await authService.verifyBotRequest({ authorization: 'Bearer wrong-token' });
    expect(badBot).toEqual({ ok: false });
  });

  it('fails fast in production on missing/loopback BETTER_AUTH_URL or loopback BETTER_AUTH_TRUSTED_ORIGINS, while valid prod has zero Better Auth internal loopback origins and non-prod stays allowed', async () => {
    const prevEnv = {
      NODE_ENV: process.env.NODE_ENV,
      PORT: process.env.PORT,
      BETTER_AUTH_URL: process.env.BETTER_AUTH_URL,
      PUBLIC_URL: process.env.PUBLIC_URL,
      BETTER_AUTH_SECRET: process.env.BETTER_AUTH_SECRET,
      BETTER_AUTH_TRUSTED_ORIGINS: process.env.BETTER_AUTH_TRUSTED_ORIGINS,
    };
    const buildAuth = () =>
      new AuthService(
        {} as never,
        new AppConfigService(),
        { sendAccountLink: vi.fn(), sendVerificationOtp: vi.fn() } as never,
      );

    try {
      process.env.NODE_ENV = 'production';
      process.env.BETTER_AUTH_SECRET = 'prod-secret-012345678901234567890123';
      delete process.env.BETTER_AUTH_TRUSTED_ORIGINS;

      // 1. Missing both BETTER_AUTH_URL and PUBLIC_URL in production -> fail fast
      delete process.env.BETTER_AUTH_URL;
      delete process.env.PUBLIC_URL;
      expect(() => buildAuth()).toThrow(/BETTER_AUTH_URL|PUBLIC_URL/i);

      // 2. HTTP & HTTPS loopback BETTER_AUTH_URL / PUBLIC_URL variants (including https://tauri.localhost) in production -> fail fast
      for (const badUrl of [
        'http://localhost:4000',
        'http://localhost.:4000',
        'http://sub.localhost.:5173',
        'http://127.0.0.1:4000',
        'http://127.1.2.3:4000',
        'http://0.0.0.0:4000',
        'http://[::1]:4000',
        'https://127.0.0.1:4000',
        'https://localhost',
        'https://localhost.:443',
        'https://[::1]:443',
        'https://sub.localhost',
        'https://tauri.localhost',
      ]) {
        process.env.BETTER_AUTH_URL = badUrl;
        delete process.env.PUBLIC_URL;
        expect(() => buildAuth(), `BETTER_AUTH_URL=${badUrl} must throw in prod`).toThrow(/loopback/i);

        delete process.env.BETTER_AUTH_URL;
        process.env.PUBLIC_URL = badUrl;
        expect(() => buildAuth(), `PUBLIC_URL=${badUrl} must throw in prod`).toThrow(/loopback/i);
      }

      // 3. HTTP & HTTPS loopback entry inside BETTER_AUTH_TRUSTED_ORIGINS in production -> fail fast
      process.env.BETTER_AUTH_URL = 'https://chat.example.com';
      delete process.env.PUBLIC_URL;
      for (const badOrigin of [
        'http://localhost:5173',
        'http://localhost.:4000',
        'http://sub.localhost.:5173',
        'http://127.0.0.1:4000',
        'http://0.0.0.0:4000',
        'http://[::1]:4000',
        'https://127.0.0.1:4000',
        'https://localhost',
        'https://localhost.:443',
        'https://[::1]:443',
        'https://sub.localhost',
        'https://tauri.localhost:8443',
      ]) {
        process.env.BETTER_AUTH_TRUSTED_ORIGINS = `https://app.example.com,${badOrigin}`;
        expect(() => buildAuth(), `BETTER_AUTH_TRUSTED_ORIGINS with ${badOrigin} must throw in prod`).toThrow(
          /BETTER_AUTH_TRUSTED_ORIGINS/i,
        );
      }

      // 4. Valid production config (with https://tauri.localhost in trustedOrigins) succeeds and Better Auth internal trustedOrigins has zero non-Tauri loopback origins
      process.env.BETTER_AUTH_URL = 'https://chat.example.com';
      process.env.BETTER_AUTH_TRUSTED_ORIGINS = 'https://app.example.com,https://tauri.localhost';
      const prodAuth = buildAuth();
      expect(prodAuth.auth.options.baseURL).toBe('https://chat.example.com');
      const optionOrigins = Array.isArray(prodAuth.auth.options.trustedOrigins)
        ? prodAuth.auth.options.trustedOrigins
        : [];
      expect(optionOrigins.some((origin) => AuthService.isLoopbackOrigin(origin, { allowTauriHttps: true }))).toBe(false);
      const ctx = await prodAuth.auth.$context;
      expect(ctx.trustedOrigins.some((origin) => AuthService.isLoopbackOrigin(origin, { allowTauriHttps: true }))).toBe(false);
      expect(ctx.trustedOrigins).toContain('https://chat.example.com');
      expect(ctx.trustedOrigins).toContain('https://app.example.com');
      expect(ctx.trustedOrigins).toContain('https://tauri.localhost');

      // 5. Non-production (e.g. local Preview http://127.0.0.1:4100) still works without throwing
      process.env.NODE_ENV = 'development';
      process.env.PORT = '4100';
      delete process.env.BETTER_AUTH_URL;
      delete process.env.PUBLIC_URL;
      delete process.env.BETTER_AUTH_TRUSTED_ORIGINS;
      const devAuth = buildAuth();
      expect(devAuth.auth.options.baseURL).toBe('http://127.0.0.1:4100');
      expect(devAuth.isOriginTrusted('http://127.0.0.1:4100')).toBe(true);
    } finally {
      for (const [key, value] of Object.entries(prevEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('WsUpgradeDispatcher rejects untrusted Origins with 403 on /ws and /api/terminal-proxy/* and sets 2MB maxPayload', async () => {
    const authService = {
      isOriginTrusted: vi.fn((origin: string) => origin === 'https://chat.example.com'),
    };
    const chatGateway = { authenticateUpgrade: vi.fn(async () => null) };
    const terminalGateway = { authenticateUpgrade: vi.fn(async () => ({ ok: false, status: 401 })) };
    const dispatcher = new WsUpgradeDispatcher(
      chatGateway as never,
      {} as never,
      terminalGateway as never,
      { closeAll: vi.fn() } as never,
      authService as never,
    );

    expect(WsUpgradeDispatcher.MAX_PAYLOAD_BYTES).toBe(2 * 1024 * 1024);

    for (const url of ['/ws', '/api/terminal-proxy/sess-1/ws']) {
      let written = '';
      const socket = {
        write: vi.fn((chunk: string) => {
          written += chunk;
        }),
        destroy: vi.fn(),
      };
      await (dispatcher as unknown as { handleUpgrade: (...args: unknown[]) => Promise<void> }).handleUpgrade(
        { url, headers: { host: 'chat.example.com', origin: 'https://evil.example.net' } },
        socket,
        Buffer.alloc(0),
      );
      expect(written).toContain('HTTP/1.1 403 Forbidden');
      expect(socket.destroy).toHaveBeenCalled();
    }
    expect(chatGateway.authenticateUpgrade).not.toHaveBeenCalled();
    expect(terminalGateway.authenticateUpgrade).not.toHaveBeenCalled();
  });

  it('TerminalProxyWsGateway closes client socket with 1008 when pending frames or bytes exceed limits', () => {
    const gateway = new TerminalProxyWsGateway({} as never);
    const makeSocket = () =>
      ({
        readyState: WebSocket.OPEN,
        data: {
          kind: 'terminal-proxy',
          upstreamWsUrl: 'ws://127.0.0.1:9999',
          upstreamWs: null,
          pendingFrames: [],
          pendingBytes: 0,
        },
        send: vi.fn(),
        close: vi.fn(),
      }) as unknown as GatewaySocket<TerminalProxyWsData>;

    const wsFrames = makeSocket();
    for (let i = 0; i < TerminalProxyWsGateway.MAX_PENDING_FRAMES; i += 1) {
      gateway.handleMessage(wsFrames, 'a');
    }
    expect(wsFrames.close).not.toHaveBeenCalled();
    gateway.handleMessage(wsFrames, 'overflow');
    expect(wsFrames.close).toHaveBeenCalledWith(1008, 'Pending buffer limit exceeded');

    const wsBytes = makeSocket();
    gateway.handleMessage(wsBytes, Buffer.alloc(TerminalProxyWsGateway.MAX_PENDING_BYTES + 1));
    expect(wsBytes.close).toHaveBeenCalledWith(1008, 'Pending buffer limit exceeded');
  });
});
