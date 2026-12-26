import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { sanitizeTurnUsage, type TurnUsageSnapshot } from '@bubai/chat-client';
import {
  extractThoughtFullText,
  extractThoughtHeadline,
  normalizeProgressSnapshot,
  type AgentProgressNarrativeItem,
  type AgentProgressStep,
} from '../../../core/progress/index.js';
import type { DirectRuntimeOptions } from '../options.js';
import {
  PersistentSessionUnsupportedError,
  type PersistentRuntimeSession,
  type PersistentSessionTurnInput,
  type PersistentSessionTurnResult,
} from '../session-contract.js';
import type { CliAgent, PermissionMode } from '../types.js';
import { parseMessageStream } from './claude.js';

export function claudeStreamArgs(
  permission: PermissionMode,
  runtime?: DirectRuntimeOptions,
): string[] {
  const perms =
    permission === 'read-only'
      ? ['--permission-mode', 'plan', '--tools', 'Read,Glob,Grep', '--strict-mcp-config']
      : permission === 'workspace-write'
        ? ['--permission-mode', 'acceptEdits']
        : ['--dangerously-skip-permissions'];
  return [
    '-p',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--verbose',
    ...perms,
    ...(runtime?.model ? ['--model', runtime.model] : []),
    ...(runtime?.reasoningEffort ? ['--effort', runtime.reasoningEffort] : []),
  ];
}

interface ActiveClaudeTurn {
  sessionId?: string;
  cancelled: boolean;
  cancelReason?: string;
  result?: string;
  postToolSegment?: string;
  fallbackText: string;
  steps: Map<string, AgentProgressStep>;
  narrative: Map<string, AgentProgressNarrativeItem>;
  commentarySeq: number;
  turnStartedAt: number;
  usage?: Partial<TurnUsageSnapshot>;
  progress: PersistentSessionTurnInput['progress'];
  onActivity?: () => void;
  resolve: () => void;
  reject: (err: Error) => void;
}

/**
 * Persistent bidirectional `--input-format stream-json --output-format stream-json`
 * session for Claude Code CLI with native `control_request` (`interrupt`) cancellation.
 */
