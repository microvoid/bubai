import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  NotFoundException,
} from '@nestjs/common';
import type { Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import type { ChatPrismaClient } from '@bubai/db';
import type { WorkspaceAccessPolicy } from '../../../auth/workspace-access.policy.js';
import type { AuthenticatedRequest } from '../../../common/decorators/current-user.decorator.js';
import type { ChannelRow } from '../../../common/events/domain-events.js';
import type { ChannelAccessPolicy } from '../../channels/policies/channel-access.policy.js';
import type { ResolvedAgent } from '../adapters/agent-adapter.interface.js';
import type { AgentDispatcherService } from '../adapters/agent-dispatcher.service.js';
import type { BotGatewayAdapter } from '../adapters/bot-gateway.adapter.js';
import type { ThreadExportResult } from '../adapters/bot-gateway-thread-export.adapter.js';
import { MessageThreadExportController } from '../message-thread-export.controller.js';
import type { AgentRuntimePolicy } from '../policies/agent-runtime.policy.js';
import { MessageThreadExportService } from './message-thread-export.service.js';

const MSG_ID = '11111111-1111-4111-8111-111111111111';
const CH_ID = '22222222-2222-4222-8222-222222222222';
const THR_ID = '33333333-3333-4333-8333-333333333333';

function createAgent(overrides: Partial<ResolvedAgent> = {}): ResolvedAgent {
  return {
    id: 'bot_1',
    organizationId: 'org_1',
    ownerUserId: 'user_owner',
    name: 'Local Codex',
    defaultName: 'Local Codex',
    adapterType: 'gateway',
    externalId: 'ext_codex_1',
    cliId: 'codex-app',
    workingDir: '/repo',
    description: null,
    systemPrompt: null,
    avatarUrl: null,
    capabilities: ['progress_steps', 'interactive_ask', 'thread_export'],
    runtime: {},
    webhookUrl: null,
    webhookSecret: null,
    archived: false,
    online: true,
    lastSeenAt: Date.now(),
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...overrides,
  };
}

function createMessageRow(overrides: Record<string, unknown> = {}) {
  const channel: Partial<ChannelRow> = {
    id: CH_ID,
    organizationId: 'org_1',
    name: 'dev',
    kind: 'channel',
    visibility: 'private',
    topic: '',
    replyMode: 'always_thread',
    archived: false,
  };
  return {
    id: MSG_ID,
    channelId: CH_ID,
    threadId: THR_ID,
    senderUserId: null,
    senderAgentId: 'bot_1',
    content: 'Done',
    adapterMeta: {
      adapter: 'bubai-cli-direct',
      cliId: 'codex-app',
      sessionId: '019d7f2a-1234-7000-8000-abcdef123456',
    },
    deletedAt: null,
    channel,
    ...overrides,
  };
}

function createHarness(options: {
  message?: Record<string, unknown> | null;
  channelBelongsToOrg?: boolean;
  canReadChannel?: boolean;
  isOrgMember?: boolean;
  agent?: ResolvedAgent | null;
  canManageAgent?: boolean;
  requestThreadExport?: ReturnType<typeof vi.fn>;
} = {}) {
  const defaultExportResult: ThreadExportResult = {
    rawJson: JSON.stringify({ id: '019d7f2a-1234-7000-8000-abcdef123456', turns: [{ id: 't1' }] }, null, 2),
    filename: 'codex-thread-019d7f2a-1234-7000-8000-abcdef123456.json',
    cliId: 'codex-app',
    sessionId: '019d7f2a-1234-7000-8000-abcdef123456',
    format: 'codex-thread-json',
    byteLength: 88,
  };

  const prisma = {
    message: {
      findFirst: vi.fn(async () =>
        options.message === undefined ? createMessageRow() : options.message,
      ),
    },
  };
  const channelAccess = {
    channelBelongsToOrg: vi.fn(() => options.channelBelongsToOrg ?? true),
    canReadChannel: vi.fn(async () => options.canReadChannel ?? true),
  };
  const workspaceAccess = {
    isOrgMember: vi.fn(async () => options.isOrgMember ?? true),
  };
  const dispatcher = {
    getAgent: vi.fn(async () => (options.agent === undefined ? createAgent() : options.agent)),
  };
  const runtimePolicy = {
    canManageAgent: vi.fn(async () => options.canManageAgent ?? true),
  };
  const requestThreadExport =
    options.requestThreadExport ?? vi.fn(async () => defaultExportResult);
  const botGatewayAdapter = {
    requestThreadExport,
  };

  const service = new MessageThreadExportService(
    prisma as unknown as ChatPrismaClient,
    channelAccess as unknown as ChannelAccessPolicy,
    workspaceAccess as unknown as WorkspaceAccessPolicy,
    dispatcher as unknown as AgentDispatcherService,
    runtimePolicy as unknown as AgentRuntimePolicy,
    botGatewayAdapter as unknown as BotGatewayAdapter,
  );

  return {
    service,
    prisma,
    channelAccess,
    workspaceAccess,
    dispatcher,
    runtimePolicy,
    requestThreadExport,
    defaultExportResult,
  };
}

describe('MessageThreadExportService & MessageThreadExportController', () => {
  it('returns raw thread payload on 200 and extracts cliId/sessionId from adapterMeta (falling back cliId to agent.cliId)', async () => {
    const { service, requestThreadExport, runtimePolicy, defaultExportResult } = createHarness({
      message: createMessageRow({
        adapterMeta: { sessionId: '019d7f2a-1234-7000-8000-abcdef123456' },
      }),
    });

    const result = await service.exportRawThread({
      messageId: MSG_ID,
      actor: 'user_owner',
      viewerUserId: 'user_owner',
      orgId: 'org_1',
    });

    expect(result).toEqual(defaultExportResult);
    expect(runtimePolicy.canManageAgent).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'bot_1' }),
      'user_owner',
      'user_owner',
      'org_1',
    );
    expect(requestThreadExport).toHaveBeenCalledWith({
      agentId: 'bot_1',
      externalId: 'ext_codex_1',
      cliId: 'codex-app',
      sessionId: '019d7f2a-1234-7000-8000-abcdef123456',
      channelId: CH_ID,
      threadId: THR_ID,
      messageId: MSG_ID,
    });
  });

  it('sets required response headers and sends raw UTF-8 JSON without double-escaping in controller', async () => {
    const { service, defaultExportResult } = createHarness();
    const controller = new MessageThreadExportController(service);

    const makeRes = () => {
      const headers = new Map<string, string>();
      let statusCode = 0;
      let body: unknown;
      const res = {
        setHeader: vi.fn((k: string, v: string) => {
          headers.set(k, v);
        }),
        status: vi.fn((code: number) => {
          statusCode = code;
          return res;
        }),
        send: vi.fn((payload: unknown) => {
          body = payload;
          return res;
        }),
      };
      return { res: res as unknown as Response, headers, getStatus: () => statusCode, getBody: () => body };
    };

    const req = { bubai: { authUserId: 'user_owner', authOrgId: 'org_1', authenticated: true } } as AuthenticatedRequest;

    // 1. Copy mode (no download param) -> no Content-Disposition
    const copyRes = makeRes();
    await controller.exportRawThread(MSG_ID, undefined, undefined, 'user_owner', 'org_1', req, copyRes.res);
    expect(copyRes.getStatus()).toBe(200);
    expect(copyRes.getBody()).toBe(defaultExportResult.rawJson);
    expect(copyRes.headers.get('Content-Type')).toBe('application/json; charset=utf-8');
    expect(copyRes.headers.get('Cache-Control')).toBe('no-store');
    expect(copyRes.headers.get('X-Bubai-Filename')).toBe(defaultExportResult.filename);
    expect(copyRes.headers.get('X-Bubai-Cli-Id')).toBe('codex-app');
    expect(copyRes.headers.get('X-Bubai-Session-Id')).toBe(defaultExportResult.sessionId);
    expect(copyRes.headers.get('X-Bubai-Thread-Format')).toBe('codex-thread-json');
    expect(copyRes.headers.has('Content-Disposition')).toBe(false);

    // 2. Download mode (?download=1) -> adds Content-Disposition: attachment
    const dlRes = makeRes();
    await controller.exportRawThread(MSG_ID, '1', undefined, 'user_owner', 'org_1', req, dlRes.res);
    expect(dlRes.headers.get('Content-Disposition')).toBe(
      `attachment; filename="${defaultExportResult.filename}"`,
    );
  });

  it('rejects non-agent messages with 400 NOT_AGENT_MESSAGE', async () => {
    const { service, requestThreadExport } = createHarness({
      message: createMessageRow({ senderUserId: 'user_1', senderAgentId: null }),
    });

    try {
      await service.exportRawThread({
        messageId: MSG_ID,
        actor: 'user_owner',
        viewerUserId: 'user_owner',
        orgId: 'org_1',
      });
      expect.unreachable('should reject');
    } catch (err) {
      expect(err).toBeInstanceOf(BadRequestException);
      expect((err as HttpException).getResponse()).toMatchObject({ code: 'NOT_AGENT_MESSAGE' });
    }
    expect(requestThreadExport).not.toHaveBeenCalled();
  });

  it('rejects missing/cross-org channel with 404 and unauthorized channel read with 403', async () => {
    const notFoundHarness = createHarness({ message: null });
    await expect(
      notFoundHarness.service.exportRawThread({
        messageId: MSG_ID,
        actor: 'user_owner',
        viewerUserId: 'user_owner',
        orgId: 'org_1',
      }),
    ).rejects.toBeInstanceOf(NotFoundException);

    const crossOrgHarness = createHarness({ channelBelongsToOrg: false });
    await expect(
      crossOrgHarness.service.exportRawThread({
        messageId: MSG_ID,
        actor: 'user_owner',
        viewerUserId: 'user_owner',
        orgId: 'org_other',
      }),
    ).rejects.toBeInstanceOf(NotFoundException);

    const noReadHarness = createHarness({ canReadChannel: false });
    await expect(
      noReadHarness.service.exportRawThread({
        messageId: MSG_ID,
        actor: 'user_stranger',
        viewerUserId: 'user_stranger',
        orgId: 'org_1',
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('rejects non-owner/non-admin callers with 403 THREAD_EXPORT_FORBIDDEN', async () => {
    const { service, requestThreadExport } = createHarness({ canManageAgent: false });

    try {
      await service.exportRawThread({
        messageId: MSG_ID,
        actor: 'user_member',
        viewerUserId: 'user_member',
        orgId: 'org_1',
      });
      expect.unreachable('should reject');
    } catch (err) {
      expect(err).toBeInstanceOf(ForbiddenException);
      expect((err as HttpException).getResponse()).toMatchObject({
        code: 'THREAD_EXPORT_FORBIDDEN',
        message: expect.any(String),
      });
    }
    expect(requestThreadExport).not.toHaveBeenCalled();
  });

  it('propagates 409 BOT_OFFLINE when bot is offline and 400 CLI_UPGRADE_REQUIRED when CLI lacks capability', async () => {
    const offlineHarness = createHarness({
      requestThreadExport: vi.fn(async () => {
        throw new ConflictException({ code: 'BOT_OFFLINE', message: 'Agent is offline' });
      }),
    });
    try {
      await offlineHarness.service.exportRawThread({
        messageId: MSG_ID,
        actor: 'user_owner',
        viewerUserId: 'user_owner',
        orgId: 'org_1',
      });
      expect.unreachable('should reject');
    } catch (err) {
      expect(err).toBeInstanceOf(ConflictException);
      expect((err as HttpException).getResponse()).toMatchObject({ code: 'BOT_OFFLINE' });
    }

    const oldCliHarness = createHarness({
      requestThreadExport: vi.fn(async () => {
        throw new BadRequestException({
          code: 'CLI_UPGRADE_REQUIRED',
          message: 'Please upgrade bub CLI',
        });
      }),
    });
    try {
      await oldCliHarness.service.exportRawThread({
        messageId: MSG_ID,
        actor: 'user_owner',
        viewerUserId: 'user_owner',
        orgId: 'org_1',
      });
      expect.unreachable('should reject');
    } catch (err) {
      expect(err).toBeInstanceOf(BadRequestException);
      expect((err as HttpException).getResponse()).toMatchObject({ code: 'CLI_UPGRADE_REQUIRED' });
    }
  });
});
