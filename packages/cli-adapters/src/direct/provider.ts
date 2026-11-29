import { TurnLimiter } from '@bubx/agent/process';
import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { normalizeServerUrl } from '@buzz-botmux/chat-client';
import type { BotTurnRequestedEvent } from '@buzz-botmux/chat-client';
import {
  executeCli, initialCliInstructions, isMissingCliSession, supportsPermissionRequests,
} from './execute.js';
import { explicitGatewayToken, startRuntimeBridge } from '../bridge/gateway.js';
import type { GatewayOptions, LocalAgentDescriptor } from '../bridge/provider.js';
import { openTurnJournal } from '../bridge/turn-journal.js';
import type { CliAgent, CliExecutionOptions } from './types.js';
import { openSessions } from './sessions.js';
import { grokApprovals } from './adapters/grok/approval.js';

export interface DirectCliAgentConfig extends CliAgent {
  externalId: string;
  name: string;
}

export type DirectBridgeOptions = GatewayOptions & Pick<CliExecutionOptions, 'workerCommand'>;

function descriptorFor(agent: DirectCliAgentConfig): LocalAgentDescriptor {
  return {
    id: agent.externalId,
    name: agent.name,
    cliId: agent.cliId,
    workingDir: agent.workingDir,
    description: agent.agent?.description,
    systemPrompt: agent.agent?.systemPrompt,
    capabilities: supportsPermissionRequests(agent)
      ? ['progress_steps', 'interactive_ask'] : ['progress_steps'],
  };
}

export function directInstructions(
  profile: DirectCliAgentConfig['agent'], serverRole: string | undefined, botTokenOnly: boolean,
) {
  // User provisioning syncs the role to Bubai, where later UI edits are authoritative.
  // A scoped bot token can only announce descriptive metadata; apply its local role here.
  const role = botTokenOnly ? profile?.systemPrompt ?? serverRole : serverRole;
  const skills = profile?.skills;
  const skillHint = skills?.length
    ? 'Use these skills when applicable and available locally: ' + skills.join(', ')
    : '';
  return [role, skillHint].filter(Boolean).join('\n\n');
}

function promptFor(event: BotTurnRequestedEvent, agent: DirectCliAgentConfig, instructions: string, resume: boolean, inputs?: string[]) {
  const { content, attachments } = event.triggerMessage;
  const message = [
    content,
    ...(inputs ?? attachments.map((item) => `[附件] ${item.name} (${item.mimeType}) ${item.url}`)),
  ].join('\n');
  if (resume) return message;
  return [
    instructions,
    initialCliInstructions(agent.cliId),
    event.history.length ? JSON.stringify(event.history) : '',
    message,
  ]
    .filter(Boolean)
    .join('\n\n');
}

export async function startDirectBridge(
  options: DirectBridgeOptions,
  agents: DirectCliAgentConfig[],
  concurrency = 3,
  timeoutMs?: number,
) {
  const scope = normalizeServerUrl(options.serverUrl);
  const journal = openTurnJournal(scope, 'direct', options.stateDir);
  const sessions = openSessions(options.stateDir);
  const approvals = grokApprovals();
  const botTokenOnly = Boolean(explicitGatewayToken(options));
  const configs = new Map(agents.map(agent => [agent.externalId, agent]));
  const bridge = await startRuntimeBridge(
    {
      ...options,
      limiter: options.limiter ?? new TurnLimiter(concurrency),
      onDisconnect(ids) {
        approvals.disconnected(ids);
        options.onDisconnect?.(ids);
      },
    },
    {
      async discoverAgents() {
        return agents.map(descriptorFor);
      },
      onAskAnswered: approvals.answered,
      prepareTurn(event) {
        return {
          stage: 'direct',
          messageId: event.replyTarget.messageId,
          agentId: event.botId,
          bindingKey: JSON.stringify([scope, event.botId, event.channel.id, event.threadId || '']),
          deadline: timeoutMs === undefined ? undefined : Date.now() + timeoutMs,
        };
      },
      async executeTurn(ctx) {
        const { initial, event, progress, files, signal } = ctx;
        if (!event) return { status: 'failed', content: '本地 CLI 进程因重启已中断' };
        const { bindingKey } = initial;
        const agent = configs.get(event.externalId || event.botId);
        if (!agent) throw new Error('Unknown local agent');
        if (!signal) throw new Error('Missing turn signal');
        signal.throwIfAborted();
        const instructions = directInstructions(agent.agent, event.systemPrompt, botTokenOnly);
        // A resumed CLI can retain the previous session's model, persona and permissions.
        // Start with the supplied conversation history whenever those settings change.
        const revision = createHash('sha256').update(JSON.stringify([
          agent.cliId, agent.executable, agent.workingDir, agent.permissionMode, agent.runtime, instructions,
        ])).digest('hex');
        const session = sessions.get(bindingKey, revision, !agent.runtime && !agent.agent && !instructions);
        const invoke = (id?: string) =>
          executeCli(agent, promptFor(event, agent, instructions, Boolean(id), files?.inputs), id, signal, progress, files, {
            workerCommand: options.workerCommand,
            requestPermission: (request, askSignal) => approvals.request(ctx, request, askSignal),
            onSession: (opened) => { if (opened !== id) sessions.set(bindingKey, opened, revision); },
          });
        const reply = await invoke(session).catch((err) => {
          if (!session || !isMissingCliSession(agent, err)) throw err;
          sessions.set(bindingKey);
          return invoke();
        });
        if (reply.sessionId) sessions.set(bindingKey, reply.sessionId, revision);
        if (files) {
          const outputs = await readdir(files.output, { withFileTypes: true });
          if (outputs.length > 16) throw new Error('Too many output artifacts');
          for (const item of outputs) {
            if (item.isFile()) files.artifacts.push({ path: item.name });
          }
        }
        return { status: 'completed', content: reply.content };
      },
      stop() {},
    },
    journal,
  );
  return {
    ...bridge,
    async reconfigure(next: DirectCliAgentConfig) {
      const previous = configs.get(next.externalId);
      if (!previous) throw new Error('Unknown local agent: ' + next.externalId);
      const before = descriptorFor(previous);
      const after = descriptorFor(next);
      if (JSON.stringify(before) !== JSON.stringify(after)) {
        await bridge.refreshAgent(after);
      }
      configs.set(next.externalId, next);
    },
  };
}
