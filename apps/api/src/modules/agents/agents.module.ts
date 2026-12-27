import { Module } from '@nestjs/common';
import { ChannelsModule } from '../channels/channels.module.js';
import { HealthModule } from '../health/health.module.js';
import { MessagesModule } from '../messages/messages.module.js';
import { AgentDispatcherService } from './adapters/agent-dispatcher.service.js';
import { BotGatewayDelegationTracker } from './adapters/bot-gateway-delegation.adapter.js';
import { BotGatewayDisconnectGraceTracker } from './adapters/bot-gateway-disconnect-grace.adapter.js';
import { BotGatewayRuntimeTracker } from './adapters/bot-gateway-runtime.adapter.js';
import { BotGatewayStaticServeTracker } from './adapters/bot-gateway-static-serve.adapter.js';
import { BotGatewayThreadExportTracker } from './adapters/bot-gateway-thread-export.adapter.js';
import { BotGatewayTurnDeliveryTracker } from './adapters/bot-gateway-turn-delivery.adapter.js';
import { BotGatewayAdapter } from './adapters/bot-gateway.adapter.js';
import { BotmuxAgentAdapter } from './adapters/botmux-agent.adapter.js';
import { WebhookAgentAdapter } from './adapters/webhook-agent.adapter.js';
import { AgentsController } from './agents.controller.js';
import { AgentSchedulesController } from './agent-schedules.controller.js';
import { MessageRetryController } from './message-retry.controller.js';
import { MessageThreadExportController } from './message-thread-export.controller.js';
import { AgentDispatchListener } from './listeners/agent-dispatch.listener.js';
import { AgentMapper } from './mappers/agent.mapper.js';
import { AgentMentionPolicy } from './policies/agent-mention.policy.js';
import { AgentRuntimePolicy } from './policies/agent-runtime.policy.js';
import { StaticServeConfigPolicy } from './policies/static-serve-config.policy.js';
import { BotmuxTurnPollScheduler } from './schedulers/botmux-turn-poll.scheduler.js';
import { AgentSchedulesScheduler } from './schedulers/agent-schedules.scheduler.js';
import { AgentCapabilitiesService } from './services/agent-capabilities.service.js';
import { AgentProvisionService } from './services/agent-provision.service.js';
import { AgentRuntimeService } from './services/agent-runtime.service.js';
import { AgentScheduleRetentionService } from './services/agent-schedule-retention.service.js';
import { AgentScheduleRunnerService } from './services/agent-schedule-runner.service.js';
import { AgentScheduleSettlementService } from './services/agent-schedule-settlement.service.js';
import { AgentSchedulesService } from './services/agent-schedules.service.js';
import { AgentSeedService } from './services/agent-seed.service.js';
import { AgentsService } from './services/agents.service.js';
import { AntigravityResultService } from './services/antigravity-result.service.js';
import { BotmuxReconciliationService } from './services/botmux-reconciliation.service.js';
import { ChannelSharedContextService } from './services/channel-shared-context.service.js';
import { MessageThreadExportService } from './services/message-thread-export.service.js';
import { MentionRelayGuardService } from './services/mention-relay-guard.service.js';
import { ReplyPolicyService } from './services/reply-policy.service.js';
import { SmartGateService } from './services/smart-gate.service.js';
import { SteeredTurnTrackerService } from './services/steered-turn-tracker.service.js';
import { ToolPermissionTurnsService } from './services/tool-permission-turns.service.js';
import { TurnCancelService } from './services/turn-cancel.service.js';
import { TurnContextBuilderService } from './services/turn-context-builder.service.js';
import { TurnDispatchService } from './services/turn-dispatch.service.js';
import { TurnRetryService } from './services/turn-retry.service.js';
import { TurnReactionsService } from './services/turn-reactions.service.js';
import { TurnSettlementService } from './services/turn-settlement.service.js';
import { TurnStateService } from './services/turn-state.service.js';

@Module({
  imports: [ChannelsModule, MessagesModule, HealthModule],
  controllers: [
    AgentsController,
    AgentSchedulesController,
    MessageRetryController,
    MessageThreadExportController,
  ],
  providers: [
    WebhookAgentAdapter,
    BotmuxAgentAdapter,
    BotGatewayRuntimeTracker,
    BotGatewayStaticServeTracker,
    BotGatewayThreadExportTracker,
    BotGatewayDelegationTracker,
    BotGatewayDisconnectGraceTracker,
    BotGatewayTurnDeliveryTracker,
    BotGatewayAdapter,
    AgentDispatcherService,
    AgentMentionPolicy,
    AgentRuntimePolicy,
    StaticServeConfigPolicy,
    AgentMapper,
    TurnReactionsService,
    SteeredTurnTrackerService,
    ToolPermissionTurnsService,
    AntigravityResultService,
    TurnStateService,
    AgentScheduleSettlementService,
    TurnSettlementService,
    BotmuxReconciliationService,
    ChannelSharedContextService,
    TurnContextBuilderService,
    MentionRelayGuardService,
    TurnDispatchService,
    TurnCancelService,
    TurnRetryService,
    AgentSeedService,
    AgentsService,
    AgentRuntimeService,
    MessageThreadExportService,
    AgentCapabilitiesService,
    AgentProvisionService,
    ReplyPolicyService,
    SmartGateService,
    AgentDispatchListener,
    BotmuxTurnPollScheduler,
    AgentScheduleRetentionService,
    AgentScheduleRunnerService,
    AgentSchedulesService,
    AgentSchedulesScheduler,
  ],
  exports: [
    WebhookAgentAdapter,
    BotmuxAgentAdapter,
    BotGatewayRuntimeTracker,
    BotGatewayStaticServeTracker,
    BotGatewayThreadExportTracker,
    BotGatewayDelegationTracker,
    BotGatewayDisconnectGraceTracker,
    BotGatewayTurnDeliveryTracker,
    BotGatewayAdapter,
    AgentDispatcherService,
    AgentMentionPolicy,
    AgentRuntimePolicy,
    StaticServeConfigPolicy,
    AgentMapper,
    TurnReactionsService,
    SteeredTurnTrackerService,
    ToolPermissionTurnsService,
    TurnStateService,
    AgentScheduleSettlementService,
    TurnSettlementService,
    ChannelSharedContextService,
    TurnContextBuilderService,
    MentionRelayGuardService,
    TurnDispatchService,
    TurnCancelService,
    TurnRetryService,
    AgentSeedService,
    AgentsService,
    MessageThreadExportService,
    AgentCapabilitiesService,
    AgentScheduleRetentionService,
    AgentScheduleRunnerService,
    AgentSchedulesService,
    ReplyPolicyService,
    SmartGateService,
  ],
})
export class AgentsModule {}
