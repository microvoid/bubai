import { Database } from 'bun:sqlite';
import {
  existsSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

type Cli = 'codex' | 'grok' | 'claude';
export const presetEnvProbe = '/usr/bin/printenv PRESET_E2E_ENV_CHECK && /usr/bin/printenv LANG';
export interface DirectTurnObservationRequest {
  cli: Cli;
  cwd: string;
  startedAt: number;
  marker: string;
  /** User-provided strings to look for in the marker-bearing native user message. */
  expectedInstructions?: string[];
  sessionId?: string;
  timeoutMs?: number;
  /** Native CLI data directory. Defaults to the same environment as the bridge. */
  nativeHome?: string;
}
export interface DirectTurnObservation {
  source: 'codex-rollout' | 'grok-session' | 'claude-session' | 'unobserved';
  sessionId?: string;
  cwd?: string;
  sandbox?: string;
  matchedInstructions?: string[];
  model?: string;
  reasoningEffort?: string;
  /** A native runtime setting, not a measurement of the provider's billing lane. */
  serviceTier?: string;
  /** Exact, allowlisted output from the dedicated printenv tool call. */
  envProbe?: { exitCode: number; marker?: string; lang?: string };
}

const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
function fileContents(file: string, startedAt = 0) {
  if (!existsSync(file)) return;
  const stat = statSync(file);
  if (
    !stat.isFile() ||
    stat.mtimeMs + 1000 < startedAt ||
    stat.size > 64 * 1024 * 1024
  )
    return;
  return readFileSync(file, 'utf8');
}
function records(file: string, startedAt: number) {
  const lines = fileContents(file, startedAt)?.split('\n') ?? [];
  // Native writers may be appending their final record while the UI finishes.
  if (lines.at(-1)) {
    try {
      JSON.parse(lines.at(-1)!);
    } catch {
      lines.pop();
    }
  }
  return lines.filter(Boolean).map((line) => JSON.parse(line));
}
function sessionNames(dir: string, sessionId?: string) {
  const names = existsSync(dir) ? readdirSync(dir) : [];
  return names.filter(
    (name) =>
      uuid.test(name.replace(/\.jsonl$/, '')) &&
      (!sessionId || name.replace(/\.jsonl$/, '') === sessionId),
  );
}
function nativeUserText(content: unknown): string {
  if (typeof content === 'string') return content;
  return Array.isArray(content)
    ? content
        .map((block) => (typeof block?.text === 'string' ? block.text : ''))
        .join('\n')
    : '';
}
function matchedInstructions(
  req: DirectTurnObservationRequest,
  messages: string[],
): Pick<DirectTurnObservation, 'matchedInstructions'> {
  if (!req.expectedInstructions) return {};
  return {
    matchedInstructions: req.expectedInstructions.filter(
      (instruction) =>
        instruction.length > 0 &&
        messages.some((message) => message.includes(instruction)),
    ),
  };
}
function nativeValue(value: unknown) {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}
function sameDir(a: unknown, b: string) {
  return (
    typeof a === 'string' &&
    (a === b || (existsSync(a) && realpathSync(a) === b))
  );
}

function codexEnvProbe(item: any, cwd: string): DirectTurnObservation['envProbe'] {
  if (!Array.isArray(item.command) || !(sameDir(item.cwd, cwd) || item.cwd === pathToFileURL(cwd).href))
    return;
  const [shell, flag, command] = item.command;
  if (
    item.command.length !== 3 ||
    typeof shell !== 'string' ||
    !['sh', 'bash', 'zsh'].includes(path.basename(shell)) ||
    !['-c', '-lc'].includes(flag) ||
    command !== presetEnvProbe ||
    typeof item.exit_code !== 'number' ||
    typeof item.aggregated_output !== 'string'
  ) return;
  const result: NonNullable<DirectTurnObservation['envProbe']> = { exitCode: item.exit_code };
  const lines = item.aggregated_output.replace(/\r?\n$/, '').split(/\r?\n/);
  if (lines.length === 2) {
    result.marker = ['ok', 'host-control'].includes(lines[0]!) ? lines[0] : '<unexpected>';
    result.lang = ['C', 'C.UTF-8'].includes(lines[1]!) ? lines[1] : '<unexpected>';
  }
  return result;
}

function codexTurn(
  req: DirectTurnObservationRequest,
  home: string,
): DirectTurnObservation | undefined {
  const dbRoot =
    process.env.CODEX_SQLITE_HOME && !req.nativeHome
      ? process.env.CODEX_SQLITE_HOME
      : home;
  if (!existsSync(dbRoot)) return;
  const file = readdirSync(dbRoot)
    .filter((f) => /^state_\d+\.sqlite$/.test(f))
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))[0];
  if (!file) return;
  // The state index selects this run's cwd/ID before any conversation file is read.
  const db = new Database(path.join(dbRoot, file), { readonly: true });
  let candidates: { id: string; rollout_path: string }[];
  try {
    candidates = db
      .query(
        'SELECT id, rollout_path FROM threads WHERE cwd = ? AND updated_at >= ? AND (? IS NULL OR id = ?) ORDER BY updated_at DESC',
      )
      .all(
        req.cwd,
        Math.floor(req.startedAt / 1000) - 1,
        req.sessionId ?? null,
        req.sessionId ?? null,
      ) as typeof candidates;
  } finally {
    db.close();
  }
  for (const row of candidates) {
    if (
      !uuid.test(row.id) ||
      !path.basename(row.rollout_path).endsWith(row.id + '.jsonl')
    )
      continue;
    let appliedTier: string | undefined;
    let context: any;
    let envProbe: DirectTurnObservation['envProbe'];
    const matched: string[] = [];
    for (const record of records(row.rollout_path, req.startedAt)) {
      if (!(Date.parse(record.timestamp) >= req.startedAt - 1000)) continue;
      const p = record.payload;
      if (record.type === 'event_msg' && p?.type === 'task_started') {
        if (matched.length) break;
        context = undefined;
      } else if (
        record.type === 'event_msg' &&
        p?.type === 'thread_settings_applied' &&
        p.thread_settings
      ) {
        appliedTier = nativeValue(p.thread_settings.service_tier);
      } else if (record.type === 'turn_context' && sameDir(p?.cwd, req.cwd)) {
        context = p;
      } else if (record.type === 'event_msg' && p?.type === 'item_completed' && p.item?.type === 'CommandExecution') {
        if (matched.length && context && (!context.turn_id || p.turn_id === context.turn_id))
          envProbe = codexEnvProbe(p.item, req.cwd) ?? envProbe;
      } else {
        const userText =
          record.type === 'event_msg' && p?.type === 'user_message'
            ? nativeUserText(p.message)
            : record.type === 'event_msg' && p?.type === 'item_completed' && p.item?.type === 'UserMessage'
              ? nativeUserText(p.item.content)
            : record.type === 'response_item' && p?.role === 'user'
              ? nativeUserText(p.content)
              : '';
        if (userText.includes(req.marker)) matched.push(userText);
      }
      if (
        matched.length &&
        context &&
        record.type === 'event_msg' &&
        p?.type === 'task_complete'
      )
        break;
    }
    if (matched.length && context) {
      const rt = context.collaboration_mode?.settings;
      const sandbox = nativeValue(context.sandbox_policy?.type);
      return {
        source: 'codex-rollout',
        sessionId: row.id,
        cwd: req.cwd,
        sandbox,
        model: nativeValue(context.model ?? rt?.model),
        reasoningEffort: nativeValue(
          context.effort ?? context.reasoning_effort ?? rt?.reasoning_effort,
        ),
        serviceTier: nativeValue(context.service_tier) ?? appliedTier,
        ...(envProbe && { envProbe }),
        ...matchedInstructions(req, matched),
      };
    }
  }
}

