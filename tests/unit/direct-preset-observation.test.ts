import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import {
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { observeDirectTurn } from '../e2e/direct-preset-observation';

test('matches native Codex and Grok observations by cwd, user marker and native session', async () => {
  const home = realpathSync(
    mkdtempSync(path.join(tmpdir(), 'direct-observation-')),
  );
  try {
    const cwd = path.join(home, 'workspace');
    mkdirSync(cwd);
    const id = crypto.randomUUID();
    const startedAt = Date.now();
    const timestamp = new Date(startedAt).toISOString();
    const expectedInstructions = [
      'review-only role',
      'review-skill',
      'unseen-instruction',
    ];
    const request = {
      cwd,
      startedAt,
      expectedInstructions,
      marker: 'prompt-unique-418',
      timeoutMs: 0,
      nativeHome: home,
      sessionId: id,
    };
    const rollout = path.join(home, 'rollout-' + id + '.jsonl');
    const db = new Database(path.join(home, 'state_5.sqlite'));
    db.run(
      'CREATE TABLE threads (id TEXT, cwd TEXT, updated_at INTEGER, rollout_path TEXT)',
    );
    db.run('INSERT INTO threads VALUES (?, ?, ?, ?)', [
      id,
      cwd,
      Math.ceil(startedAt / 1000),
      rollout,
    ]);
    db.close();
    const records = [
      { type: 'event_msg', payload: { type: 'task_started' } },
      {
        type: 'event_msg',
        payload: {
          type: 'thread_settings_applied',
          thread_settings: { model: 'gpt-test' },
        },
      },
      {
        type: 'event_msg',
        payload: { type: 'user_message', message: 'unseen-instruction' },
      },
      {
        type: 'turn_context',
        payload: {
          cwd,
          model: 'gpt-test',
          effort: 'high',
          sandbox_policy: { type: 'read-only' },
        },
      },
      {
        type: 'event_msg',
        payload: {
          type: 'user_message',
          message: 'review-only role\nreview-skill\n' + request.marker,
        },
      },
      { type: 'event_msg', payload: { type: 'task_complete' } },
      { type: 'event_msg', payload: { type: 'task_started' } },
      {
        type: 'turn_context',
        payload: { cwd, model: 'different-turn', service_tier: 'priority' },
      },
    ];
    writeFileSync(
      rollout,
      records.map((r) => JSON.stringify({ timestamp, ...r })).join('\n'),
    );
    expect(await observeDirectTurn({ ...request, cli: 'codex' })).toEqual({
      source: 'codex-rollout',
      sessionId: id,
      cwd,
      model: 'gpt-test',
      reasoningEffort: 'high',
      sandbox: 'read-only',
      serviceTier: undefined,
      matchedInstructions: expectedInstructions.slice(0, 2),
    });
    expect(
      await observeDirectTurn({ ...request, cli: 'codex', marker: 'absent' }),
    ).toEqual({ source: 'unobserved' });
    expect(
      await observeDirectTurn({
        ...request,
        cli: 'codex',
        sessionId: crypto.randomUUID(),
      }),
    ).toEqual({ source: 'unobserved' });

    const grokDir = path.join(home, 'sessions', encodeURIComponent(cwd), id);
    mkdirSync(grokDir, { recursive: true });
    writeFileSync(
      path.join(grokDir, 'summary.json'),
      JSON.stringify({
        session_id: id,
        current_model_id: 'grok-test',
        reasoning_effort: 'medium',
      }),
    );
    writeFileSync(
      path.join(grokDir, 'updates.jsonl'),
      JSON.stringify({
        params: {
          update: {
            sessionUpdate: 'user_message_chunk',
            content: { type: 'text', text: request.marker + '\nreview-skill' },
          },
        },
      }),
    );
    expect(await observeDirectTurn({ ...request, cli: 'grok' })).toEqual({
      source: 'grok-session',
      sessionId: id,
      cwd,
      model: 'grok-test',
      reasoningEffort: 'medium',
      matchedInstructions: ['review-skill'],
    });
    expect(
      await observeDirectTurn({ ...request, cli: 'grok', marker: 'absent' }),
    ).toEqual({ source: 'unobserved' });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
