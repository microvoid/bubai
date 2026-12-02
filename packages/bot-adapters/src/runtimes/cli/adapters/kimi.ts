import { parseMessageStream } from './claude.js';
import type { CliAdapter } from '../types.js';

export const kimi: CliAdapter = {
  promptMode: 'arg',
  args(permission, session, prompt = '') {
    return [
      '--print',
      '--output-format', 'stream-json',
      ...(permission === 'full-access' ? ['--yolo'] : []),
      ...(session ? ['--session', session] : []),
      '-p',
      prompt,
    ];
  },
  parse: (record) => parseMessageStream(record, 'Kimi'),
};
