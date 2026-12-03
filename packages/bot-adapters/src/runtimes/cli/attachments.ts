import type { CliId } from './types.js';

export const attachmentInstructions =
  'For greetings and requests you can answer from the conversation, reply directly without using tools. Only when returning a file attachment, write the file to $BUBAI_OUTPUT_DIR.';

export const proactivePostInstructions =
  'To send an intermediate progress update or follow-up message directly to this conversation, run: bub chat post --text "<message>" [--file <path>] [--top-level]. For scheduled tasks or reminders, run: bub schedule add (--every <1m|10m|...> | --cron "<5-field>" [--tz <IANA>] | --at "<ISO>" | --in <30m|2h>) --prompt "<task>" [--silent] [--top-level] [--max-runs N], or manage via bub schedule <list|update|pause|resume|remove|run>.';

// Grok receives the rules through its native protocol, separately from the prompt.
export function initialCliInstructions(cli: CliId, canProactivePost = false) {
  if (cli === 'grok') return '';
  return canProactivePost ? `${attachmentInstructions} ${proactivePostInstructions}` : attachmentInstructions;
}

export interface CliFiles {
  inputs: readonly string[];
  output: string;
}
