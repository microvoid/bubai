import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { computeMessageFingerprint, openTurnSendLedger } from './turn-send-ledger.js';

describe('TurnSendLedger', () => {
  test('persists progress, auxiliary, and final records per turn and exposes posted message IDs', () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-ledger-'));
    try {
      const ledger = openTurnSendLedger(stateDir);
      const turnId = 'turn-abc-123';
      expect(ledger.hasFinal(turnId)).toBe(false);
      expect(ledger.getPostedMessageIds(turnId)).toEqual([]);

      ledger.recordPost(turnId, { kind: 'progress', messageId: 'msg-prog-1', ts: 1000 });
      ledger.recordPost(turnId, { kind: 'auxiliary', messageId: 'msg-aux-1', ts: 2000 });
      expect(ledger.hasFinal(turnId)).toBe(false);
      expect(ledger.getPostedMessageIds(turnId)).toEqual(['msg-prog-1', 'msg-aux-1']);

      const fp = computeMessageFingerprint({
        content: 'Final report ready',
        attachments: [{ id: 'att-1', name: 'report.pdf', size: 512 }],
      });
      ledger.recordFinal(turnId, {
        fingerprint: fp,
        messageId: 'msg-final-1',
        deliveredAtMs: 3000,
        content: 'Final report ready',
      });

      expect(ledger.hasFinal(turnId)).toBe(true);
      expect(ledger.getFinal(turnId)).toMatchObject({
        fingerprint: fp,
        messageId: 'msg-final-1',
        deliveredAtMs: 3000,
        content: 'Final report ready',
      });
      expect(ledger.getPostedMessageIds(turnId)).toEqual(['msg-prog-1', 'msg-aux-1', 'msg-final-1']);
      expect(fs.existsSync(path.join(stateDir, 'turn-send-ledger', `${turnId}.json`))).toBe(true);
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test('prune removes expired ledger files and preserves recent entries', async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-ledger-prune-'));
    try {
      const ledger = openTurnSendLedger(stateDir);
      const now = Date.now();
      fs.mkdirSync(ledger.dir, { recursive: true });
      fs.writeFileSync(
        ledger.fileFor('turn-old'),
        JSON.stringify({ turnId: 'turn-old', updatedAtMs: now - 10 * 24 * 3600 * 1000, posts: [] }),
      );
      ledger.recordPost('turn-fresh', { kind: 'auxiliary', messageId: 'm-1', ts: now });

      const removed = await ledger.prune(7 * 24 * 3600 * 1000, now);
      expect(removed).toBe(1);
      expect(ledger.get('turn-old')).toBeUndefined();
      expect(ledger.get('turn-fresh')?.posts).toHaveLength(1);
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test('deduplicates progress posts by fingerprint rather than messageId and persists persistedOutputPaths on final record', () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-ledger-progress-'));
    try {
      const ledger = openTurnSendLedger(stateDir);
      const turnId = 'turn-prog-multi';
      const fp1 = computeMessageFingerprint({ content: 'Step 1: reading files' });
      const fp2 = computeMessageFingerprint({ content: 'Step 2: running tests' });

      ledger.recordPost(turnId, { kind: 'progress', messageId: turnId, ts: 1000, fingerprint: fp1, inPlace: true });
      // Duplicate progress fingerprint is deduped
      ledger.recordPost(turnId, { kind: 'progress', messageId: turnId, ts: 1001, fingerprint: fp1, inPlace: true });
      // Distinct progress fingerprint for the same turnId is preserved (NOT swallowed!)
      ledger.recordPost(turnId, { kind: 'progress', messageId: turnId, ts: 2000, fingerprint: fp2, inPlace: true });

      const entry = ledger.get(turnId);
      expect(entry?.posts).toHaveLength(2);
      expect(entry?.posts.map((p) => p.fingerprint)).toEqual([fp1, fp2]);
      expect(entry?.posts.every((p) => p.inPlace === true)).toBe(true);

      const finalFp = computeMessageFingerprint({ content: 'All done' });
      ledger.recordFinal(turnId, {
        fingerprint: finalFp,
        messageId: turnId,
        deliveredAtMs: 3000,
        content: 'All done',
        persistedOutputPaths: ['/state/attachments/ch-1/turn-prog-multi/0/out.png'],
      });
      expect(ledger.getFinal(turnId)?.persistedOutputPaths).toEqual([
        '/state/attachments/ch-1/turn-prog-multi/0/out.png',
      ]);
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test('stages, deduplicates by URL, and consumes static preview attachments cleanly per turn', () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-ledger-staged-'));
    try {
      const ledger = openTurnSendLedger(stateDir);
      const turnId = 'turn-staged-1';
      const att = {
        id: 'bundle-1',
        name: 'Game',
        mimeType: 'text/html',
        size: 1200,
        url: '/api/static/bundle/bundle-1/index.html',
        previewUrl: '/api/static/bundle/bundle-1/index.html',
        previewKind: 'static-site' as const,
        staticMeta: { bundleId: 'bundle-1', mode: 'hosted_snapshot' as const },
      };
      ledger.stageAttachment(turnId, att);
      ledger.stageAttachment(turnId, { ...att, name: 'Game v2' });
      expect(ledger.getStagedAttachments(turnId)).toHaveLength(1);
      expect(ledger.getStagedAttachments(turnId)[0]!.name).toBe('Game v2');

      const consumed = ledger.consumeStagedAttachments(turnId);
      expect(consumed).toHaveLength(1);
      expect(ledger.getStagedAttachments(turnId)).toEqual([]);
      expect(ledger.consumeStagedAttachments(turnId)).toEqual([]);
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });
});
