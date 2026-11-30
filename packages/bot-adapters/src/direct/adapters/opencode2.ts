import { opencode } from './opencode.js';
import type { CliAdapter } from '../types.js';

export const opencode2: CliAdapter = {
  ...opencode,
  executable: 'opencode2',
};
