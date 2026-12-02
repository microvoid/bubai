import { normalizeServerUrl } from '@buzz-botmux/chat-client';
import { startRuntimeBridge } from '../../transports/gateway/gateway.js';
import type { GatewayOptions } from '../../transports/gateway/provider.js';
import { openTurnJournal } from '../../transports/gateway/turn-journal.js';
import { BotmuxClient, type BotmuxBot } from './client/index.js';
import { createBotmuxTurns, type BotmuxTurnOptions } from './turn.js';

export interface BotmuxBridgeOptions extends GatewayOptions, Omit<BotmuxTurnOptions, 'stateDir' | 'sessionScope'> {
  botmuxEndpoint: string;
  botmuxToken?: string;
  botIds?: string[];
}

const BOTMUX_CAPABILITIES = [
  'progress_steps',
  'interactive_ask',
  'terminal_attach',
  'session_control',
];

/**
 * Bridge local Botmux daemon into BubAI via the unified `BubaiClient` SDK:
 * - Supports strict auth (`BUBAI_AUTH_REQUIRED=true`):
 *   - If given a human session token, provisions each local Botmux bot via `/api/agents/provision`
 *     with `issueKey: true, keyScope: 'bot'`, and connects `/ws/bot` using each bot's issued `bot_` key.
 *   - If given an explicit `bot_` / `bot-server_` key (or legacy static token in dev mode), connects
 *     directly to `/ws/bot` with that credential.
 * - Resumes turn dispatch, polling, and delivery from the local journal after restart.
 */
export async function startBotmuxBridge(options: BotmuxBridgeOptions): Promise<{
  stop: () => void;
  agentIds: string[];
}> {
  const botmux = new BotmuxClient(options.botmuxEndpoint, options.botmuxToken);
  const controller = new AbortController();

  const requestedIds = new Set(options.botIds);
  if (options.botIds && requestedIds.size === 0) {
    throw new Error('Specify at least one Botmux bot ID');
  }
  const discoveredBots: BotmuxBot[] = await botmux.getBots();
  const missingIds = [...requestedIds].filter((id) => !discoveredBots.some((bot) => bot.larkAppId === id));
  if (missingIds.length > 0) {
    throw new Error('Botmux bot IDs not found: ' + missingIds.join(', '));
  }
  const bots = requestedIds.size > 0
    ? discoveredBots.filter((bot) => requestedIds.has(bot.larkAppId))
    : discoveredBots;
  if (bots.length === 0) throw new Error('No Botmux bots found. Check that the Botmux dashboard is running.');
  const normalizedServer = normalizeServerUrl(options.serverUrl);
  const journal = openTurnJournal(normalizedServer, botmux.getEndpoint(), options.stateDir);

  return startRuntimeBridge(options, {
    async discoverAgents() {
      return bots.map(bot => ({ id: bot.larkAppId, name: bot.botName, cliId: bot.cliId,
        workingDir: bot.workingDir, capabilities: BOTMUX_CAPABILITIES }));
    },
    ...createBotmuxTurns(
      botmux,
      bots,
      journal,
      { ...options, sessionScope: `${normalizedServer}|${botmux.getEndpoint()}` },
      controller.signal,
    ),
    onAskAnswered: answer => { void botmux.answerAsk(answer); },
    stop: () => controller.abort(),
  }, journal);
}
