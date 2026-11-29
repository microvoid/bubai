import type { CliId } from './types.js';

export const attachmentInstructions =
  'For greetings and requests you can answer from the conversation, reply directly without using tools. Only when returning a file attachment, write the file to $BUBAI_OUTPUT_DIR.';

// Grok receives the rules through its native protocol, separately from the prompt.
export function initialCliInstructions(cli: CliId) {
  return cli === 'grok' ? '' : attachmentInstructions;
}

export interface CliFiles {
  inputs: readonly string[];
  output: string;
}
