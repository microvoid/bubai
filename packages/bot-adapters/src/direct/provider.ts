import { TurnLimiter } from '@bubx/agent/process';
import { readdir } from 'node:fs/promises';
import { normalizeServerUrl } from '@buzz-botmux/chat-client';
import type { BotTurnRequestedEvent } from '@buzz-botmux/chat-client';
import {
  executeCli, initialCliInstructions, isMissingCliSession,
} from './execute.js';
import { startRuntimeBridge } from '../bridge/gateway.js';
import type { GatewayOptions } from '../bridge/provider.js';
import { openTurnJournal } from '../bridge/turn-journal.js';
import type { CliAgent, CliExecutionOptions } from './types.js';
import { openSessions } from './sessions.js';

export interface DirectCliAgentConfig extends CliAgent {
  externalId: string;
  name: string;
}

export type DirectBridgeOptions = GatewayOptions & Pick<CliExecutionOptions, 'workerCommand'>;

export function buildDirectTurnPrompt(
  event: BotTurnRequestedEvent,
  cli: DirectCliAgentConfig['cliId'],
  resume: boolean,
  inputs?: string[],
) {
  const { content, attachments, senderName } = event.triggerMessage;
  const message = [
    content,
    ...(inputs ?? attachments.map((item) => `[附件] ${item.name} (${item.mimeType}) ${item.url}`)),
  ]
    .filter(Boolean)
    .join('\n');

  const trimmedSystemPrompt = !resume ? event.systemPrompt?.trim() : undefined;
  const initialGuide = !resume ? initialCliInstructions(cli) : '';
  const channelParts = [
    `频道: ${event.channel.name} (${event.channel.kind})`,
    event.channel.topic?.trim() ? `主题: ${event.channel.topic.trim()}` : '',
    event.threadId ? `话题: ${event.threadId}` : '',
  ].filter(Boolean);

  const historyBlock = event.history.length
    ? [
        '会话历史仅供理解上下文，请根据下面的最新消息回复。',
        '如果最新消息只是在呼叫你，同一人紧接在前面有尚未得到回复的提问，请接着回答。',
        `[近期会话历史]\n${JSON.stringify(event.history)}`,
      ].join('\n')
    : '';

  const senderHeader = senderName?.trim()
    ? `用户 ${senderName.trim()} 发送了消息：\n${message}`
    : message;

  return [
    trimmedSystemPrompt ? `[Agent System Prompt]\n${trimmedSystemPrompt}` : '',
    initialGuide,
    `[会话上下文] ${channelParts.join(' | ')}`,
    historyBlock,
    senderHeader,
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
  return startRuntimeBridge(
    {
      ...options,
      limiter: options.limiter ?? new TurnLimiter(concurrency),
    },
    {
      async discoverAgents() {
        return agents.map((agent) => ({
          id: agent.externalId,
          name: agent.name,
          cliId: agent.cliId,
          workingDir: agent.workingDir,
          capabilities: ['progress_steps'],
        }));
      },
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
          executeCli(agent, buildDirectTurnPrompt(event, agent.cliId, Boolean(id), files?.inputs), id, signal, progress, files, {
            workerCommand: options.workerCommand,
          });
        const reply = await invoke(session).catch((err) => {
          if (!session || !isMissingCliSession(agent, err)) throw err;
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
        return {
          status: 'completed',
          content: reply.content,
          adapterMeta: {
            adapter: 'bubai-cli-direct',
            cliId: agent.cliId,
            ...(reply.sessionId ? { sessionId: reply.sessionId } : {}),
          },
        };
      },
      stop() {},
    },
    journal,
  );
}
