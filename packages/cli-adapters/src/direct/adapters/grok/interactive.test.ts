import { describe, expect, test } from 'bun:test';
import { PassThrough } from 'node:stream';
import { createInterface } from 'node:readline';
import type { DirectRuntimeOptions } from '../../options.js';
import { GrokSessionNotFoundError, grokInteractiveArgs, runGrokInteractive } from './interactive.js';

const toolCall = {
  toolCallId: 'tool-1', title: 'Run the probe', kind: 'execute',
  rawInput: { command: './run-probe' },
};
const options = [
  { kind: 'allow_always', optionId: 'all' }, { kind: 'allow_once', optionId: 'one' },
  { kind: 'reject_once', optionId: 'no' }, { kind: 'reject_always', optionId: 'never' },
];

function fixture(approved: boolean | ((signal: AbortSignal) => Promise<boolean>), session?: string, runtime?: DirectRuntimeOptions) {
  const stdin = new PassThrough(), stdout = new PassThrough();
  const inbound = createInterface({ input: stdin })[Symbol.asyncIterator]();
  const next = async () => JSON.parse((await inbound.next()).value!);
  const send = (body: object) => stdout.write(JSON.stringify({ jsonrpc: '2.0', ...body }) + '\n');
  const ask = (choices = options, target = 'session') => send({
    id: 0, method: 'session/request_permission', params: { sessionId: target, toolCall, options: choices },
  });
  const update = (data: object) => send({ method: 'session/update', params: { sessionId: 'session', update: data } });
  const requests: unknown[] = [], steps: string[] = [], sessions: string[] = [];
  const controller = new AbortController();
  const run = runGrokInteractive({
    stdin, stdout, cwd: '/tmp/project', prompt: 'Run the probe', session, runtime, signal: controller.signal,
    onSession: id => { sessions.push(id); },
    progress: async ({ steps: list }) => { steps.push(list[0]!.status); },
    requestPermission: async (details, signal) => {
      requests.push(details);
      return typeof approved === 'function' ? approved(signal) : approved;
    },
  });
  void run.catch(() => {});
  const init = async () => {
    const init = await next();
    expect(init.method).toBe('initialize');
    send({ id: init.id, result: { protocolVersion: 1 } });
    const open = await next();
    expect(open.method).toBe(session ? 'session/load' : 'session/new');
    expect(open.params._meta).toMatchObject({ yoloMode: false, autoMode: false });
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'stale text' } });
    send({ id: open.id, result: session ? {} : { sessionId: 'session' } });
    const turn = await next();
    expect(turn.method).toBe('session/prompt');
    expect(sessions).toEqual(['session']);
    return turn;
  };
  return { run, ask, update, next, init, send, requests, steps, controller, stdout };
}

