import type { AgentProgressStepKind } from '../../progress/index.js';
import type { CliAdapter } from '../types.js';

function toolKindFor(tool: string): AgentProgressStepKind {
  const key = tool.toLowerCase();
  if (/read|list|view/.test(key)) return 'read';
  if (/grep|glob|find|search/.test(key)) return 'search';
  if (/bash|shell|exec|cmd/.test(key)) return 'shell';
  if (/write|edit|patch/.test(key)) return 'edit';
  if (/web|fetch/.test(key)) return 'web';
  return 'tool';
}

export const opencode: CliAdapter = {
  executable: 'opencode',
  promptMode: 'arg',
  args(permission, session, prompt = '') {
    return [
      'run',
      '--format', 'json',
      ...(permission === 'full-access' ? ['--auto'] : []),
      ...(session ? ['--session', session] : []),
      '--',
      prompt,
    ];
  },
  parse(record) {
    const session = record.sessionID || record.part?.sessionID;
    if (record.type === 'error') {
      const msg =
        record.error?.data?.message ||
        record.error?.message ||
        record.message ||
        'OpenCode turn failed';
      return { session, error: String(msg) };
    }
    if (record.type === 'text' && typeof record.part?.text === 'string') {
      return { session, delta: record.part.text };
    }
    if (record.type === 'tool_use' && record.part) {
      const part = record.part;
      const rawStatus = String(part.state?.status || '').toLowerCase();
      const status =
        rawStatus === 'error' || rawStatus === 'failed'
          ? 'failed'
          : rawStatus === 'completed' || rawStatus === 'done'
            ? 'done'
            : 'running';
      const label = part.state?.title || part.tool || 'tool';
      return {
        session,
        steps: [
          {
            id: String(part.callID || part.id || label),
            kind: toolKindFor(String(part.tool || label)),
            label: String(label),
            status,
          },
        ],
      };
    }
    return session ? { session } : {};
  },
};
