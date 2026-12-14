import { randomUUID } from 'node:crypto';
import type { ChatPrismaClient, Prisma } from '@bubai/db';
import {
  BadGatewayException, BadRequestException, ForbiddenException, HttpException,
  Inject, Injectable, Logger, Optional,
} from '@nestjs/common';
import { PRISMA_CLIENT, UPLOAD_STORAGE } from '../../common/constants/injection-tokens.js';
import { UUID_REGEX } from '../../common/constants/patterns.js';
import { AttachmentUrlPolicy } from '../../common/security/attachment-url.policy.js';
import { AppConfigService } from '../../config/app-config.service.js';
import type { UploadStorage } from '../../storage/upload-storage.interface.js';
import { ChannelAccessPolicy } from '../channels/policies/channel-access.policy.js';
import { BridgeChatPolicy } from './bridge-chat-policy.policy.js';
import type { ImBridgeAdapter, ImBridgeInstallationContext, ImBridgePlatform } from './im-bridge-adapter.interface.js';
import { ImBridgeAdapterRegistry } from './im-bridge-adapter-registry.service.js';
import { ImBridgeOutboundPolicy, type OutboundUploadAuthRecord } from './im-bridge-outbound.policy.js';
import { ImBridgeProactivePolicy } from './im-bridge-proactive.policy.js';

export interface AuthorizedImChatSummary {
  id: string; installationId: string; installationName: string; platform: string;
  externalChatId: string; name: string; chatType: string; syncMode: string;
  bubChannelId: string; lastActivityAt: string | null;
}

export interface SendProactiveImInput {
  bindingId?: string; externalChatId?: string; chatName?: string; chat?: string;
  platform?: string; installationId?: string; content?: string;
  attachments?: Array<Record<string, unknown>>; idempotencyKey?: string;
}

export interface SendProactiveImResult {
  ok: true; replayed: boolean; bindingId: string; installationId: string;
  platform: string; externalChatId: string; chatName: string; deliveryId: string;
  externalMessageId?: string; messageId?: string; sentAttachments?: number;
}

type BindingRow = NonNullable<Awaited<ReturnType<ChatPrismaClient['externalChannelBinding']['findFirst']>>>;
type InstallationRow = NonNullable<Awaited<ReturnType<ChatPrismaClient['workshopInstallation']['findUnique']>>>;
type BindingWithInstallation = BindingRow & { installation: InstallationRow };
interface AuthorizedCandidate { binding: BindingWithInstallation; installation: InstallationRow; adapter: ImBridgeAdapter; }

