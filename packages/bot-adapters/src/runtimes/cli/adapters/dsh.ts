import { randomUUID } from 'node:crypto';
import { normalizeProgressSnapshot, type AgentProgressStep } from '../../../core/progress/index.js';
import { createJsonRpcStdio } from '../jsonrpc.js';
import type { CliAdapter } from '../types.js';

export const dsh: CliAdapter = {
  args: () => [],
  parse: () => ({}),
  async run({ agent, prompt, session, stdin, stdout, signal, progress }) {
    const sessionId = session || `session-${randomUUID()}`;
    const steps = new Map<string, AgentProgressStep>();
    const toolNames = new Map<string, string>();
    let textBuffer = '';
    let turnError: string | undefined;
    let prompting = false;
    let settled = false;
    let resolveTurn!: () => void;
    let rejectTurn!: (err: Error) => void;
    const turnDone = new Promise<void>((resolve, reject) => {
      resolveTurn = () => { if (!settled) { settled = true; resolve(); } };
      rejectTurn = (err) => { if (!settled) { settled = true; reject(err); } };
    });
    void turnDone.catch(() => {});

    const rpc = createJsonRpcStdio(stdin, stdout, signal, {
      onClose: (err) => rejectTurn(err),
      onNotification(method, params) {
        if (params.sessionId && params.sessionId !== sessionId) return;
        if (method === 'session.event') {
          const ev = params.event;
          if (!ev || typeof ev !== 'object') return;
          if (ev.type === 'tool/call') {
            const callId = String(ev.data?.callId || ev.data?.name || 'tool');
            const name = String(ev.data?.name || 'tool');
            toolNames.set(callId, name);
            steps.set(callId, { id: callId, kind: 'tool', label: name, status: 'running' });
            const snapshot = normalizeProgressSnapshot({ steps: [...steps.values()], toolCount: steps.size });
            if (snapshot) void progress(snapshot);
          } else if (ev.type === 'tool/result') {
            const callId = String(ev.data?.message?.source?.callId || '');
            const name = toolNames.get(callId) || 'tool';
            const contentBlocks = ev.data?.message?.content;
            const isError = Array.isArray(contentBlocks) && contentBlocks.some((c: any) => c?.isError === true);
            if (callId) {
              steps.set(callId, { id: callId, kind: 'tool', label: name, status: isError ? 'failed' : 'done' });
              const snapshot = normalizeProgressSnapshot({ steps: [...steps.values()], toolCount: steps.size });
              if (snapshot) void progress(snapshot);
            }
          } else if (ev.type === 'assistant/message') {
            const blocks = ev.data?.message?.content;
            if (Array.isArray(blocks)) {
              textBuffer = blocks
                .filter((b: any) => b?.type === 'text' && typeof b.text === 'string')
                .map((b: any) => b.text)
                .join('');
            }
          } else if (ev.type === 'turn/end') {
            const reason = ev.data?.reason;
            if (reason?.kind === 'error') {
              turnError = String(reason.error?.message || `dsh turn failed (${reason.kind})`);
            }
          }
          return;
        }
        if (method === 'session.status' && params.status === 'idle' && prompting) {
          resolveTurn();
        }
      },
    });

    const onAbort = () => rejectTurn(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
    signal.addEventListener('abort', onAbort, { once: true });

    try {
      await rpc.request('initialize', { cwd: agent.workingDir }, 30_000);
      prompting = true;
      await rpc.request('session/prompt', {
        sessionId,
        contentBlocks: [{ type: 'text', text: prompt }],
      }, 30_000);

      await turnDone;
      if (turnError) throw new Error(turnError);
      const reply = textBuffer.trim();
      if (!reply) throw new Error('dsh returned no final reply');
      return { content: reply, sessionId };
    } finally {
      signal.removeEventListener('abort', onAbort);
      rpc.notify('shutdown');
      rpc.close();
      stdin.end();
    }
  },
};
