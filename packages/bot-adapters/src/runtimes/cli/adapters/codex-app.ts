import { normalizeProgressSnapshot, type AgentProgressStep } from '../../../core/progress/index.js';
import { createJsonRpcStdio } from '../jsonrpc.js';
import type { CliAdapter } from '../types.js';

export const codexApp: CliAdapter = {
  args: () => ['app-server', '--listen', 'stdio://'],
  parse: () => ({}),
  async run({ agent, prompt, session, stdin, stdout, signal, progress }) {
    const steps = new Map<string, AgentProgressStep>();
    const itemText = new Map<string, string>();
    let finalText = '';
    let turnError: string | undefined;
    let resolveTurn!: () => void;
    let rejectTurn!: (err: Error) => void;
    let settled = false;
    const turnDone = new Promise<void>((resolve, reject) => {
      resolveTurn = () => { if (!settled) { settled = true; resolve(); } };
      rejectTurn = (err) => { if (!settled) { settled = true; reject(err); } };
    });
    void turnDone.catch(() => {});

    const sandbox = agent.permissionMode === 'full-access' ? 'danger-full-access' : agent.permissionMode;
    const approveDecision = agent.permissionMode === 'read-only' ? 'decline' : 'acceptForSession';

    const rpc = createJsonRpcStdio(stdin, stdout, signal, {
      onClose: (err) => rejectTurn(err),
      onRequest(id, method) {
        if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') {
          rpc.respond(id, { decision: approveDecision });
          return;
        }
        if (method === 'item/permissions/requestApproval') {
          rpc.respond(id, { permissions: {}, scope: 'turn' });
          return;
        }
        if (method === 'mcpServer/elicitation/request') {
          rpc.respond(id, { action: 'cancel', content: null, _meta: null });
          return;
        }
        rpc.respond(id, { contentItems: [], success: false });
      },
      onNotification(method, params) {
        if (method === 'item/started' || method === 'item/completed') {
          const item = params.item;
          if (!item || typeof item !== 'object') return;
          if (item.type === 'agentMessage') {
            const id = String(item.id || 'msg');
            if (method === 'item/completed') {
              if (item.phase === 'final_answer' && typeof item.text === 'string') {
                finalText = item.text;
              } else if (typeof item.text === 'string' && !itemText.has(id)) {
                itemText.set(id, item.text);
              }
            }
            return;
          }
          if (item.type === 'commandExecution' || item.type === 'fileChange' || item.type === 'mcpToolCall') {
            const id = String(item.id || item.type);
            const kind = item.type === 'commandExecution' ? 'shell' : item.type === 'fileChange' ? 'edit' : 'tool';
            const label = String(item.command || item.tool || item.type);
            const status =
              item.status === 'failed' || (typeof item.exitCode === 'number' && item.exitCode !== 0)
                ? 'failed'
                : method === 'item/completed'
                  ? 'done'
                  : 'running';
            steps.set(id, { id, kind, label, status });
            const snapshot = normalizeProgressSnapshot({ steps: [...steps.values()], toolCount: steps.size });
            if (snapshot) void progress(snapshot);
          }
          return;
        }
        if (method === 'item/agentMessage/delta') {
          const id = String(params.itemId || 'msg');
          itemText.set(id, (itemText.get(id) ?? '') + String(params.delta ?? ''));
          return;
        }
        if (method === 'turn/completed') {
          const turn = params.turn;
          if (turn?.status === 'failed' || turn?.error) {
            turnError = String(turn?.error?.message || turn?.error || 'Codex App turn failed');
          }
          resolveTurn();
        }
      },
    });

    const onAbort = () => rejectTurn(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
    signal.addEventListener('abort', onAbort, { once: true });

    try {
      await rpc.request('initialize', {
        clientInfo: { name: 'bubai', version: '1' },
        capabilities: { experimentalApi: true },
      }, 30_000);
      rpc.notify('initialized');

      const runtime = agent.runtime;
      const threadConfig: Record<string, unknown> = {
        shell_environment_policy: { inherit: 'all' },
        ...(runtime?.reasoningEffort ? { model_reasoning_effort: runtime.reasoningEffort } : {}),
      };
      const threadOverrides = {
        ...(runtime?.model ? { model: runtime.model } : {}),
        ...(runtime?.serviceTier ? { serviceTier: runtime.serviceTier } : {}),
      };

      let threadId = session;
      if (threadId) {
        await rpc.request('thread/resume', {
          threadId,
          cwd: agent.workingDir,
          approvalPolicy: 'never',
          sandbox,
          ...threadOverrides,
          config: threadConfig,
        }, 30_000);
      } else {
        const started = await rpc.request('thread/start', {
          cwd: agent.workingDir,
          approvalPolicy: 'never',
          sandbox,
          ...threadOverrides,
          config: threadConfig,
        }, 30_000);
        threadId = started?.thread?.id || started?.threadId;
        if (!threadId) throw new Error('codex-app thread/start returned no threadId');
      }

      await rpc.request('turn/start', {
        threadId,
        input: [{ type: 'text', text: prompt }],
        ...(runtime?.model ? { model: runtime.model } : {}),
        ...(runtime?.reasoningEffort ? { effort: runtime.reasoningEffort } : {}),
        ...(runtime?.serviceTier ? { serviceTier: runtime.serviceTier } : {}),
      }, 30_000);

      await turnDone;
      if (turnError) throw new Error(turnError);
      const reply = (finalText || [...itemText.values()].join('')).trim();
      if (!reply) throw new Error('codex-app returned no final reply');
      return { content: reply, sessionId: threadId };
    } finally {
      signal.removeEventListener('abort', onAbort);
      rpc.close();
      stdin.end();
    }
  },
};
