import { normalizeProgressSnapshot, type AgentProgressStep } from '../../progress/index.js';
import { createJsonRpcStdio } from '../jsonrpc.js';
import type { CliAdapter } from '../types.js';

export const minimax: CliAdapter = {
  executable: 'mcode',
  aliases: ['mcode'],
  args: () => ['acp'],
  parse: () => ({}),
  async run({ agent, prompt, session, stdin, stdout, signal, progress }) {
    let sessionId = session;
    let prompting = false;
    let content = '';
    let messageId: string | undefined;
    let nextMessage = false;
    const steps = new Map<string, AgentProgressStep>();

    const rpc = createJsonRpcStdio(stdin, stdout, signal, {
      onRequest(id, method, params) {
        if (method === 'session/request_permission') {
          const options = Array.isArray(params.options) ? params.options : [];
          const allow =
            agent.permissionMode !== 'read-only' &&
            options.find((opt: any) => opt?.kind === 'allow_once' || opt?.kind === 'allow_always');
          const reject = options.find((opt: any) => opt?.kind === 'reject_once' || opt?.kind === 'reject_always');
          const chosen = allow || reject;
          rpc.respond(id, {
            outcome: chosen?.optionId ? { outcome: 'selected', optionId: chosen.optionId } : { outcome: 'cancelled' },
          });
          return;
        }
        rpc.respond(id, { action: 'cancel' });
      },
      onNotification(method, params) {
        if (method !== 'session/update' || !prompting) return;
        if (params.sessionId && sessionId && params.sessionId !== sessionId) return;
        const update = params.update;
        if (!update || typeof update !== 'object') return;
        if (update.sessionUpdate === 'agent_message_chunk' && typeof update.content?.text === 'string') {
          const id = typeof update.messageId === 'string' ? update.messageId : undefined;
          if ((id && id !== messageId) || (!id && nextMessage)) content = '';
          messageId = id;
          nextMessage = false;
          content += update.content.text;
          return;
        }
        if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
          nextMessage = true;
          const id = String(update.toolCallId || update.id || update.title || 'tool');
          const status =
            update.status === 'failed' || update.status === 'error'
              ? 'failed'
              : update.status === 'completed' || update.status === 'done'
                ? 'done'
                : 'running';
          const prev = steps.get(id);
          steps.set(id, {
            kind: 'tool',
            label: String(update.title || update.name || prev?.label || 'Tool'),
            ...prev,
            id,
            status,
          });
          const snapshot = normalizeProgressSnapshot({ steps: [...steps.values()], toolCount: steps.size });
          if (snapshot) void progress(snapshot);
        }
      },
    });

    const onAbort = () => {
      if (sessionId && prompting) rpc.notify('session/cancel', { sessionId });
    };
    signal.addEventListener('abort', onAbort, { once: true });

    try {
      const init = await rpc.request('initialize', {
        protocolVersion: 1,
        clientInfo: { name: 'bubai', version: '1' },
        clientCapabilities: {},
      }, 30_000);

      let control: Record<string, any>;
      if (sessionId) {
        const resumeMethod = init?.agentCapabilities?.sessionCapabilities?.resume ? 'session/resume' : 'session/load';
        control = await rpc.request(resumeMethod, { sessionId, cwd: agent.workingDir, mcpServers: [] }, 30_000);
      } else {
        control = await rpc.request('session/new', { cwd: agent.workingDir, mcpServers: [] }, 30_000);
        if (typeof control?.sessionId !== 'string' || !control.sessionId) {
          throw new Error('minimax ACP returned no sessionId');
        }
        sessionId = control.sessionId;
      }

      const permOption = Array.isArray(control?.configOptions)
        ? control.configOptions.find((opt: any) => opt?.id === 'permissionMode')
        : undefined;
      const desiredPerm = agent.permissionMode === 'full-access' ? 'bypassPermissions' : 'auto';
      if (permOption?.currentValue !== desiredPerm && permOption?.options?.some((opt: any) => opt?.value === desiredPerm)) {
        await rpc.request('session/set_config_option', { sessionId, configId: 'permissionMode', value: desiredPerm }, 15_000);
      }

      prompting = true;
      const result = await rpc.request('session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text: prompt }],
      });
      if (result?.stopReason && result.stopReason !== 'end_turn') {
        throw new Error(`minimax ACP stopped with reason: ${result.stopReason}`);
      }
      if (!content.trim()) throw new Error('minimax returned no final reply');
      return { content: content.trim(), sessionId };
    } finally {
      signal.removeEventListener('abort', onAbort);
      rpc.close();
      stdin.end();
    }
  },
};
