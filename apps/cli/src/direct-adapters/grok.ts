import { parseMessageStream } from './claude';
import type { CliAdapter } from './types';

export const grok: CliAdapter = {
  args(permission, session) {
    const perms = {
      'read-only': ['--sandbox', 'read-only', '--permission-mode', 'plan'],
      'workspace-write': ['--sandbox', 'workspace', '--permission-mode', 'acceptEdits'],
      'full-access': ['--permission-mode', 'bypassPermissions'],
    };
    return [
      '--output-format', 'streaming-messages-json',
      ...perms[permission],
      ...(session ? ['--resume', session] : []),
      '-p',
    ];
  },
  parse: (record) => parseMessageStream(record, 'Grok'),
};
