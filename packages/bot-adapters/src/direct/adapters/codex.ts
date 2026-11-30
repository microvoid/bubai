import type { CliAdapter } from '../types.js';
export const codex: CliAdapter = {
  args(permission, session, _prompt, runtime) {
    const perms =
      permission === 'full-access'
        ? ['--dangerously-bypass-approvals-and-sandbox']
        : ['--sandbox', permission];
    return [
      'exec',
      '--json',
      '--skip-git-repo-check',
      ...perms,
      ...(session ? ['resume'] : []),
      ...(runtime?.model ? ['--model', runtime.model] : []),
      ...(runtime?.reasoningEffort ? ['-c', `model_reasoning_effort=${JSON.stringify(runtime.reasoningEffort)}`] : []),
      ...(runtime?.serviceTier ? ['-c', `service_tier=${JSON.stringify(runtime.serviceTier)}`] : []),
      ...(session ? [session] : []),
      '-',
    ];
  },
  parse(record, runtime) {
    if (record.type === 'thread.started') return { session: record.thread_id };
    if (record.type === 'turn.failed') return { error: record.error?.message || 'Codex turn failed' };
    const item = record.item;
    if (!item || !['item.started', 'item.updated', 'item.completed'].includes(record.type)) return {};
    if (item.type === 'agent_message') return { result: item.text };
    // Codex reports an unsupported service tier as a successful turn with a
    // recoverable error item. Surface the native diagnostic to the caller.
    if (runtime?.serviceTier && item.type === 'error' && /^Configured service tier .*will be omitted from requests/i.test(item.message))
      return { error: item.message };
    if (item.type === 'reasoning') return {};
    const kind = item.type === 'command_execution' ? 'shell' : item.type === 'file_change' ? 'edit' : 'tool';
    return {
      steps: [
        {
          id: item.id,
          kind,
          label: item.command || item.tool || item.type,
          status:
            item.status === 'failed' || (typeof item.exit_code === 'number' && item.exit_code !== 0)
              ? 'failed'
              : record.type === 'item.completed'
                ? 'done'
                : 'running',
        },
      ],
    };
  },
};