describe('Grok ACP', () => {
  test('applies and verifies configured model and effort before prompting a new or restored session', async () => {
    const runtime = { model: 'grok-4.6', reasoningEffort: 'high' };
    expect(grokInteractiveArgs(runtime)).toEqual([
      '--sandbox', 'workspace', '--permission-mode', 'acceptEdits', 'agent',
      '--model', 'grok-4.6', '--reasoning-effort', 'high', '--no-leader', 'stdio',
    ]);
    for (const session of [undefined, 'session']) {
      const f = fixture(true, session, runtime);
      const init = await f.next();
      f.send({ id: init.id, result: { protocolVersion: 1 } });
      const open = await f.next();
      expect(open.method).toBe(session ? 'session/load' : 'session/new');
      const options = [{ id: 'model', currentValue: 'grok-4.7' }, { id: 'reasoning_effort', currentValue: 'low' }];
      f.send({ id: open.id, result: { sessionId: 'session', configOptions: options } });
      for (const [index, value] of [runtime.model, runtime.reasoningEffort].entries()) {
        const set = await f.next();
        expect(set.method).toBe('session/set_config_option');
        expect(set.params).toEqual({ sessionId: 'session', configId: options[index].id, value });
        options[index].currentValue = value;
        f.send({ id: set.id, result: { configOptions: options } });
      }
      const prompt = await f.next();
      expect(prompt.method).toBe('session/prompt');
      f.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } });
      f.send({ id: prompt.id, result: { stopReason: 'end_turn' } });
      expect((await f.run).content).toBe('ok');
    }
  });

  test('does not prompt with a silently substituted model', async () => {
    const f = fixture(true, 'session', { model: 'unknown-model' });
    const init = await f.next();
    f.send({ id: init.id, result: { protocolVersion: 1 } });
    const open = await f.next();
    f.send({ id: open.id, result: {} });
    const set = await f.next();
    expect(set.params.configId).toBe('model');
    f.send({ id: set.id, result: { configOptions: [{ id: 'model', currentValue: 'fallback' }] } });
    await expect(f.run).rejects.toThrow('Grok did not apply model=unknown-model');
  });

  test('loads history silently, reports progress and approves only this exact call', async () => {
    const f = fixture(true, 'session');
    const turn = await f.init();
    f.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'I will run the probe.' } });
    f.update({ sessionUpdate: 'tool_call', ...toolCall });
    f.ask();
    expect((await f.next()).result.outcome).toEqual({ outcome: 'selected', optionId: 'one' });
    expect(f.requests).toEqual([{ title: 'Run the probe', input: { command: './run-probe' } }]);
    f.update({ sessionUpdate: 'tool_call_update', toolCallId: 'tool-1', status: 'completed' });
    f.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } });
    f.send({ id: turn.id, result: { stopReason: 'end_turn' } });
    expect(await f.run).toEqual({ content: 'done', sessionId: 'session' });
    expect(f.steps).toEqual(['running', 'done']);
  });

  test('reports the explicit refusal even if Grok streamed text before that refusal', async () => {
    const f = fixture(false);
    const turn = await f.init();
    f.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Let me run it' } });
    f.ask();
    expect((await f.next()).result.outcome).toEqual({ outcome: 'selected', optionId: 'no' });
    f.send({ id: turn.id, result: { stopReason: 'cancelled' } });
    await expect(f.run).rejects.toThrow(/拒绝/);
  });

  test('refuses a request for another session and never accepts persistent or unknown choices', async () => {
    const f = fixture(true);
    const turn = await f.init();
    f.ask(options, 'alien');
    expect((await f.next()).result.outcome.outcome).toBe('cancelled');
    f.ask([{ kind: 'allow_always', optionId: 'all' }]);
    expect((await f.next()).result.outcome.outcome).toBe('cancelled');
    f.ask([{ kind: 'allow_always', optionId: 'same-id' }, { kind: 'allow_once', optionId: 'same-id' }]);
    expect((await f.next()).result.outcome.outcome).toBe('cancelled');
    expect(f.requests).toEqual([]);
    f.send({ id: turn.id, error: { code: -32000, message: 'execution stopped' } });
    await expect(f.run).rejects.toThrow('execution stopped');
  });

  test('turn abort and unexpected stdout EOF never leave a request waiting', async () => {
    const aborted = fixture(true);
    await aborted.init();
    aborted.controller.abort(new Error('turn ended'));
    await expect(aborted.run).rejects.toThrow('turn ended');
    const closed = fixture(false);
    await closed.init();
    closed.stdout.end();
    await expect(closed.run).rejects.toThrow(/Grok/);
  });

  test('preserves approval delivery errors and aborts an outstanding approval on EOF', async () => {
    const unavailable = fixture(async () => { throw new Error('Approval delivery failed'); });
    await unavailable.init();
    unavailable.ask();
    await expect(unavailable.run).rejects.toThrow('Approval delivery failed');
    const received = Promise.withResolvers<AbortSignal>();
    const pending = fixture(signal => {
      received.resolve(signal);
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    });
    await pending.init();
    pending.ask();
    const signal = await received.promise;
    pending.stdout.end();
    await expect(pending.run).rejects.toThrow(/Grok/);
    expect(signal.aborted).toBe(true);
  });

  test('only a missing session during load permits a fresh attempt', async () => {
    const error = { code: -32603, message: 'Path not found.', data: { code: 'FS_NOT_FOUND' } };
    const stale = fixture(false, 'gone');
    const handshake = await stale.next();
    stale.send({ id: handshake.id, result: { protocolVersion: 1 } });
    const load = await stale.next();
    expect(load.method).toBe('session/load');
    stale.send({ id: load.id, error });
    await expect(stale.run).rejects.toBeInstanceOf(GrokSessionNotFoundError);
    const failedTurn = fixture(false, 'session');
    const turn = await failedTurn.init();
    failedTurn.send({ id: turn.id, error });
    const failure = await failedTurn.run.catch(err => err);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(GrokSessionNotFoundError);
  });
});
