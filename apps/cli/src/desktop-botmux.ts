import { createHash } from 'node:crypto';
import { BotmuxClient } from '@bubx/bot-adapters/runtimes/botmux/client';
import { withAgentAddLock } from './agent-add-lock';
import { loadCliConfig, saveCliConfig } from './config';

export interface DesktopBotmuxAgentConfig {
  id: string;
  endpoint: string;
  botId: string;
  name: string;
  cwd: string | null;
  channel?: string;
  autoReply: boolean;
}

type Flags = Record<string, string | boolean>;

/** Local CLI credentials may only be sent to the user's loopback dashboard. */
export function normalizeDesktopBotmuxEndpoint(raw: string): string {
  let endpoint: URL;
  try { endpoint = new URL(raw); } catch { throw new Error('Enter a local Botmux HTTP address'); }
  if (!['http:', 'https:'].includes(endpoint.protocol) ||
      !['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname) || endpoint.username || endpoint.password ||
      endpoint.search || endpoint.hash || endpoint.pathname !== '/') {
    throw new Error('Botmux must use a loopback HTTP origin, for example http://127.0.0.1:7891');
  }
  return endpoint.origin;
}

async function discover(endpoint: string) {
  const client = new BotmuxClient(endpoint);
  const health = await client.checkHealth();
  if (!health.connected || !health.authenticated) {
    throw new Error('Cannot connect to Botmux. Start its dashboard and sign in locally, then retry. ' + health.detail);
  }
  return (await client.getBots()).map(bot => ({
    botId: bot.larkAppId, name: bot.botName, cli: bot.cliId, cwd: bot.workingDir, online: bot.online,
  }));
}

export async function desktopBotmuxCommand(command: string, args: string[], flags: Flags) {
  if (command === 'botmux-remove') return withAgentAddLock(async () => {
    const config = loadCliConfig();
    const before = config.desktopBotmuxAgents ?? [];
    const after = before.filter(agent => agent.id !== args[0]);
    if (before.length === after.length) return false;
    saveCliConfig({ desktopBotmuxAgents: after });
    return true;
  });
  const endpoint = normalizeDesktopBotmuxEndpoint(typeof flags.endpoint === 'string' ? flags.endpoint.trim() : 'http://127.0.0.1:7891');
  if (command === 'botmux-list') {
    // Configured entries remain visible when another endpoint has been selected.
    const configured = loadCliConfig().desktopBotmuxAgents ?? [];
    if (flags['configured-only']) return { available: [], configured };
    return { available: await discover(endpoint), configured };
  }
  if (command === 'botmux-add') return withAgentAddLock(async () => {
    if (typeof flags['bot-id'] !== 'string' || !flags['bot-id'].trim()) throw new Error('Choose a Botmux agent');
    const bots = await discover(endpoint);
    const bot = bots.find(item => item.botId === flags['bot-id']);
    if (!bot) throw new Error('This Botmux agent is no longer available. Refresh the list.');
    const config = loadCliConfig();
    if (!config.serverUrl || !config.token) throw new Error('Sign in before connecting Botmux');
    const agents = config.desktopBotmuxAgents ?? [];
    const id = 'botmux-' + createHash('sha256').update(`${endpoint}\n${bot.botId}`).digest('hex').slice(0, 24);
    const agent: DesktopBotmuxAgentConfig = {
      id, endpoint, botId: bot.botId, name: bot.name, cwd: bot.cwd,
      ...(typeof flags.channel === 'string' && flags.channel.trim() ? { channel: flags.channel.trim() } : {}),
      autoReply: flags['auto-reply'] === true,
    };
    const existing = agents.find(item => item.botId === bot.botId);
    if (existing && (existing.endpoint !== agent.endpoint || existing.channel !== agent.channel || existing.autoReply !== agent.autoReply)) {
      throw new Error('This Botmux agent is already connected with different settings. Disconnect it before changing its binding.');
    }
    if (!existing) saveCliConfig({ desktopBotmuxAgents: [...agents, agent] });
    return existing ?? agent;
  });
  throw new Error('Unknown desktop Botmux command');
}
