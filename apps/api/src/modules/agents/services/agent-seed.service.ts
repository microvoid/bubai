import { Inject, Injectable } from '@nestjs/common';
import { authSchema } from '@bubai/auth';
import { channels, type ChatDb } from '@buzz-botmux/db';
import { DRIZZLE_DB } from '../../../common/constants/injection-tokens.js';
import { AppConfigService } from '../../../config/app-config.service.js';
import { AgentDispatcherService } from '../adapters/agent-dispatcher.service.js';

@Injectable()
export class AgentSeedService {
  private seededDefaults = false;

  constructor(
    @Inject(DRIZZLE_DB) private readonly db: ChatDb,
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

    await this.db
      .insert(authSchema.user)
      .values({
        id: 'u-owner',
        name: ownerName,
        email: 'owner@local.bubai',
        emailVerified: true,
        image: ownerAvatar,
        kind: 'HUMAN',
      })
      .onConflictDoUpdate({
        target: authSchema.user.id,
        set: { name: ownerName, image: ownerAvatar, updatedAt: new Date() },
      });

    const existingChannels = await this.db.select({ id: channels.id }).from(channels).limit(1);
    if (existingChannels.length === 0) {
      await this.db
        .insert(channels)
        .values([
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
        ])
        .onConflictDoNothing();
    }
  }
}
