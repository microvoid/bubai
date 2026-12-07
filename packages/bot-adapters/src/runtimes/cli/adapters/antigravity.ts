import type { AgentProgressStepKind } from '../../../core/progress/index.js';
import type { CliAdapter } from '../types.js';

function stepKindFor(stepType: string, toolName?: string): AgentProgressStepKind {
  const key = (toolName || stepType).toLowerCase();
  if (/read|view|list_dir|list_resources/.test(key)) return 'read';
  if (/grep|find|search/.test(key)) return 'search';
  if (/command|shell|terminal|bash/.test(key)) return 'shell';
  if (/write|edit|replace|notebook_edit/.test(key)) return 'edit';
  if (/web|url|browser/.test(key)) return 'web';
  return 'tool';
}

export const antigravity: CliAdapter = {
  promptMode: 'arg',
  args(permission, session, prompt = '', runtime) {
    const perms =
      permission === 'read-only'
        ? ['--mode', 'plan', '--sandbox']
        : permission === 'workspace-write'
          ? ['--mode', 'accept-edits', '--sandbox']
          : ['--dangerously-skip-permissions'];
    return [
      '--output-format', 'stream-json',
      ...perms,
      ...(runtime?.model ? ['--model', runtime.model] : []),
      ...(runtime?.reasoningEffort ? ['--effort', runtime.reasoningEffort] : []),
      ...(session ? ['--resume', session] : []),
      `-p=${prompt}`,
    ];
  },
  parse(record) {
    const session =
      record.conversation_id ||
      record.result?.conversation_id ||
      record.step_update?.conversation_id;

    if (record.event === 'init') {
      return { session };
    }

    if (record.event === 'result' && record.result) {
      const res = record.result;
      const status = String(res.status || '').toUpperCase();
      if (status === 'ERROR' || status === 'FAILED' || res.error) {
        return { session, error: res.error || res.response || 'Antigravity turn failed' };
      }
      return { session, result: typeof res.response === 'string' ? res.response : '' };
    }

    if (record.event === 'step_update' && record.step_update) {
      const update = record.step_update;
      const stepType = String(update.step_type || '');
      if (
        !stepType ||
        stepType === 'user_input' ||
        stepType === 'planner_response' ||
        stepType === 'error_message' ||
        stepType === 'system_message'
      ) {
        return { session };
      }
      const state = String(update.state || '').toUpperCase();
      const status =
        state === 'ERROR' || state === 'FAILED'
          ? 'failed'
          : state === 'DONE' || state === 'COMPLETED'
            ? 'done'
            : 'running';
      const label =
        (typeof update.title === 'string' && update.title.trim()) ||
        (typeof update.summary === 'string' && update.summary.trim()) ||
        (typeof update.description === 'string' && update.description.trim()) ||
        (typeof update.tool_name === 'string' && update.tool_name.trim()) ||
        stepType;
      const toolName =
        typeof update.tool_name === 'string' && update.tool_name.trim()
          ? update.tool_name.trim()
          : undefined;
      const detail = toolName && toolName !== label ? toolName : undefined;
      return {
        session,
        steps: [
          {
            id: String(update.step_index ?? label),
            kind: stepKindFor(stepType, update.tool_name),
            label,
            ...(detail ? { detail } : {}),
            status,
          },
        ],
      };
    }

    return session ? { session } : {};
  },
};
