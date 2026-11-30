import { pi } from './pi.js';
import type { CliAdapter } from '../types.js';

export const ohMyPi: CliAdapter = {
  ...pi,
  executable: 'omp',
  aliases: ['omp'],
};
