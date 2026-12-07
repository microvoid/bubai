import type { CliId } from './types.js';

export const attachmentInstructions =
  'For greetings and requests you can answer from the conversation, reply directly without using tools. Only when returning a file attachment, write the file to $BUBAI_OUTPUT_DIR.';

export const proactivePostInstructions =
  'Do NOT use bub chat post for routine mid-turn progress updates (the UI already shows a live progress card; just return your final answer directly). Only run bub chat post --text "<message>" [--file <path>] [--top-level] when you need an extra standalone message—such as a --silent scheduled alert, an async background notification, a --top-level channel broadcast, or when the user explicitly asks you to post separately. For scheduled tasks or reminders, run: bub schedule add (--every <1m|10m|...> | --cron "<5-field>" [--tz <IANA>] | --at "<ISO>" | --in <30m|2h>) --prompt "<task>" [--silent] [--top-level] [--max-runs N], or manage via bub schedule <list|update|pause|resume|remove|run>. To delegate a subtask to another local bot and wait for its result (e.g. delegating Chrome/Computer Use work to a CodexApp bot), run: bub agent delegate --list or bub agent delegate --agent "<name|id>" --prompt "<task>" [--title "<short summary>"] [--session <key>] [--reasoning-effort low|medium|high|xhigh|max|ultra] [--model <id>]. Child progress streams into your progress card automatically, and any files written by the child to its $BUBAI_OUTPUT_DIR are copied into your $BUBAI_OUTPUT_DIR.';

// Grok receives the rules through its native protocol, separately from the prompt.
export function initialCliInstructions(cli: CliId, canProactivePost = false) {
  if (cli === 'grok') return '';
  return canProactivePost ? `${attachmentInstructions} ${proactivePostInstructions}` : attachmentInstructions;
}

export interface CliFiles {
  inputs: readonly string[];
  output: string;
}
