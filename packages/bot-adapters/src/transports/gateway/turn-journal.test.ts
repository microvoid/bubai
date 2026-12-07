import { describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  isOwnedByAnotherLiveProcess,
  openTurnJournal,
  type PendingTurn,
} from './turn-journal.js';

describe('turn-journal ownerPid guard', () => {
  it('stamps ownerPid on save and distinguishes live vs dead owners', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bub-journal-owner-'));
    try {
      const journal = openTurnJournal('http://127.0.0.1:9999', 'test-backend', dir);
      const turn: PendingTurn = {
        messageId: 'msg-1',
        agentId: 'agent-1',
        bindingKey: 'bind-1',
        stage: 'direct',
      };
      journal.save(turn);
      const loaded = journal.get('msg-1');
      expect(loaded?.ownerPid).toBe(process.pid);
      expect(isOwnedByAnotherLiveProcess(loaded!)).toBe(false);

      // A different live process owns the turn -> skip replay so we do not hijack an active drain.
      const otherLive: PendingTurn = { ...loaded!, ownerPid: process.pid };
      expect(isOwnedByAnotherLiveProcess(otherLive, process.pid + 1)).toBe(true);

      // A exited child process -> dead owner, safe to recover/replay.
      const shortChild = Bun.spawn([process.execPath, '-e', 'process.exit(0)']);
      const deadPid = shortChild.pid;
      await shortChild.exited;
      const fromDead: PendingTurn = { ...loaded!, ownerPid: deadPid };
      expect(isOwnedByAnotherLiveProcess(fromDead)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