function grokTurn(
  req: DirectTurnObservationRequest,
  home: string,
): DirectTurnObservation | undefined {
  const bucket = path.join(home, 'sessions', encodeURIComponent(req.cwd));
  for (const id of sessionNames(bucket, req.sessionId)) {
    const dir = path.join(bucket, id);
    const rows = records(path.join(dir, 'updates.jsonl'), req.startedAt);
    const matched = rows.flatMap((row) => {
      const update = row.params?.update ?? row.update;
      if (update?.sessionUpdate !== 'user_message_chunk') return [];
      const userText = nativeUserText(update.content?.text ?? update.content);
      return userText.includes(req.marker) ? [userText] : [];
    });
    if (!matched.length) continue;
    const raw = fileContents(path.join(dir, 'summary.json'), req.startedAt);
    if (!raw) continue;
    const s = JSON.parse(raw);
    if ((s.session_id ?? s.id ?? id) !== id) continue;
    return {
      source: 'grok-session',
      sessionId: id,
      cwd: req.cwd,
      model: nativeValue(s.current_model_id),
      reasoningEffort: nativeValue(s.reasoning_effort),
      ...matchedInstructions(req, matched),
    };
  }
}

function claudeTurn(
  req: DirectTurnObservationRequest,
  home: string,
): DirectTurnObservation | undefined {
  const project = path.join(
    home,
    'projects',
    req.cwd.replace(/[^a-zA-Z0-9-]/g, '-'),
  );
  for (const file of sessionNames(project, req.sessionId).filter((f) =>
    f.endsWith('.jsonl'),
  )) {
    const id = file.slice(0, -6);
    const matched: string[] = [];
    for (const row of records(path.join(project, file), req.startedAt)) {
      if (
        row.sessionId !== id ||
        !sameDir(row.cwd, req.cwd) ||
        !(Date.parse(row.timestamp) >= req.startedAt - 1000)
      )
        continue;
      if (row.type === 'user') {
        const userText = nativeUserText(row.message?.content);
        if (userText.includes(req.marker)) matched.push(userText);
      }
      if (
        matched.length &&
        row.type === 'assistant' &&
        !row.error &&
        row.message?.model &&
        row.message.model !== '<synthetic>'
      ) {
        return {
          source: 'claude-session',
          sessionId: id,
          cwd: req.cwd,
          model: nativeValue(row.message.model),
          ...matchedInstructions(req, matched),
        };
      }
    }
  }
}