@Injectable()
export class ImBridgeProactiveService {
  private readonly logger = new Logger(ImBridgeProactiveService.name);

  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    private readonly registry: ImBridgeAdapterRegistry,
    @Optional() private readonly config?: AppConfigService,
    @Optional() private readonly channelAccess?: ChannelAccessPolicy,
    @Optional() private readonly attachmentUrlPolicy?: AttachmentUrlPolicy,
    @Optional() @Inject(UPLOAD_STORAGE) private readonly storage?: UploadStorage,
  ) {}

  private async isBotChannelMember(channelId: string, botId: string): Promise<boolean> {
    if (this.channelAccess) return this.channelAccess.isBotChannelMember(channelId, botId);
    const member = await this.prisma.channelMember.findFirst({ where: { channelId, agentId: botId }, select: { id: true } });
    return Boolean(member);
  }

  private async loadBotProfile(botId: string) {
    if (typeof this.prisma.agentProfile?.findUnique !== 'function') return null;
    return this.prisma.agentProfile.findUnique({ where: { agentId: botId }, select: { organizationId: true, archived: true } });
  }

  private async loadAuthorizedCandidates(
    botId: string,
    opts?: { platform?: string; installationId?: string },
  ): Promise<AuthorizedCandidate[]> {
    const cleanBotId = botId.trim();
    if (!cleanBotId) throw new BadRequestException('botId is required');
    const profile = await this.loadBotProfile(cleanBotId);
    if (profile?.archived === true) throw new ForbiddenException('Bot is archived');
    const platform = opts?.platform?.trim() || undefined;
    const installationId = opts?.installationId?.trim() || undefined;
    if (installationId && !UUID_REGEX.test(installationId)) return [];

    const rows = (await this.prisma.externalChannelBinding.findMany({
      where: {
        enabled: true,
        installation: { enabled: true },
        ...(platform ? { platform } : {}),
        ...(installationId ? { installationId } : {}),
        OR: [{ botId: cleanBotId }, { botId: null, installation: { botId: cleanBotId } }],
      },
      include: { installation: true },
      orderBy: [{ lastActivityAt: { sort: 'desc', nulls: 'last' } }, { createdAt: 'desc' }],
    })) as BindingWithInstallation[];

    const authRequired = Boolean(this.config?.authRequired);
    const authorized: AuthorizedCandidate[] = [];
    for (const row of rows) {
      const inst = row.installation;
      if (!row.enabled || !inst?.enabled || (row.botId ?? inst.botId) !== cleanBotId) continue;
      if (!ImBridgeProactivePolicy.matchesBotOrg(profile, inst.organizationId ?? null, authRequired)) continue;
      const adapter = this.registry.getByPluginId(inst.pluginId);
      if (!adapter || typeof adapter.sendProactive !== 'function' || adapter.platform !== row.platform) continue;
      if (adapter.supportsProactiveChat?.(row.externalChatId) === false) continue;
      authorized.push({ binding: row, installation: inst, adapter });
    }
    return authorized;
  }

  private async authorizeProactiveUpload(
    upload: OutboundUploadAuthRecord | null,
    installationOrgId: string | null,
    botId: string,
  ): Promise<void> {
    if (!upload) throw new ForbiddenException('Attachment upload not found or not authorized');
    if ((upload.organizationId ?? null) !== (installationOrgId ?? null)) {
      throw new ForbiddenException('Attachment does not belong to this workspace');
    }
    if (upload.privateChannelId && !(await this.isBotChannelMember(upload.privateChannelId, botId))) {
      throw new ForbiddenException('Bot is not authorized to access this private channel attachment');
    }
  }

  private async recordProactiveLog(params: {
    installation: ImBridgeInstallationContext; platform: ImBridgePlatform; deliveryId: string;
    turnId?: string; httpStatus: number; latencyMs: number; ok: boolean;
    requestPreview?: string; error?: string;
  }): Promise<void> {
    await this.prisma.workshopDeliveryLog.create({
      data: {
        organizationId: params.installation.organizationId,
        installationId: params.installation.id,
        direction: 'outbound',
        eventType: `bridge.${params.platform}.proactive`,
        deliveryId: params.deliveryId,
        ...(params.turnId ? { turnId: params.turnId } : {}),
        httpStatus: params.httpStatus,
        latencyMs: params.latencyMs,
        attempt: 1,
        ok: params.ok,
        ...(params.requestPreview ? { requestPreview: params.requestPreview.slice(0, 500) } : {}),
        ...(params.error ? { error: params.error.slice(0, 500) } : {}),
      },
    });
  }

  private async persistIsolatedAuditMessage(params: {
    binding: BindingRow; installationId: string; platform: ImBridgePlatform; botId: string;
    content: string; rawAttachments: unknown[]; externalMessageId?: string;
  }): Promise<string | undefined> {
    if (params.binding.syncMode !== 'isolated_bridge' || !params.binding.bubChannelId) return undefined;
    const bridgeChannel = await this.prisma.channel.findUnique({
      where: { id: params.binding.bubChannelId },
      select: { id: true, kind: true, archived: true },
    });
    if (!bridgeChannel || bridgeChannel.archived || bridgeChannel.kind !== 'bridge') return undefined;
    const saved = await this.prisma.message.create({
      data: {
        channelId: bridgeChannel.id,
        senderAgentId: params.botId,
        content: params.content,
        ...(params.rawAttachments.length > 0 ? { attachments: params.rawAttachments as unknown as Prisma.InputJsonValue } : {}),
        adapterMeta: {
          bridge: {
            provider: params.platform,
            installationId: params.installationId,
            externalChatId: params.binding.externalChatId,
            ...(params.externalMessageId ? { externalMessageId: params.externalMessageId } : {}),
            proactive: true,
          },
        } as unknown as Prisma.InputJsonValue,
      },
      select: { id: true },
    });
    return saved.id;
  }

  async listAuthorizedChats(
    botId: string,
    opts?: { platform?: string; installationId?: string },
  ): Promise<AuthorizedImChatSummary[]> {
    const candidates = await this.loadAuthorizedCandidates(botId, opts);
    return candidates.map(({ binding, installation }) => ({
      id: binding.id,
      installationId: binding.installationId,
      installationName: installation.name,
      platform: binding.platform,
      externalChatId: binding.externalChatId,
      name: binding.externalChatName?.trim() || binding.externalChatId,
      chatType: binding.chatType,
      syncMode: binding.syncMode,
      bubChannelId: binding.bubChannelId,
      lastActivityAt: binding.lastActivityAt?.toISOString() ?? null,
    }));
  }

  async sendProactiveToChat(botId: string, input: SendProactiveImInput): Promise<SendProactiveImResult> {
    const cleanBotId = botId.trim();
    if (!cleanBotId) throw new BadRequestException('botId is required');
    const content = typeof input.content === 'string' ? input.content.trim() : '';
    const rawAttachments = Array.isArray(input.attachments) ? input.attachments : [];
    if (!content && rawAttachments.length === 0) throw new BadRequestException('content or attachments required');
    if (rawAttachments.length > 0) {
      (this.attachmentUrlPolicy ?? new AttachmentUrlPolicy(this.config)).assertAllSafe(rawAttachments);
    }

    const candidates = await this.loadAuthorizedCandidates(cleanBotId, {
      platform: input.platform,
      installationId: input.installationId,
    });
    const { binding, installation, adapter } = ImBridgeProactivePolicy.resolveTargetCandidate(candidates, input);
    const chatName = binding.externalChatName?.trim() || binding.externalChatId;
    const explicitKey = input.idempotencyKey?.trim() || undefined;

    const deliveryId = explicitKey ? `proactive:${binding.id}:${explicitKey}` : `proactive:${randomUUID()}`;

    if (explicitKey) {
      const existing = await this.prisma.workshopDeliveryLog.findFirst({
        where: { installationId: installation.id, direction: 'outbound', deliveryId, ok: true },
        select: { deliveryId: true },
      });
      if (existing) {
        return {
          ok: true, replayed: true, bindingId: binding.id, installationId: installation.id,
          platform: binding.platform, externalChatId: binding.externalChatId, chatName,
          deliveryId: existing.deliveryId,
        };
      }
    }

    const attachments = rawAttachments.length > 0
      ? await ImBridgeOutboundPolicy.loadOutboundAttachments({
          prisma: this.prisma,
          storage: this.storage,
          rawAttachments,
          authorizeUpload: (upload) => this.authorizeProactiveUpload(upload, installation.organizationId ?? null, cleanBotId),
        })
      : [];
    if (!content && attachments.length === 0) {
      throw new BadRequestException(`Failed to load any of ${rawAttachments.length} outbound attachment(s)`);
    }

    const resolvedPolicy = BridgeChatPolicy.resolveEffectivePolicy(installation.configJson, binding.policyJson);
    const started = Date.now();
    try {
      const { httpStatus, externalMessageId } = await adapter.sendProactive!(installation, {
        chatId: binding.externalChatId,
        content,
        ...(attachments.length > 0 ? { attachments } : {}),
        ...(adapter.platform === 'feishu' ? { uuid: ImBridgeProactivePolicy.buildFeishuDeliveryUuid(deliveryId) } : {}),
        ...(resolvedPolicy.replyMode !== 'interactive_card' ? { replyMode: resolvedPolicy.replyMode } : {}),
      });
      await this.recordProactiveLog({
        installation, platform: adapter.platform, deliveryId, httpStatus,
        latencyMs: Date.now() - started, ok: true, requestPreview: content || `[${attachments.length} attachment(s)]`,
      });
      await this.prisma.externalChannelBinding.update({
        where: { id: binding.id },
        data: { lastActivityAt: new Date(), updatedAt: new Date() },
      }).catch((err) => {
        this.logger.warn(`Failed to touch binding.lastActivityAt for ${binding.id}: ${err instanceof Error ? err.message : String(err)}`);
      });
      const bubMessageId = await this.persistIsolatedAuditMessage({
        binding, installationId: installation.id, platform: adapter.platform, botId: cleanBotId,
        content, rawAttachments, externalMessageId,
      }).catch((err) => {
        this.logger.warn(`Failed to persist proactive audit message for binding=${binding.id}: ${err instanceof Error ? err.message : String(err)}`);
        return undefined;
      });
      return {
        ok: true, replayed: false, bindingId: binding.id, installationId: installation.id,
        platform: binding.platform, externalChatId: binding.externalChatId, chatName, deliveryId,
        ...(externalMessageId ? { externalMessageId } : {}),
        ...(bubMessageId ? { messageId: bubMessageId } : {}),
        sentAttachments: attachments.length,
      };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Failed to send proactive ${adapter.platform} message for bot=${cleanBotId} chat=${binding.externalChatId}: ${errMsg}`);
      await this.recordProactiveLog({
        installation, platform: adapter.platform, deliveryId, httpStatus: 0,
        latencyMs: Date.now() - started, ok: false, error: errMsg,
      });
      if (err instanceof HttpException) throw err;
      throw new BadGatewayException(errMsg);
    }
  }

  async maybeDispatchScheduledBridgeMessage(
    channelId: string,
    payload: Record<string, unknown>,
    agentMsg?: { senderAgentId?: string | null; content?: string | null; attachments?: unknown; adapterMeta?: unknown } | null,
  ): Promise<boolean> {
    const messageId = typeof payload.id === 'string' ? payload.id.trim() : '';
    if (!messageId || !UUID_REGEX.test(messageId) || !UUID_REGEX.test(channelId)) return false;
    const senderId = (typeof agentMsg?.senderAgentId === 'string' && agentMsg.senderAgentId.trim())
      || (typeof payload.senderId === 'string' && payload.senderId.trim()) || '';
    if (!senderId) return false;
    const content = (typeof payload.content === 'string' ? payload.content.trim() : '')
      || (typeof agentMsg?.content === 'string' ? agentMsg.content.trim() : '');
    const rawAttachments = Array.isArray(agentMsg?.attachments) ? agentMsg.attachments
      : Array.isArray(payload.attachments) ? payload.attachments : [];
    if (!content && rawAttachments.length === 0) return false;
    if (typeof this.prisma.agentScheduleRun?.findFirst !== 'function') return false;

    const scheduleRun = await this.prisma.agentScheduleRun.findFirst({
      where: { status: 'completed', OR: [{ messageId }, { turnId: messageId }] },
      include: { schedule: true },
    });
    const schedule = scheduleRun?.schedule;
    if (!schedule || schedule.silent !== false || schedule.channelId !== channelId || schedule.botId !== senderId) {
      return false;
    }

    const channel = await this.prisma.channel.findUnique({ where: { id: channelId }, select: { id: true, kind: true, archived: true } });
    if (!channel || channel.archived || channel.kind !== 'bridge') return false;
    const botProfile = await this.loadBotProfile(senderId);
    if (botProfile?.archived === true) return false;

    const binding = (await this.prisma.externalChannelBinding.findFirst({
      where: { bubChannelId: channelId, syncMode: 'isolated_bridge', enabled: true, installation: { enabled: true } },
      include: { installation: true },
    })) as BindingWithInstallation | null;
    if (!binding || !binding.installation?.enabled) return false;
    const installation = binding.installation;
    if ((binding.botId ?? installation.botId) !== senderId) return false;
    if (!ImBridgeProactivePolicy.matchesBotOrg(botProfile, installation.organizationId ?? null, Boolean(this.config?.authRequired))) {
      return false;
    }

    const adapter = this.registry.getByPluginId(installation.pluginId);
    if (!adapter || typeof adapter.sendProactive !== 'function' || adapter.platform !== binding.platform) return false;
    if (adapter.supportsProactiveChat?.(binding.externalChatId) === false) return false;

    const alreadySent = await this.prisma.workshopDeliveryLog.findFirst({
      where: { installationId: installation.id, direction: 'outbound', deliveryId: messageId, ok: true },
      select: { id: true },
    });
    if (alreadySent) return false;

    const attachments = await ImBridgeOutboundPolicy.loadOutboundAttachments({ prisma: this.prisma, storage: this.storage, rawAttachments });
    if (!content && attachments.length === 0) {
      const error = `Scheduled attachment-only push could not load any of ${rawAttachments.length} attachment(s)`;
      this.logger.warn(`Failed to load ${adapter.platform} scheduled attachments for message=${messageId}: ${error}`);
      await this.recordProactiveLog({ installation, platform: adapter.platform, deliveryId: messageId, turnId: messageId, httpStatus: 0, latencyMs: 0, ok: false, error });
      return false;
    }

    const resolvedPolicy = BridgeChatPolicy.resolveEffectivePolicy(installation.configJson, binding.policyJson);
    const started = Date.now();
    try {
      const { httpStatus, externalMessageId } = await adapter.sendProactive(installation, {
        chatId: binding.externalChatId,
        content,
        ...(attachments.length > 0 ? { attachments } : {}),
        ...(adapter.platform === 'feishu' ? { uuid: ImBridgeProactivePolicy.buildFeishuDeliveryUuid(messageId) } : {}),
        ...(resolvedPolicy.replyMode !== 'interactive_card' ? { replyMode: resolvedPolicy.replyMode } : {}),
      });
      if (externalMessageId && typeof this.prisma.message?.update === 'function') {
        try {
          await this.prisma.message.update({
            where: { id: messageId },
            data: {
              adapterMeta: ImBridgeOutboundPolicy.mergeOutboundBridgeMeta(agentMsg?.adapterMeta, {
                provider: adapter.platform, installationId: installation.id,
                externalChatId: binding.externalChatId, externalMessageId, proactive: true,
              }) as never,
            },
          });
        } catch (metaErr) {
          this.logger.warn(`Failed to persist externalMessageId on scheduled message ${messageId}: ${metaErr instanceof Error ? metaErr.message : String(metaErr)}`);
        }
      }
      await this.prisma.externalChannelBinding.update({
        where: { id: binding.id },
        data: { lastActivityAt: new Date(), updatedAt: new Date() },
      }).catch((err) => {
        this.logger.warn(`Failed to touch binding.lastActivityAt for ${binding.id}: ${err instanceof Error ? err.message : String(err)}`);
      });
      await this.recordProactiveLog({
        installation, platform: adapter.platform, deliveryId: messageId, turnId: messageId,
        httpStatus, latencyMs: Date.now() - started, ok: true, requestPreview: content || `[${attachments.length} attachment(s)]`,
      });
      return true;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Failed to send scheduled ${adapter.platform} message for channel=${channelId}: ${errMsg}`);
      await this.recordProactiveLog({
        installation, platform: adapter.platform, deliveryId: messageId, turnId: messageId,
        httpStatus: 0, latencyMs: Date.now() - started, ok: false, error: errMsg,
      });
      return false;
    }
  }
}
