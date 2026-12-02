import { Global, Module } from '@nestjs/common';
import { BroadcastService } from './broadcast.service.js';
import { BotWsGateway } from './gateways/bot-ws.gateway.js';
import { ChatWsGateway } from './gateways/chat-ws.gateway.js';
import { TerminalProxyWsGateway } from './gateways/terminal-proxy-ws.gateway.js';
import { RealtimeEventListener } from './realtime.listener.js';
import { WsUpgradeDispatcher } from './ws-upgrade.dispatcher.js';

@Global()
@Module({
  providers: [
    BroadcastService,
    ChatWsGateway,
    BotWsGateway,
    TerminalProxyWsGateway,
    WsUpgradeDispatcher,
    RealtimeEventListener,
  ],
  exports: [
    BroadcastService,
    ChatWsGateway,
    BotWsGateway,
    TerminalProxyWsGateway,
    WsUpgradeDispatcher,
  ],
})
export class RealtimeModule {}