/** Inspect only native artifacts associated with this workspace and unique UI prompt. */
export async function observeDirectTurn(
  input: DirectTurnObservationRequest,
): Promise<DirectTurnObservation> {
  if (!input.marker.trim() || !Number.isFinite(input.startedAt))
    throw new Error('Missing Direct observation marker or start time');
  // A completed acceptance run may have removed its disposable workspace.
  // The runner retains its canonical absolute path in the per-case evidence.
  if (!path.isAbsolute(input.cwd)) throw new Error('Expected an absolute Direct workspace path');
  const req = { ...input, cwd: existsSync(input.cwd) ? realpathSync(input.cwd) : path.normalize(input.cwd) };
  if (req.sessionId && !uuid.test(req.sessionId))
    throw new Error('Invalid native session ID');
  const homes = {
    codex: process.env.CODEX_HOME,
    grok: process.env.GROK_HOME,
    claude: process.env.CLAUDE_CONFIG_DIR,
  };
  const home =
    req.nativeHome ?? homes[req.cli] ?? path.join(homedir(), '.' + req.cli);
  const read = { codex: codexTurn, grok: grokTurn, claude: claudeTurn }[
    req.cli
  ];
  const deadline = Date.now() + (req.timeoutMs ?? 8000);
  do {
    try {
      const result = read(req, home);
      if (result) return result;
    } catch (err) {
      // A missing native artifact or an atomic rename can race a completed UI reply.
      if (
        !(err instanceof SyntaxError) &&
        (err as NodeJS.ErrnoException).code !== 'ENOENT' &&
        !['SQLITE_BUSY', 'SQLITE_LOCKED'].includes(
          (err as { code?: string }).code ?? '',
        )
      )
        throw err;
    }
    if (Date.now() >= deadline) break;
    await Bun.sleep(250);
  } while (Date.now() <= deadline);
  return { source: 'unobserved' };
}
