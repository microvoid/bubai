import { opencode } from './opencode.js';
import type { CliAdapter } from '../types.js';

export const mimocode: CliAdapter = {
  ...opencode,
  executable: 'mimo',
  aliases: ['mimo'],
  args(permission, session, prompt = '') {
    return [
      'run',
      '--format', 'json',
      ...(permission === 'full-access' ? ['--trust'] : []),
      ...(session ? ['--session', session] : []),
      '--',
      prompt,
    ];
  },
};
