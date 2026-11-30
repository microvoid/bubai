import type { CliAdapter } from '../types.js';

export const kiroCli: CliAdapter = {
  promptMode: 'arg',
  outputMode: 'text',
  args(permission, session, prompt = '') {
    return [
      'chat',
      '--no-interactive',
      ...(permission === 'full-access' ? ['--trust-all-tools'] : []),
      ...(session ? ['--resume-id', session] : []),
      prompt,
    ];
  },
  parse: () => ({}),
};
