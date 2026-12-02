import {
  BadRequestException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  and,
  asc,
  channels,
  eq,
  isNull,
  messages,
  type ChatDb,
} from '@buzz-botmux/db';
import { DRIZZLE_DB } from '../../../common/constants/injection-tokens.js';
import { SessionsChangedEvent } from '../../../common/events/domain-events.js';
import { EventNames } from '../../../common/events/event-names.js';
import { AppConfigService } from '../../../config/app-config.service.js';
import { AgentDispatcherService } from '../../agents/adapters/agent-dispatcher.service.js';
import { BotmuxAgentAdapter } from '../../agents/adapters/botmux-agent.adapter.js';
import { SessionAccessPolicy } from '../policies/session-access.policy.js';
import { TerminalProxyService } from './terminal-proxy.service.js';

@Injectable()
export class SessionsService {
  constructor(
    @Inject(DRIZZLE_DB) private readonly db: ChatDb,
    private readonly config: AppConfigService,
    private readonly events: EventEmitter2,
    private readonly sessionAccess: SessionAccessPolicy,
    private readonly terminalProxy: TerminalProxyService,
    private readonly botmuxAdapter: BotmuxAgentAdapter,
    private readonly dispatcher: AgentDispatcherService,
  ) {}

  async getWriteLink(
    sessionId: string,
    authOrgId: string | null,
    userId: string,
    requestOrigin: string,
  ) {
    if (!(await this.sessionAccess.canReadTerminalSession(sessionId, authOrgId, userId))) {
      throw new NotFoundException('Session not found');
    }
    const upstreamUrl = await this.botmuxAdapter.getSessionWriteLink(sessionId);
    if (!upstreamUrl) {
      return { sessionId, url: null };
    }
    if (!this.config.botmuxProxyTerminal) {
      return { sessionId, url: upstreamUrl };
    }
    const reqOrigin = this.config.publicUrl?.replace(/\/+$/, '') || requestOrigin;
    const proxiedUrl = this.terminalProxy.buildProxiedTerminalUrl(reqOrigin, sessionId, upstreamUrl);
    return { sessionId, url: proxiedUrl, directUrl: upstreamUrl };
  }

  async runSessionAction(
    sessionId: string,
    op: string,
    authOrgId: string | null,
    userId: string,
  ) {
    if (!(await this.sessionAccess.canReadTerminalSession(sessionId, authOrgId, userId))) {
      throw new NotFoundException('Session not found');
    }
    if (op !== 'restart' && op !== 'close' && op !== 'resume') {
      throw new BadRequestException('Unsupported session op');
    }
    const result = await this.botmuxAdapter.sessionAction(sessionId, op);
    const sessions = await this.dispatcher.getSessions();
    this.events.emit(EventNames.SessionsChanged, new SessionsChangedEvent(sessions));
    return { status: result.status, body: result.body as Record<string, unknown> };
  }

  async getSessionHistory(sessionId: string, authOrgId: string | null, userId: string) {
    if (!(await this.sessionAccess.canReadTerminalSession(sessionId, authOrgId, userId))) {
      throw new NotFoundException('Session not found');
    }
    const [result, localRows] = await Promise.all([
      this.botmuxAdapter.getSessionHistory(sessionId),
      authOrgId
        ? this.db
            .select({ message: messages })
            .from(messages)
            .innerJoin(channels, eq(messages.channelId, channels.id))
            .where(
              and(
                eq(messages.botmuxSessionId, sessionId),
                eq(channels.organizationId, authOrgId),
                isNull(messages.deletedAt),
              ),
            )
            .orderBy(asc(messages.createdAt))
            .limit(100)
            .then((rows) => rows.map((r) => r.message))
        : this.db
            .select()
            .from(messages)
            .where(and(eq(messages.botmuxSessionId, sessionId), isNull(messages.deletedAt)))
            .orderBy(asc(messages.createdAt))
            .limit(100),
    ]);

    const localMessages = localRows.map((m) => ({
      id: m.id,
      channelId: m.channelId,
      threadId: m.threadId || undefined,
      senderId: m.senderAgentId || m.senderUserId || 'u-owner',
      senderRole: m.senderAgentId ? 'agent' : 'human',
      content: m.content,
      card: m.card || undefined,
      createdAt: m.createdAt.getTime(),
    }));

    const body = result.body;
    const botmuxRecords =
      body && typeof body === 'object'
        ? ((body as Record<string, unknown>).messages ??
            (body as Record<string, unknown>).history ??
            (body as Record<string, unknown>).items)
        : undefined;
    const hasBotmuxRecords = Array.isArray(botmuxRecords) && botmuxRecords.length > 0;

    if (result.ok && hasBotmuxRecords) {
      return {
        status: 200,
        body: { ...(body as Record<string, unknown>), localMessages },
      };
    }

    if (localMessages.length > 0) {
      return {
        status: 200,
        body: {
          ok: true,
          source: 'buzz-local',
          sessionId,
          messages: localMessages,
          botmuxHistory: body,
        },
      };
    }

    return { status: result.status, body: result.body as Record<string, unknown> };
  }
}
