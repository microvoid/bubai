import type { CliAdapter } from '../types.js';

export const copilot: CliAdapter = {
  executable: 'copilot',
  promptMode: 'arg',
  outputMode: 'text',
  args(permission, session, prompt = '') {
    return [
      ...(permission === 'full-access' ? ['--allow-all-tools'] : []),
      ...(session ? ['--resume', session] : []),
      '-p',
      prompt,
    ];
  },
  parse: () => ({}),
};
