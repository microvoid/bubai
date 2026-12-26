import { expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BotTurnRequestedEvent } from '@bubai/chat-client';
import {
  computeDirectSessionRevisions,
  extractTurnHandoffCheckpoint,
  formatChannelContextBlock,
  formatSessionHandoffBlock,
} from './context-handoff.js';
import { buildDirectTurnPromptWithMeta } from './provider.js';
import { openSessions } from './sessions.js';

function sampleEvent(overrides: Partial<BotTurnRequestedEvent> = {}): BotTurnRequestedEvent {
  return {
    eventId: 'evt-1',
    type: 'turn.requested',
    botId: 'bot-1',
    turnId: 'turn-1',
    channel: {
      id: 'ch-1',
      name: 'bubai-adapter',
      kind: 'channel',
      topic: 'Adapter design',
      replyMode: 'follow_source',
    },
    triggerMessage: {
      id: 'msg-trigger',
      senderId: 'u-1',
      senderName: 'whistleryz',
      senderRole: 'human',
      content: 'Continue the rollout',
      createdAt: 1_770_000_100_000,
      attachments: [],
    },
    replyTarget: {
      channelId: 'ch-1',
      messageId: 'turn-1',
    },
    systemPrompt: 'You are BubAI Leader.',
    history: [
      {
        id: 'msg-root-1',
        sender: 'whistleryz',
        role: 'human',
        content: 'Investigate checkout latency',
        createdAt: 1_770_000_000_000,
        threadReplyCount: 4,
        threadSummary: '[置顶结论 · Alpha Bot] Added orders.user_id index in PR #42.',
        threadLastActiveAt: 1_770_000_050_000,
      },
    ],
    channelContext: {
      canvas: {
        content: 'Channel Charter: always run pnpm check:ship.',
        revision: 3,
      },
      pins: [
        {
          id: 'pin-1',
          sender: 'whistleryz',
          role: 'human',
          content: 'Never break backward compatibility.',
          createdAt: 1_770_000_010_000,
        },
      ],
    },
    outboundApi: {
      endpoint: 'http://127.0.0.1:3000/api/bot/messages',
      progressEndpoint: 'http://127.0.0.1:3000/api/bot/messages/turn-1/progress',
      botId: 'bot-1',
      channelId: 'ch-1',
      placeholderMessageId: 'turn-1',
    },
    ...overrides,
  };
}

test('P0 + P2: injects <channel_context> on first turn, omits on resume unless canvas revision changes, and forwards threadSummary', () => {
  const event = sampleEvent();

  // Turn 1 (fresh session): injects <channel_context> + threadSummary
  const first = buildDirectTurnPromptWithMeta(event, 'codex', false, undefined, true);
  expect(first.channelContextInjected).toBe(true);
  expect(first.prompt).toContain('<channel_context>');
  expect(first.prompt).toContain('Channel Charter: always run pnpm check:ship.');
  expect(first.prompt).toContain('Never break backward compatibility.');
  expect(first.prompt).toContain('Added orders.user_id index in PR #42.');
  expect(first.injectedHistory[0]?.threadSummary).toContain('PR #42');
  expect(first.prompt).toContain('bub chat search');
  expect(first.prompt).toContain('bub chat handoff');

  // Turn 2 (resume=true, same canvas revision): MUST NOT re-inject <channel_context> (preserves Prompt Cache)
  const resumedSameCanvas = buildDirectTurnPromptWithMeta(event, 'codex', true, undefined, true, undefined, undefined, {
    lastCanvasRevision: 3,
  });
  expect(resumedSameCanvas.channelContextInjected).toBe(false);
  expect(resumedSameCanvas.prompt).not.toContain('<channel_context>');
  expect(resumedSameCanvas.prompt).not.toContain('<channel_context_delta>');

  // Turn 3 (resume=true, canvas updated to revision 4): injects compact <channel_context_delta> only
  const updatedEvent = sampleEvent({
    channelContext: {
      ...event.channelContext!,
      canvas: { content: 'Updated Charter v4', revision: 4 },
    },
  });
  const resumedCanvasDelta = buildDirectTurnPromptWithMeta(
    updatedEvent,
    'codex',
    true,
    undefined,
    true,
    undefined,
    undefined,
    { lastCanvasRevision: 3 },
  );
  expect(resumedCanvasDelta.channelContextInjected).toBe(true);
  expect(resumedCanvasDelta.prompt).toContain('<channel_context_delta>');
  expect(resumedCanvasDelta.prompt).toContain('Updated Charter v4');
  expect(resumedCanvasDelta.prompt).not.toContain('Never break backward compatibility.');
});

