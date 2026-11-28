import { TurnLimiter } from '@bubx/agent/process';
import { readdir } from 'node:fs/promises';
import { normalizeServerUrl } from '@buzz-botmux/chat-client';
import type { BotTurnRequestedEvent } from '@buzz-botmux/chat-client';
import { attachmentInstructions } from './bridge-attachments';
import { startRuntimeBridge } from './bridge-core';
import type { GatewayOptions } from './bridge-provider';
import { openTurnJournal } from './bridge-turn-journal';
import type { DirectCliAgentConfig } from './config';
import { openSessions } from './direct-sessions';
import { executeCli } from './direct-adapters';
import { grokApprovals } from './direct-adapters/grok-approval';
import { GrokSessionNotFoundError } from './direct-adapters/grok-interactive';

function promptFor(event: BotTurnRequestedEvent, cli: DirectCliAgentConfig['cliId'], resume: boolean, inputs?: string[]) {
  const { content, attachments } = event.triggerMessage;
  const message = [
    content,
    ...(inputs ?? attachments.map((item) => `[附件] ${item.name} (${item.mimeType}) ${item.url}`)),
  ].join('\n');
  if (resume) return message;
  return [
    event.systemPrompt,
    cli === 'grok' ? '' : attachmentInstructions,
    event.history.length ? JSON.stringify(event.history) : '',
    message,
  ]
    .filter(Boolean)
    .join('\n\n');
}

export async function startDirectBridge(
  options: GatewayOptions,
  agents: DirectCliAgentConfig[],
  concurrency = 3,
  timeoutMs?: number,
) {
  const scope = normalizeServerUrl(options.serverUrl);
  const journal = openTurnJournal(scope, 'direct');
  const sessions = openSessions();
  const approvals = grokApprovals();
  return startRuntimeBridge(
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
        return agents.map((agent) => ({
          id: agent.externalId,
          name: agent.name,
          cliId: agent.cliId,
          workingDir: agent.workingDir,
          capabilities: agent.cliId === 'grok' && agent.permissionMode === 'workspace-write'
            ? ['progress_steps', 'interactive_ask'] : ['progress_steps'],
        }));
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
        const agent = agents.find((item) => item.externalId === (event.externalId || event.botId));
        if (!agent) throw new Error('Unknown local agent');
        if (!signal) throw new Error('Missing turn signal');
        signal.throwIfAborted();
        const session = sessions.get(bindingKey);
        const invoke = (id?: string) =>
          executeCli(agent, promptFor(event, agent.cliId, Boolean(id), files?.inputs), id, signal, progress, files, {
            requestPermission: (request, askSignal) => approvals.request(ctx, request, askSignal),
            onSession: (opened) => { if (opened !== id) sessions.set(bindingKey, opened); },
          });
        const reply = await invoke(session).catch((err) => {
          const missing = agent.cliId === 'grok' && agent.permissionMode === 'workspace-write'
            ? err instanceof GrokSessionNotFoundError
            : /(no conversation found with session id|(?:session|thread|rollout)[^\n]{0,100}(?:not found|does not exist)|no rollout found for thread)/i.test(err.message);
          if (!session || !missing) throw err;
          sessions.set(bindingKey);
          return invoke();
        });
        if (reply.sessionId) sessions.set(bindingKey, reply.sessionId);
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
}
