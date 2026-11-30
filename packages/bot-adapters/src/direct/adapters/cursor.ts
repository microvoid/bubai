import { parseMessageStream } from './claude.js';
import type { CliAdapter } from '../types.js';

export const cursor: CliAdapter = {
  promptMode: 'arg',
  args(permission, session, prompt = '') {
    return [
      '-p',
      '--output-format', 'stream-json',
      ...(permission === 'full-access' ? ['--force'] : []),
      ...(session ? ['--resume', session] : []),
      prompt,
    ];
  },
  parse: (record) => parseMessageStream(record, 'Cursor'),
};