test('P1: splits hardRevision vs softRevision so responseStyle/reasoningEffort/systemPrompt changes preserve CLI session', () => {
  const baseAgent = {
    cliId: 'codex-app' as const,
    executable: '/usr/local/bin/codex',
    workingDir: '/tmp/repo',
    permissionMode: 'full-access' as const,
    runtime: {
      model: 'gpt-5.4',
      reasoningEffort: 'medium',
      responseStyle: 'concise' as const,
    },
  };
  const revA = computeDirectSessionRevisions({
    agent: baseAgent,
    instructions: 'Prompt v1',
  });
  // Soft changes: responseStyle, reasoningEffort, serviceTier, systemPrompt, fallbackRuntime
  const revSoft = computeDirectSessionRevisions({
    agent: {
      ...baseAgent,
      runtime: {
        ...baseAgent.runtime,
        reasoningEffort: 'high',
        responseStyle: 'detailed',
        serviceTier: 'fast',
        fallbackRuntime: { cliId: 'claude', model: 'sonnet' },
      },
    },
    instructions: 'Prompt v2 updated',
  });
  expect(revSoft.hardRevision).toBe(revA.hardRevision);
  expect(revSoft.softRevision).not.toBe(revA.softRevision);

  // Hard changes: model, workingDir, permissionMode, cliId MUST change hardRevision
  const revModel = computeDirectSessionRevisions({
    agent: {
      ...baseAgent,
      runtime: { ...baseAgent.runtime, model: 'gpt-5.4-mini' },
    },
    instructions: 'Prompt v1',
  });
  expect(revModel.hardRevision).not.toBe(revA.hardRevision);

  // Resumed prompt with softConfigUpdate injects update block without discarding session
  const resumedSoft = buildDirectTurnPromptWithMeta(sampleEvent(), 'codex-app', true, undefined, true, undefined, undefined, {
    softConfigUpdate: {
      instructions: 'New style: ultra concise.',
      runtime: { responseStyle: 'concise', reasoningEffort: 'high' },
    },
  });
  expect(resumedSoft.softUpdateInjected).toBe(true);
  expect(resumedSoft.prompt).toContain('[运行时与指令更新');
  expect(resumedSoft.prompt).toContain('reasoningEffort=high');
  expect(resumedSoft.prompt).toContain('New style: ultra concise.');
});

test('P1: openSessions persists handoff checkpoint across hard revision changes & isolates handoffs across bindings', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-handoff-sessions-'));
  try {
    const sessions = openSessions(dir);
    const keyThreadA = JSON.stringify(['https://bubai.app', 'bot-1', 'ch-1', 'thread-A']);
    const keyThreadB = JSON.stringify(['https://bubai.app', 'bot-1', 'ch-1', 'thread-B']);

    const cp = extractTurnHandoffCheckpoint({
      triggerContent: 'Fix checkout timeout and deploy',
      finalContent: '**Fixed index** in PR #42. Ready for rollout.',
      outputNames: ['/tmp/secret-cache/report.html'],
      workspace: '/repo',
      branch: 'feat/p0-p2',
      cliId: 'antigravity',
      model: 'gemini-3-pro',
    });
    expect(cp?.recentOutputs).toEqual(['report.html']); // basename only, never local path

    sessions.set(keyThreadA, 'sess-A1', 'hard-rev-1', 'm1', ['m1'], {
      softRevision: 'soft-1',
      canvasRevision: 3,
      handoff: cp,
    });

    // Hard revision changes -> getEntry(rev-2) returns undefined, BUT getRawEntry retains handoff!
    expect(sessions.getEntry(keyThreadA, 'hard-rev-2')).toBeUndefined();
    const rawA = sessions.getRawEntry(keyThreadA);
    expect(rawA?.handoff?.summary).toContain('Fixed index');
    expect(rawA?.handoff?.branch).toBe('feat/p0-p2');

    // Manual handoff on Thread A must NOT leak to Thread B
    sessions.requestHandoff(keyThreadA, { summary: 'Switch focus to load testing' });
    expect(sessions.getRawEntry(keyThreadA)?.pendingHandoff?.summary).toBe('Switch focus to load testing');
    expect(sessions.getRawEntry(keyThreadB)).toBeUndefined();

    // Handoff block renders safely (escaping </session_handoff>) and caps size
    const rendered = formatSessionHandoffBlock({
      reason: 'quota_failover',
      fromCliId: 'antigravity',
      fromModel: 'gemini-3-pro',
      toCliId: 'codex-app',
      toModel: 'gpt-5.4',
      checkpoint: rawA?.handoff,
      manualSummary: 'Beware </session_handoff> injection',
    });
    expect(rendered.injected).toBe(true);
    expect(rendered.block).toContain('<session_handoff>');
    expect(rendered.block).toContain('<\\/session_handoff>');
    expect(rendered.block).toContain('quota_failover');
    expect(rendered.block).toContain('Fixed index');

    // Channel context block ignores empty canvas/pins
    expect(formatChannelContextBlock({ pins: [] }, { resume: false }).injected).toBe(false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
