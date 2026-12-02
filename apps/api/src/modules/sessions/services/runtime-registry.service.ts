import { Injectable, OnModuleInit } from '@nestjs/common';
import type { BotmuxPendingAsk, BotmuxSession } from '@bubx/bot-adapters/runtimes/botmux/client';
import { BroadcastService } from '../../../realtime/broadcast.service.js';
import { BotmuxAgentAdapter } from '../../agents/adapters/botmux-agent.adapter.js';
import { AgentsService } from '../../agents/services/agents.service.js';
import { TurnStateService } from '../../agents/services/turn-state.service.js';
import { BootstrapService } from '../../bootstrap/bootstrap.service.js';
import { SessionAccessPolicy } from '../policies/session-access.policy.js';

@Injectable()
export class RuntimeRegistryService implements OnModuleInit {
  constructor(
    private readonly broadcast: BroadcastService,
    private readonly bootstrap: BootstrapService,
    private readonly agentsService: AgentsService,
    private readonly botmuxAdapter: BotmuxAgentAdapter,
    private readonly turnState: TurnStateService,
    private readonly sessionAccess: SessionAccessPolicy,
  ) {}

  onModuleInit(): void {
    this.broadcast.registerViewerProvider({
      listParticipants: (orgId) => this.agentsService.listParticipants(orgId),
      listSessionsForOrg: (orgId, viewerId, preloaded) =>
        this.sessionAccess.listSessionsForOrg(
          orgId,
          viewerId,
          preloaded as BotmuxSession[] | undefined,
        ),
      listAsksForOrg: (orgId, viewerId, preloaded) =>
        this.sessionAccess.listAsksForOrg(
          orgId,
          viewerId,
          preloaded as BotmuxPendingAsk[] | undefined,
        ),
    });

    this.bootstrap.registerRuntimeProvider({
      syncBotmuxAndSeedDefaults: () => this.agentsService.syncBotmuxAndSeedDefaults(),
      listParticipants: (orgId) => this.agentsService.listParticipants(orgId),
      listSessionsForOrg: (orgId, viewerId) =>
        this.sessionAccess.listSessionsForOrg(orgId, viewerId),
      listAsksForOrg: (orgId, viewerId) => this.sessionAccess.listAsksForOrg(orgId, viewerId),
      checkBotmuxHealth: () => this.botmuxAdapter.checkHealth(),
      listActiveWorkingTurns: (visibleChannelIds) =>
        this.turnState.listPublicWorkingTurns(visibleChannelIds),
    });

    this.agentsService.registerSessionProvider({
      listSessionsForOrg: (orgId, viewerId) =>
        this.sessionAccess.listSessionsForOrg(orgId, viewerId),
      listAsksForOrg: (orgId, viewerId) => this.sessionAccess.listAsksForOrg(orgId, viewerId),
      sessionChannelAccess: (sessionIds, orgId, viewerId) =>
        this.sessionAccess.sessionChannelAccess(sessionIds, orgId, viewerId),
    });
  }
}
