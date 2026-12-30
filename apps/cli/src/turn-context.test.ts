import { describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { signPostToken } from '@bubx/bot-adapters/runtimes/cli';
import { resolveTurnPostToken } from './turn-context';

describe('resolveTurnPostToken', () => {
  const secret = Buffer.from('test-post-secret-key-0123456789abcdef', 'utf8');
  const otherSecret = Buffer.from('other-secret-key-0123456789abcdef', 'utf8');

  function withTempCtx(payload: Record<string, unknown>, run: (ctxFile: string) => void) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-turn-ctx-test-'));
    const file = path.join(dir, 'turn-ctx.json');
    fs.writeFileSync(file, JSON.stringify(payload), 'utf8');
    try {
      run(file);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  it('returns refreshed per-turn postToken inside a persistent session when socket & initialPostToken match', () => {
    const turn1 = signPostToken(secret, { botId: 'bot-a', channelId: 'ch-1', turnId: 'turn-1' });
    const turn2 = signPostToken(secret, { botId: 'bot-a', channelId: 'ch-1', turnId: 'turn-2' });
    withTempCtx(
      { postToken: turn2, initialPostToken: turn1, ipcSocket: '/tmp/daemon-a.sock' },
      (ctxFile) => {
        expect(
          resolveTurnPostToken({
            BUBAI_TURN_CONTEXT_FILE: ctxFile,
            BUBAI_POST_TOKEN: turn1,
            BUBAI_IPC_SOCKET: '/tmp/daemon-a.sock',
          }),
        ).toBe(turn2);
      },
    );
  });

  it('counterexample 1: respects explicit BUBAI_POST_TOKEN when targeting a different BUBAI_IPC_SOCKET', () => {
    const outerTurn1 = signPostToken(secret, { botId: 'bot-outer', channelId: 'ch-outer', turnId: 't-outer-1' });
    const outerTurn2 = signPostToken(secret, { botId: 'bot-outer', channelId: 'ch-outer', turnId: 't-outer-2' });
    const innerToken = signPostToken(otherSecret, { botId: 'bot-inner', channelId: 'ch-inner', turnId: 't-inner-1' });
    withTempCtx(
      { postToken: outerTurn2, initialPostToken: outerTurn1, ipcSocket: '/Users/dev/.bubai/bridge.sock' },
      (ctxFile) => {
        expect(
          resolveTurnPostToken({
            BUBAI_TURN_CONTEXT_FILE: ctxFile,
            BUBAI_POST_TOKEN: innerToken,
            BUBAI_IPC_SOCKET: '/tmp/test-daemon/bridge.sock',
          }),
        ).toBe(innerToken);
      },
    );
  });

  it('counterexample 2: respects explicit tampered/overridden BUBAI_POST_TOKEN even on the same socket', () => {
    const turn1 = signPostToken(secret, { botId: 'bot-a', channelId: 'ch-1', turnId: 'turn-1' });
    const turn2 = signPostToken(secret, { botId: 'bot-a', channelId: 'ch-1', turnId: 'turn-2' });
    const [body] = turn1.split('.');
    const tampered = `${body}.tampered`;
    withTempCtx(
      { postToken: turn2, initialPostToken: turn1, ipcSocket: '/tmp/daemon-a.sock' },
      (ctxFile) => {
        expect(
          resolveTurnPostToken({
            BUBAI_TURN_CONTEXT_FILE: ctxFile,
            BUBAI_POST_TOKEN: tampered,
            BUBAI_IPC_SOCKET: '/tmp/daemon-a.sock',
          }),
        ).toBe(tampered);
      },
    );
  });

  it('counterexample 3: explicit empty BUBAI_POST_TOKEN opts out of inherited BUBAI_TURN_CONTEXT_FILE', () => {
    const outerTurn = signPostToken(secret, { botId: 'bot-outer', channelId: 'ch-outer', turnId: 't-1' });
    withTempCtx(
      { postToken: outerTurn, initialPostToken: outerTurn, ipcSocket: '/tmp/daemon-a.sock' },
      (ctxFile) => {
        expect(
          resolveTurnPostToken({
            BUBAI_TURN_CONTEXT_FILE: ctxFile,
            BUBAI_POST_TOKEN: '',
          }),
        ).toBeUndefined();
      },
    );
  });

  it('counterexample 4: legacy context file without ipcSocket/initialPostToken does not hijack a different bot token', () => {
    const outerTurn = signPostToken(secret, { botId: 'bot-outer', channelId: 'ch-outer', turnId: 't-outer' });
    const innerToken = signPostToken(otherSecret, { botId: 'bot-inner', channelId: 'ch-inner', turnId: 't-inner' });
    withTempCtx({ postToken: outerTurn }, (ctxFile) => {
      expect(
        resolveTurnPostToken({
          BUBAI_TURN_CONTEXT_FILE: ctxFile,
          BUBAI_POST_TOKEN: innerToken,
          BUBAI_IPC_SOCKET: '/tmp/other.sock',
        }),
      ).toBe(innerToken);
      // Same-bot legacy persistent turn still refreshes from context file:
      const outerTurn1 = signPostToken(secret, { botId: 'bot-outer', channelId: 'ch-outer', turnId: 't-outer-1' });
      expect(
        resolveTurnPostToken({
          BUBAI_TURN_CONTEXT_FILE: ctxFile,
          BUBAI_POST_TOKEN: outerTurn1,
        }),
      ).toBe(outerTurn);
    });
  });
});
