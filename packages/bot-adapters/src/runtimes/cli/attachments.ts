import type { BotTurnStaticServeContext } from '@bubai/chat-client';
import type { CliId } from './types.js';

export const attachmentInstructions = [
  'Response & attachment rules:',
  '- For greetings and requests you can answer directly from the conversation, reply directly without unnecessary tool calls.',
  '- Only when returning a file attachment, write the file to $BUBAI_OUTPUT_DIR (files written there are automatically uploaded and attached when the turn finishes).',
  '- NEVER include file:/// links, $BUBAI_OUTPUT_DIR paths, or local cache paths in user-facing chat text; always refer to attachments by their original filename.',
].join('\n');

export const proactivePostInstructions = [
  'BubAI CLI tools (available inside this turn):',
  '- Chat history: `bub chat history [--limit N] [--scope current|ambient|channel] [--thread <threadId>] [--before <id>] [--json]` — `current`: current main channel or current thread; `ambient`: main-channel background before this thread forked; `channel`: latest main-channel messages; `--thread <threadId>`: read a specific thread.',
  '- Channel search & shared context: `bub chat search <query> [--limit N] [--thread <id>] [--sender <name>] [--has-attachments] [--json]` searches full channel history; `bub chat threads [--limit N] [--json]` lists active threads with summaries; `bub chat pins [--json]` reads pinned messages; `bub chat canvas [--json]` reads the shared channel canvas; `bub chat handoff [--summary "<checkpoint>"] [--json]` schedules a clean next-turn session handoff.',
  '- Read full message & attachments: `bub chat read <messageId> --json` — fetches full message content and downloads its attachments locally, returning `localPath` for each file.',
  '- Outbound post: `bub chat post --text "<message>" [--file <path>...] [--kind progress|auxiliary|final] [--top-level | --thread <messageId|self>] [--reply-to <messageId>] [--stdin] [--json]` (pass `--text -` or `--stdin` with a quoted heredoc for multi-line Markdown; attach `--file` before or with `--kind final`, not after) — by default, simply return your final answer directly without calling `bub chat post`. Only use `--kind progress` when the user explicitly requests status updates or at key milestones of a long-running task (updates the live progress card in-place without posting a chat bubble; `--file`, `--top-level`, and `--thread` are rejected—use `--kind auxiliary` for those; rejected after `--kind final` is published). `--kind auxiliary` (default): standalone note/broadcast; pass `--thread self` ONLY in a main channel (never when already inside a thread, where `--thread self` is rejected) after `--kind final` to open a detail thread under your own reply. `--kind final`: idempotently publish this turn\'s sole final reply and suppress duplicate auto-settlement.',
  '- Schedules: `bub schedule add (--every <1m|10m|...> | --cron "<5-field>" [--tz <IANA>] | --at "<ISO>" | --in <30m|2h>) --prompt "<task>" [--silent] [--top-level] [--max-runs N]` (supports `--prompt -` or `--stdin`) or `bub schedule <list|update|pause|resume|remove|run>`.',
  '- External IM push: `bub im chats [--platform <feishu|...>] [--json]` lists authorized IM chats for this bot; `bub im send --chat <name|chatId|bindingId> [--text "<message>"|-] [--file <path>...] [--platform <feishu|...>] [--idempotency-key <key>] [--stdin] [--json]` sends directly to an authorized IM chat.',
  '- Site hosting (when bub.site plugin is enabled): `bub site publish <dir> --slug <slug> [--name <name>] [--visibility private|workspace|link|public] [--schema <file.sql>] [--config <site.json>] [--json]` publishes persistent static+SQLite sites (`site.bubai.app/<slug>/` with `/_bub/sdk.js`, `/api/me`, `/api/tables/*`, `/api/query/*`). Security defaults: `db.defaultRead` is `false` (all tables deny browser reads unless explicitly declared in `site.json`); for `public`/`link` forms or multi-user apps, NEVER set `defaultRead: true` or grant `read`/`update`/`delete: "all"` on user-submitted tables—declare `{ "ownerColumn": "owner_id", "insert": "all", "read": "owner"|"none", "update": "owner", "delete": "owner", "writableColumns": [...] }` and `$auth.uid` named SQL queries, and NEVER render untrusted data with `innerHTML` (use `textContent` / DOM nodes). Manage SQLite via `bub site db <tables|query|exec|snapshot> --slug <slug>` and permissions via `bub site access --slug <slug>`.',
  '- Delegation: `bub agent delegate --list` or `bub agent delegate --agent "<name|id>" --prompt "<task>" [--title "<short summary>"] [--session <key>] [--mirror | --silent] [--copy-outputs | --output-dir <dir>] [--reasoning-effort low|medium|high|xhigh|max|ultra] [--model <id>]` (works seamlessly for both local bots on this machine and remote online bots on other devices in the same workspace/channel). By default (`delegateVisibility: progress-only`), delegation does not post child chat bubbles and only bubbles progress into your live progress card; pass `--mirror` only when the user wants child progress/results mirrored into the thread. Each delegated child automatically receives its own isolated output directory (`$BUBAI_OUTPUT_DIR`) injected by the daemon—do NOT put `$BUBAI_OUTPUT_DIR` inside double-quoted `--prompt "..."` (use `--prompt -` or single quotes if referencing shell variables). Each run writes a compact record to `<stateDir>/delegate-runs/<subId>.json` and persists child output files under `<stateDir>/delegate-outputs/<subId>/` (NOT auto-copied into your $BUBAI_OUTPUT_DIR unless you pass `--copy-outputs` / `--output-dir` or copy chosen files yourself).',
].join('\n');

export function buildStaticServeTurnInstruction(staticServe?: BotTurnStaticServeContext): string {
  if (!staticServe?.enabled) return '';
  const mountsText = staticServe.mounts?.length
    ? staticServe.mounts.map((m) => `/${m.prefix}${m.writable ? ' (writable)' : ' (read-only)'}`).join(', ')
    : '/out (writable), /workspace (read-only)';
  return `- Static preview: \`bub static expose <file-or-dir> [--live] [--mount out|workspace] [--entry index.html] [--name <label>] [--no-attach] [--json]\` — unified attachment & preview command: exposing a single file publishes one downloadable + previewable upload attachment (same as writing to $BUBAI_OUTPUT_DIR); exposing a directory publishes a persistent hosted site bundle that stays live offline (pass \`--live\` or \`--mount workspace\` for a live tunnel from ${mountsText}).`;
}

// Grok receives the rules through its native protocol, separately from the prompt.
export function initialCliInstructions(
  cli: CliId,
  canProactivePost = false,
  staticServe?: BotTurnStaticServeContext,
) {
  if (cli === 'grok') return '';
  const staticLine = buildStaticServeTurnInstruction(staticServe);
  if (canProactivePost) {
    const tools = staticLine ? `${proactivePostInstructions}\n${staticLine}` : proactivePostInstructions;
    return `${attachmentInstructions}\n\n${tools}`;
  }
  return staticLine ? `${attachmentInstructions}\n\n${staticLine}` : attachmentInstructions;
}

export interface CliFiles {
  inputs: readonly string[];
  output: string;
}