export function createClaudeStreamSession(
  _agent: CliAgent,
  stdin: Writable,
  stdout: Readable,
): PersistentRuntimeSession {
  let closed = false;
  let sawValidStreamFrame = false;
  let activeSessionId: string | undefined;
  let activeTurn: ActiveClaudeTurn | null = null;

  const lines = createInterface({ input: stdout, crlfDelay: Infinity });
  lines.on('line', (line) => {
    if (closed || !line.trim()) return;
    let record: Record<string, any>;
    try {
      const parsed = JSON.parse(line);
      if (!parsed || typeof parsed !== 'object') return;
      record = parsed as Record<string, any>;
    } catch {
      return;
    }

    sawValidStreamFrame = true;
    const turn = activeTurn;
    if (!turn) return;
    turn.onActivity?.();

    const ev = parseMessageStream(record, 'Claude');
    if (ev.session) {
      activeSessionId = ev.session;
      turn.sessionId = ev.session;
    }
    if (ev.error) {
      if (turn.cancelled) {
        turn.resolve();
      } else {
        turn.reject(new Error(ev.error));
      }
      return;
    }
    if (ev.usage) {
      turn.usage = ev.usage;
    }

    const hasTool = Boolean(ev.steps?.length);
    if (hasTool && turn.postToolSegment?.trim()) {
      const headline = extractThoughtHeadline(turn.postToolSegment);
      if (headline) {
        const fullText = extractThoughtFullText(turn.postToolSegment, headline);
        turn.narrative.set(`commentary:${++turn.commentarySeq}`, {
          id: `commentary:${turn.commentarySeq}`,
          kind: 'thought',
          text: headline,
          ...(fullText ? { fullText } : {}),
          status: 'done',
        });
      }
      turn.postToolSegment = undefined;
    }
    if (ev.segmentResult?.trim()) {
      turn.postToolSegment = ev.segmentResult;
      turn.fallbackText = ev.segmentResult.trim();
    }
    for (const item of ev.narrative ?? []) {
      if (!item.id) continue;
      const prev = turn.narrative.get(item.id);
      if (!prev && !item.text) continue;
      turn.narrative.set(item.id, { kind: 'thought', text: '', status: 'done', ...prev, ...item, id: item.id });
    }
    for (const step of ev.steps ?? []) {
      if (!step.id) continue;
      const prev = turn.steps.get(step.id);
      if (!prev && !step.label) continue;
      turn.steps.set(step.id, { kind: 'tool', label: 'Tool', status: 'running', ...prev, ...step, id: step.id });
    }
    if (ev.steps?.length || ev.narrative?.length) {
      const snapshot = normalizeProgressSnapshot({
        steps: [...turn.steps.values()],
        toolCount: turn.steps.size,
        narrative: [...turn.narrative.values()],
      });
      if (snapshot) void Promise.resolve(turn.progress(snapshot)).catch(() => {});
    }
    if (ev.result !== undefined) {
      turn.result = ev.result;
      if (ev.result.trim()) turn.fallbackText = ev.result.trim();
      turn.resolve();
    }
  });

  lines.once('close', () => {
    closed = true;
    const err = sawValidStreamFrame
      ? new Error('Claude stream-json session closed')
      : new PersistentSessionUnsupportedError('Claude executable closed before speaking stream-json');
    activeTurn?.reject(err);
  });

  const close = () => {
    if (closed) return;
    closed = true;
    lines.close();
    try {
      stdin.end();
    } catch {
      // ignore
    }
  };

  const cancel = async (reason?: string): Promise<boolean> => {
    const turn = activeTurn;
    if (closed || !turn) return false;
    turn.cancelled = true;
    turn.cancelReason = reason || 'Turn cancelled by user';
    try {
      stdin.write(
        JSON.stringify({
          type: 'control_request',
          request_id: `interrupt-${randomUUID()}`,
          request: { subtype: 'interrupt' },
        }) + '\n',
      );
      return true;
    } catch {
      return false;
    }
  };

  return {
    capabilities: { liveSteer: false, cancel: true },
    get isClosed() {
      return closed;
    },
    cancel,
    async runTurn({
      prompt,
      session,
      signal,
      progress,
      onActivity,
    }): Promise<PersistentSessionTurnResult> {
      if (closed) throw new Error('Claude stream-json session is closed');
      signal.throwIfAborted();

      let settled = false;
      let resolveTurn!: () => void;
      let rejectTurn!: (err: Error) => void;
      const turnDone = new Promise<void>((resolve, reject) => {
        resolveTurn = () => {
          if (!settled) {
            settled = true;
            resolve();
          }
        };
        rejectTurn = (err) => {
          if (!settled) {
            settled = true;
            reject(err);
          }
        };
      });
      void turnDone.catch(() => {});

      const turn: ActiveClaudeTurn = {
        sessionId: session ?? activeSessionId,
        cancelled: false,
        fallbackText: '',
        steps: new Map(),
        narrative: new Map(),
        commentarySeq: 0,
        turnStartedAt: Date.now(),
        progress,
        onActivity,
        resolve: resolveTurn,
        reject: rejectTurn,
      };
      activeTurn = turn;

      const onAbort = () => {
        void cancel('Aborted');
        rejectTurn(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
      };
      signal.addEventListener('abort', onAbort, { once: true });

      try {
        stdin.write(
          JSON.stringify({
            type: 'user',
            message: { role: 'user', content: prompt },
            ...(session || activeSessionId ? { session_id: session ?? activeSessionId } : {}),
          }) + '\n',
        );
        await turnDone;
        if (turn.cancelled) {
          return {
            content: turn.cancelReason || 'Turn cancelled by user',
            sessionId: turn.sessionId ?? activeSessionId,
            cancelled: true,
          };
        }
        const reply = (turn.result?.trim() || turn.postToolSegment?.trim() || turn.fallbackText.trim());
        if (!reply) throw new Error('Claude stream-json returned no final reply');
        const elapsedMs = Math.max(1, Date.now() - turn.turnStartedAt);
        const usage = turn.usage
          ? sanitizeTurnUsage({
              ...turn.usage,
              durationMs: turn.usage.durationMs ?? elapsedMs,
              source: 'cli_stream',
            })
          : undefined;
        return {
          content: reply,
          sessionId: turn.sessionId ?? activeSessionId,
          ...(usage ? { usage } : {}),
        };
      } finally {
        signal.removeEventListener('abort', onAbort);
        if (activeTurn === turn) {
          activeTurn = null;
        }
      }
    },
    close,
  };
}
