import { Inject, Injectable } from '@nestjs/common';
import type { ChatPrismaClient } from '@buzz-botmux/db';
import { PRISMA_CLIENT } from '../../../common/constants/injection-tokens.js';
import { AppConfigService } from '../../../config/app-config.service.js';
import { AgentDispatcherService } from '../adapters/agent-dispatcher.service.js';

@Injectable()
export class AgentSeedService {
  private seededDefaults = false;

  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    private readonly config: AppConfigService,
    private readonly dispatcher: AgentDispatcherService,
  ) {}

  async syncBotmuxAndSeedDefaults(): Promise<void> {
    if (this.seededDefaults) return;
    this.seededDefaults = true;
    const { owner } = await this.dispatcher.syncBotmuxAgents();
    if (this.config.authRequired) return;

    const ownerName = owner?.ok && owner.name ? owner.name : 'Owner';
    const ownerAvatar = owner?.ok ? (owner.avatarUrl ?? null) : null;

    await this.prisma.user.upsert({
      where: { id: 'u-owner' },
      create: {
        id: 'u-owner',
        name: ownerName,
        email: 'owner@local.bubai',
        emailVerified: true,
        image: ownerAvatar,
        kind: 'HUMAN',
      },
      update: { name: ownerName, image: ownerAvatar, updatedAt: new Date() },
    });

    const existingChannel = await this.prisma.channel.findFirst({ select: { id: true } });
    if (!existingChannel) {
      await this.prisma.channel.createMany({
        data: [
          {
            name: 'general',
            topic: '团队与 Agent 实时协作频道',
            kind: 'channel',
            createdByUserId: 'u-owner',
          },
          {
            name: 'dev-tasks',
            topic: '研发任务协作（@Agent 直接触发协作会话）',
            kind: 'channel',
            createdByUserId: 'u-owner',
          },
        ],
        skipDuplicates: true,
      });
    }
  }
}
