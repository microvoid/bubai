import type { CliAdapter } from '../types.js';

export const hermes: CliAdapter = {
  executable: 'hermes',
  promptMode: 'arg',
  outputMode: 'text',
  args(permission, session, prompt = '') {
    return [
      'chat',
      '-q',
      prompt,
      ...(permission === 'full-access' ? ['--yolo'] : []),
      ...(session ? ['--resume', session] : []),
    ];
  },
  parse: () => ({}),
};
