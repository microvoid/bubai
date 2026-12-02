import { Inject, Injectable } from '@nestjs/common';
import { authSchema } from '@bubai/auth';
import {
  and,
  desc,
  eq,
  isNull,
  lt,
  messages,
  type ChatDb,
  type MessageAttachment,
} from '@buzz-botmux/db';
import type { BuzzTurnContext } from '@bubx/bot-adapters/runtimes/botmux/client';
import { AuthService } from '../../../auth/auth.service.js';
import { DRIZZLE_DB } from '../../../common/constants/injection-tokens.js';
import type { MessageRow } from '../../../common/events/domain-events.js';
import { AppConfigService } from '../../../config/app-config.service.js';
import type { ResolvedAgent } from '../adapters/agent-adapter.interface.js';

export interface BuiltTurnContext {
  senderId: string;
  senderName: string;
  request: MessageRow;
  triggerAttachments: MessageAttachment[];
  attachmentSourceId: string | null;
  attachmentNote: string;
  historyMessages: BuzzTurnContext['messages'];
}

@Injectable()
export class TurnContextBuilderService {
  constructor(
    @Inject(DRIZZLE_DB) private readonly db: ChatDb,
    private readonly config: AppConfigService,
    private readonly authService: AuthService,
  ) {}

  async buildContext(params: {
    channelId: string;
    threadId?: string;
    saved: MessageRow;
    trimmed: string;
    attachments: MessageAttachment[];
    knownAgents: ResolvedAgent[];
    targets: ResolvedAgent[];
  }): Promise<BuiltTurnContext> {
    const { channelId, threadId, saved, trimmed, attachments, knownAgents, targets } = params;
    const hasFiles = attachments.length > 0;
    const senderAgentId = saved.senderAgentId ?? null;
    const botNameMap = new Map(knownAgents.map((a) => [a.id, a.name]));
    const { senderId, senderName } = await this.resolveSender(senderAgentId, saved.senderUserId, botNameMap);

    const contextLimit = this.config.contextHistoryLimit;
    const historyWhere = threadId
      ? and(eq(messages.channelId, channelId), eq(messages.threadId, threadId), isNull(messages.deletedAt))
      : and(eq(messages.channelId, channelId), isNull(messages.threadId), isNull(messages.deletedAt));

    const [historyRowsDesc, threadRootRows, allUsers] = await Promise.all([
      this.db
        .select()
        .from(messages)
        .where(historyWhere)
        .orderBy(desc(messages.createdAt))
        .limit(contextLimit + 1),
      threadId
        ? this.db
            .select()
            .from(messages)
            .where(and(eq(messages.id, threadId), eq(messages.channelId, channelId), isNull(messages.deletedAt)))
        : Promise.resolve([]),
      this.db
        .select({ id: authSchema.user.id, name: authSchema.user.name, email: authSchema.user.email })
        .from(authSchema.user),
    ]);

    const userNameMap = new Map(
      allUsers.map((u) => [u.id, this.authService.resolveDisplayName(u.name, u.email)]),
    );

    const bareMention =
      !hasFiles &&
      saved.senderUserId &&
      targets.some((agent) =>
        [agent.name, agent.defaultName, agent.id].some(
          (name) => trimmed.toLowerCase() === `@${name.toLowerCase()}`,
        ),
      );
    const triggerIndex = historyRowsDesc.findIndex((row) => row.id === saved.id);
    const preceding = triggerIndex >= 0 ? historyRowsDesc[triggerIndex + 1] : undefined;
    const request =
      bareMention && preceding?.senderUserId === saved.senderUserId && preceding.createdAt < saved.createdAt
        ? preceding
        : saved;
    const inheritedAttachments =
      !hasFiles && request.id !== saved.id && request.attachments?.length ? request.attachments : [];
    const triggerAttachments = hasFiles ? attachments : inheritedAttachments;
    const attachmentSourceId = inheritedAttachments.length ? request.id : null;
    const attachmentNote = triggerAttachments.length
      ? `\n\n[附件]\n${triggerAttachments.map((a) => `- ${a.name} (${a.mimeType}, http://localhost:${this.config.port}${a.url})`).join('\n')}`
      : '';

    const [root] = threadRootRows;
    const [origin] = root?.agentRequestId
      ? await this.db
          .select()
          .from(messages)
          .where(and(eq(messages.id, root.agentRequestId), eq(messages.channelId, channelId), isNull(messages.deletedAt)))
      : [];
    const forkAnchor = origin ?? root;
    const ancestorRowsDesc =
      threadId && forkAnchor && this.config.threadAncestorHistoryLimit > 0
        ? await this.db
            .select()
            .from(messages)
            .where(
              and(
                eq(messages.channelId, channelId),
                isNull(messages.threadId),
                isNull(messages.deletedAt),
                lt(messages.createdAt, forkAnchor.createdAt),
              ),
            )
            .orderBy(desc(messages.createdAt))
            .limit(this.config.threadAncestorHistoryLimit)
        : [];

    const seenHistoryIds = new Set<string>();
    const rawHistoryRows = [
      ...ancestorRowsDesc.filter((r) => r.id !== saved.id && r.id !== threadId && r.id !== origin?.id).reverse(),
      ...(origin ? [origin] : []),
      ...threadRootRows,
      ...historyRowsDesc
        .filter((r) => r.id !== saved.id && r.id !== threadId && r.id !== origin?.id)
        .slice(0, contextLimit)
        .reverse(),
    ].filter((r) => {
      if (seenHistoryIds.has(r.id)) return false;
      seenHistoryIds.add(r.id);
      return true;
    });

    const historyMessages: BuzzTurnContext['messages'] = rawHistoryRows
      .map((row) => {
        if ((row.id !== origin?.id && row.id !== request.id) || !row.attachments?.length) return row;
        const files = row.attachments.map((a) => `- ${a.name} (${a.mimeType}, ${a.url})`);
        return { ...row, content: [row.content, '[附件]', ...files].join('\n').trim() };
      })
      .filter(
        (row) =>
          row.card?.status !== 'running' &&
          row.content.trim().length > 0 &&
          !row.content.startsWith('正在向本地 Botmux') &&
          !row.content.startsWith('已在本地 Botmux 启动会话') &&
          !row.content.startsWith('主会话正忙，正在并行启动'),
      )
      .map((row) => ({
        sender: row.senderAgentId
          ? botNameMap.get(row.senderAgentId) || row.senderAgentId
          : userNameMap.get(row.senderUserId || '') || row.senderUserId || 'User',
        role: row.senderAgentId ? ('agent' as const) : ('human' as const),
        content: row.content,
      }));

    return {
      senderId,
      senderName,
      request,
      triggerAttachments,
      attachmentSourceId,
      attachmentNote,
      historyMessages,
    };
  }

  private async resolveSender(
    senderAgentId: string | null,
    senderUserId: string | null,
    botNameMap: Map<string, string>,
  ) {
    if (senderAgentId) {
      return { senderId: senderAgentId, senderName: botNameMap.get(senderAgentId) || senderAgentId };
    }
    const senderId = senderUserId || 'anonymous';
    const [senderUser] = await this.db
      .select({ id: authSchema.user.id, name: authSchema.user.name, email: authSchema.user.email })
      .from(authSchema.user)
      .where(eq(authSchema.user.id, senderId));
    return {
      senderId,
      senderName: senderUser ? this.authService.resolveDisplayName(senderUser.name, senderUser.email) : senderId,
    };
  }
}
