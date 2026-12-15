import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  basenameOf,
  extractThoughtFullText,
  extractThoughtHeadline,
  isInternalMetaTool,
  summarizeShellCommand,
  truncateLabel,
  type AgentProgressNarrativeItem,
  type AgentProgressStep,
  type AgentProgressStepKind,
} from '../../../core/progress/index.js';
import type { CliActivityMonitor, CliAdapter, StreamEvent } from '../types.js';

const CONVERSATION_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_TRANSCRIPT_CHUNK_BYTES = 8 * 1024 * 1024;
const MAX_TRANSCRIPT_FILE_BYTES = 64 * 1024 * 1024;
const MAX_TASK_LOG_FILES = 512;

interface EnrichedToolMetadata {
  kind?: AgentProgressStepKind;
  label?: string;
  detail?: string;
}

interface RawTranscriptToolCall {
  name?: string;
  args?: unknown;
  arguments?: unknown;
  function?: {
    name?: string;
    arguments?: unknown;
  };
}

export function resolveAntigravityBrainDir(): string {
  const override = process.env.BUBAI_ANTIGRAVITY_BRAIN_DIR?.trim();
  return override || path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain');
}

function resolveSessionActivityPaths(conversationId: string): { transcriptPath: string; tasksDir: string } {
  const sysDir = path.join(resolveAntigravityBrainDir(), conversationId, '.system_generated');
  return {
    transcriptPath: path.join(sysDir, 'logs', 'transcript.jsonl'),
    tasksDir: path.join(sysDir, 'tasks'),
  };
}

function scanSessionActivitySizesSync(conversationId: string): Map<string, number> {
  const sizes = new Map<string, number>();
  const { transcriptPath, tasksDir } = resolveSessionActivityPaths(conversationId);
  try {
    const st = fs.statSync(transcriptPath);
    if (st.isFile()) sizes.set('transcript', st.size);
  } catch {
    // Missing transcript before first write is expected.
  }
  try {
    const entries = fs.readdirSync(tasksDir);
    let inspected = 0;
    for (const entry of entries) {
      if (!entry.endsWith('.log')) continue;
      if (++inspected > MAX_TASK_LOG_FILES) break;
      try {
        const st = fs.statSync(path.join(tasksDir, entry));
        if (st.isFile()) sizes.set(`task:${entry}`, st.size);
      } catch {
        // Ignore transient or removed task logs.
      }
    }
  } catch {
    // Missing tasks dir when no background task has run is expected.
  }
  return sizes;
}

async function scanSessionActivitySizesAsync(conversationId: string): Promise<Map<string, number>> {
  const sizes = new Map<string, number>();
  const { transcriptPath, tasksDir } = resolveSessionActivityPaths(conversationId);
  try {
    const st = await fs.promises.stat(transcriptPath);
    if (st.isFile()) sizes.set('transcript', st.size);
  } catch {
    // Missing transcript before first write is expected.
  }
  try {
    const entries = await fs.promises.readdir(tasksDir);
    const logNames = entries.filter((entry) => entry.endsWith('.log')).slice(0, MAX_TASK_LOG_FILES);
    const stats = await Promise.all(
      logNames.map(async (entry) => {
        try {
          const st = await fs.promises.stat(path.join(tasksDir, entry));
          return st.isFile() ? ([`task:${entry}`, st.size] as const) : undefined;
        } catch {
          return undefined;
        }
      }),
    );
    for (const item of stats) {
      if (item) sizes.set(item[0], item[1]);
    }
  } catch {
    // Missing tasks dir when no background task has run is expected.
  }
  return sizes;
}

/**
 * Monitors Antigravity's on-disk session logs (`transcript.jsonl` and `tasks/*.log`)
 * to prove real progress while `agy --output-format stream-json` is head-of-line
 * blocked behind a long-running background tool step.
 *
 * Strictly requires byte-size growth beyond the captured baseline for THIS
 * conversation UUID only — static historical files, 0-byte timer logs, and writes
 * to unrelated conversations never trigger activity.
 */
export function createAntigravityActivityMonitor(options: {
  session?: string;
  pollIntervalMs: number;
  onActivity: () => void;
}): CliActivityMonitor {
  const effectivePollMs =
    Number.isFinite(options.pollIntervalMs) && options.pollIntervalMs >= 100
      ? Math.floor(options.pollIntervalMs)
      : 15_000;
  const baselineSyncThrottleMs = Math.min(1_000, effectivePollMs);
  let activeConversationId: string | undefined;
  let knownSizes = new Map<string, number>();
  let lastBaselineSyncAt = 0;
  let stopped = false;
  let pollInFlight = false;

  const setSession = (sessionId: string | undefined) => {
    if (stopped) return;
    const normalized = typeof sessionId === 'string' && CONVERSATION_UUID_RE.test(sessionId.trim())
      ? sessionId.trim()
      : undefined;
    if (!normalized || normalized === activeConversationId) return;
    activeConversationId = normalized;
    knownSizes = scanSessionActivitySizesSync(normalized);
    lastBaselineSyncAt = Date.now();
  };

  const syncBaseline = () => {
    if (stopped || !activeConversationId) return;
    const now = Date.now();
    if (now - lastBaselineSyncAt < baselineSyncThrottleMs) return;
    lastBaselineSyncAt = now;
    knownSizes = scanSessionActivitySizesSync(activeConversationId);
  };

  const pollOnce = async () => {
    if (stopped || pollInFlight || !activeConversationId) return;
    pollInFlight = true;
    try {
      const id = activeConversationId;
      const current = await scanSessionActivitySizesAsync(id);
      if (stopped || id !== activeConversationId) return;
      let grew = false;
      for (const [key, size] of current) {
        const prev = knownSizes.get(key) ?? 0;
        if (size > prev) {
          grew = true;
        }
        knownSizes.set(key, size);
      }
      if (grew) {
        options.onActivity();
      }
    } catch {
      // Best-effort probe; never interrupt turn execution.
    } finally {
      pollInFlight = false;
    }
  };

  setSession(options.session);
  const timer = setInterval(() => {
    void pollOnce();
  }, effectivePollMs);
  timer.unref?.();

  return {
    setSession,
    syncBaseline,
    stop() {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
    },
  };
}

function parseRawToolArgs(raw: unknown): Record<string, unknown> {
  if (!raw) return {};
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Partial or non-JSON arguments are safe to ignore.
    }
  }
  return {};
}

function unwrapArgValue(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw;
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']')) ||
    trimmed === 'true' ||
    trimmed === 'false' ||
    /^-?\d+(?:\.\d+)?$/.test(trimmed)
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      // Fall through to strip outer quotes for truncated JSON string literals.
    }
  }
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function pickStringArg(args: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    if (!(key in args)) continue;
    const unwrapped = unwrapArgValue(args[key]);
    if (typeof unwrapped === 'string' && unwrapped.trim()) {
      return unwrapped.trim();
    }
  }
  return undefined;
}

function pickPositiveIntArg(args: Record<string, unknown>, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    if (!(key in args)) continue;
    const unwrapped = unwrapArgValue(args[key]);
    const n =
      typeof unwrapped === 'number'
        ? unwrapped
        : typeof unwrapped === 'string' && unwrapped.trim()
          ? Number(unwrapped.trim())
          : NaN;
    if (Number.isFinite(n) && n > 0) return Math.floor(n);
  }
  return undefined;
}

function mapTranscriptToolCall(call: RawTranscriptToolCall): EnrichedToolMetadata | undefined {
  const rawName = String(call.name ?? call.function?.name ?? '').trim();
  const name = rawName.replace(/^default_api:/i, '').trim().toLowerCase();
  if (!name || isInternalMetaTool(name)) return undefined;

  const args = parseRawToolArgs(call.args ?? call.arguments ?? call.function?.arguments);
  const toolSummary = pickStringArg(args, ['toolSummary', 'Description', 'description', 'Summary']);
  const filePath = pickStringArg(args, [
    'Path',
    'AbsolutePath',
    'TargetFile',
    'DirectoryPath',
    'SearchPath',
    'SearchDirectory',
    'path',
    'file_path',
  ]);
  const command = pickStringArg(args, ['CommandLine', 'command', 'cmd']);
  const query = pickStringArg(args, ['Query', 'query', 'Pattern', 'pattern']);
  const url = pickStringArg(args, ['Url', 'url', 'URL']);
  const startLine = pickPositiveIntArg(args, ['StartLine', 'startLine', 'start_line']);
  const endLine = pickPositiveIntArg(args, ['EndLine', 'endLine', 'end_line']);

  if (name === 'run_command' || name === 'command_status') {
    const label =
      toolSummary ||
      (command ? summarizeShellCommand(command) || truncateLabel(command, 64) : undefined);
    const detail = command ? truncateLabel(command, 240) : undefined;
    if (!label && !detail) return undefined;
    return { kind: 'shell', ...(label ? { label } : {}), ...(detail ? { detail } : {}) };
  }

  if (
    name === 'read_file' ||
    name === 'view_file' ||
    name === 'view_file_outline' ||
    name === 'view_code_item'
  ) {
    const label = toolSummary || (filePath ? basenameOf(filePath) : undefined);
    const formattedPath = filePath
      ? startLine && endLine
        ? `${filePath}:${startLine}-${endLine}`
        : startLine
          ? `${filePath}:${startLine}`
          : filePath
      : undefined;
    const detail = formattedPath ? truncateLabel(formattedPath, 240) : undefined;
    if (!label && !detail) return undefined;
    return { kind: 'read', ...(label ? { label } : {}), ...(detail ? { detail } : {}) };
  }

  if (
    name === 'edit_file' ||
    name === 'write_file' ||
    name === 'replace_file_content' ||
    name === 'multi_replace_file_content' ||
    name === 'write_to_file'
  ) {
    const label = toolSummary || (filePath ? basenameOf(filePath) : undefined);
    const detail = filePath ? truncateLabel(filePath, 240) : undefined;
    if (!label && !detail) return undefined;
    return { kind: 'edit', ...(label ? { label } : {}), ...(detail ? { detail } : {}) };
  }

  if (name === 'grep_search' || name === 'find_by_name' || name === 'list_dir') {
    const label =
      toolSummary ||
      (query ? truncateLabel(query, 64) : filePath ? basenameOf(filePath) : undefined);
    const detailRaw = query && filePath ? `${query} (${filePath})` : (query || filePath);
    const detail = detailRaw ? truncateLabel(detailRaw, 240) : undefined;
    if (!label && !detail) return undefined;
    return {
      kind: name === 'list_dir' ? 'read' : 'search',
      ...(label ? { label } : {}),
      ...(detail ? { detail } : {}),
    };
  }

  if (name === 'search_web' || name === 'read_url_content') {
    const target = query || url;
    const label = toolSummary || (target ? truncateLabel(target, 64) : undefined);
    const detail = target ? truncateLabel(target, 240) : undefined;
    if (!label && !detail) return undefined;
    return { kind: 'web', ...(label ? { label } : {}), ...(detail ? { detail } : {}) };
  }

  const role = pickStringArg(args, ['Role', 'role']);
  const fallbackLabel = toolSummary || role || (filePath ? basenameOf(filePath) : undefined);
  const fallbackDetail = command || filePath || url || query;
  if (!fallbackLabel && !fallbackDetail) return undefined;
  return {
    kind: stepKindFor('', name),
    ...(fallbackLabel ? { label: truncateLabel(fallbackLabel, 64) } : {}),
    ...(fallbackDetail ? { detail: truncateLabel(fallbackDetail, 240) } : {}),
  };
}

function createTranscriptToolEnricher() {
  let activeConversationId: string | undefined;
  let byteOffset = 0;
  const byStepIndex = new Map<string, EnrichedToolMetadata>();

  const ingestEntry = (raw: unknown): void => {
    if (!raw || typeof raw !== 'object') return;
    const entry = raw as {
      type?: unknown;
      step_index?: unknown;
      tool_calls?: unknown;
    };
    if (entry.type !== 'PLANNER_RESPONSE' || !Array.isArray(entry.tool_calls)) return;
    const plannerStepIndex = Number(entry.step_index);
    if (!Number.isFinite(plannerStepIndex)) return;
    const baseIndex = Math.floor(plannerStepIndex);
    for (let i = 0; i < entry.tool_calls.length; i += 1) {
      const call = entry.tool_calls[i];
      if (!call || typeof call !== 'object') continue;
      const mapped = mapTranscriptToolCall(call as RawTranscriptToolCall);
      if (mapped) {
        byStepIndex.set(String(baseIndex + 1 + i), mapped);
      }
    }
  };

  const syncFromDisk = (conversationId: string): void => {
    try {
      const transcriptPath = path.join(
        resolveAntigravityBrainDir(),
        conversationId,
        '.system_generated',
        'logs',
        'transcript.jsonl',
      );
      const st = fs.statSync(transcriptPath);
      if (!st.isFile() || st.size > MAX_TRANSCRIPT_FILE_BYTES) return;
      if (st.size < byteOffset) {
        byteOffset = 0;
        byStepIndex.clear();
      }
      if (st.size === byteOffset) return;

      const fd = fs.openSync(transcriptPath, 'r');
      try {
        while (byteOffset < st.size) {
          const toRead = Math.min(st.size - byteOffset, MAX_TRANSCRIPT_CHUNK_BYTES);
          if (toRead <= 0) break;
          const buf = Buffer.allocUnsafe(toRead);
          const bytesRead = fs.readSync(fd, buf, 0, toRead, byteOffset);
          if (bytesRead <= 0) break;

          const slice = buf.subarray(0, bytesRead);
          let start = 0;
          let consumed = 0;

          while (start < bytesRead) {
            const nl = slice.indexOf(0x0a, start);
            if (nl < 0) break;
            const line = slice.subarray(start, nl).toString('utf8').trim();
            if (line) {
              try {
                ingestEntry(JSON.parse(line));
              } catch {
                // Ignore malformed JSONL lines cleanly.
              }
            }
            consumed = nl + 1;
            start = nl + 1;
          }

          if (start < bytesRead) {
            const trailing = slice.subarray(start, bytesRead).toString('utf8').trim();
            if (!trailing) {
              consumed = bytesRead;
            } else {
              try {
                ingestEntry(JSON.parse(trailing));
                consumed = bytesRead;
              } catch {
                // Trailing line is still being flushed; retry on next step_update.
              }
            }
          }

          if (consumed <= 0) break;
          byteOffset += consumed;
        }
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      // Missing transcript or transient I/O errors must never throw or disrupt parsing.
    }
  };

  return {
    lookup(conversationId: string | undefined, stepIndex: string | undefined): EnrichedToolMetadata | undefined {
      if (!conversationId || !stepIndex || !CONVERSATION_UUID_RE.test(conversationId)) {
        return undefined;
      }
      if (conversationId !== activeConversationId) {
        activeConversationId = conversationId;
        byteOffset = 0;
        byStepIndex.clear();
      }
      const existing = byStepIndex.get(stepIndex);
      if (existing) return existing;
      syncFromDisk(conversationId);
      return byStepIndex.get(stepIndex);
    },
  };
}

function stepKindFor(stepType: string, toolName?: string): AgentProgressStepKind {
  const key = (toolName || stepType).toLowerCase();
  if (/read|view|list_dir|list_resources/.test(key)) return 'read';
  if (/grep|find|search/.test(key)) return 'search';
  if (/command|shell|terminal|bash/.test(key)) return 'shell';
  if (/write|edit|replace|notebook_edit/.test(key)) return 'edit';
  if (/web|url|browser/.test(key)) return 'web';
  return 'tool';
}

const args: CliAdapter['args'] = (permission, session, prompt = '', runtime) => {
  const perms =
    permission === 'read-only'
      ? ['--mode', 'plan', '--sandbox']
      : permission === 'workspace-write'
        ? ['--mode', 'accept-edits', '--sandbox']
        : ['--dangerously-skip-permissions'];
  return [
    '--output-format', 'stream-json',
    ...perms,
    ...(runtime?.model ? ['--model', runtime.model] : []),
    ...(runtime?.reasoningEffort ? ['--effort', runtime.reasoningEffort] : []),
    ...(session ? ['--resume', session] : []),
    `-p=${prompt}`,
  ];
};

function extractSession(record: Record<string, any>): string | undefined {
  return (
    record.conversation_id ||
    record.result?.conversation_id ||
    record.step_update?.conversation_id
  );
}

function buildToolStep(
  update: Record<string, any>,
  stepType: string,
  enriched?: EnrichedToolMetadata,
): Partial<AgentProgressStep> {
  const state = String(update.state || '').toUpperCase();
  const status =
    state === 'ERROR' || state === 'FAILED'
      ? 'failed'
      : state === 'DONE' || state === 'COMPLETED'
        ? 'done'
        : 'running';
  const explicitLabel =
    (typeof update.title === 'string' && update.title.trim()) ||
    (typeof update.summary === 'string' && update.summary.trim()) ||
    (typeof update.description === 'string' && update.description.trim()) ||
    undefined;
  const toolName =
    typeof update.tool_name === 'string' && update.tool_name.trim()
      ? update.tool_name.trim()
      : undefined;
  const label = explicitLabel || enriched?.label || toolName || stepType;
  const detail = enriched?.detail || (toolName && toolName !== label ? toolName : undefined);
  return {
    id: String(update.step_index ?? label),
    kind: enriched?.kind ?? stepKindFor(stepType, update.tool_name),
    label,
    ...(detail ? { detail } : {}),
    status,
  };
}

function parsePlannerResponse(update: Record<string, any>, session?: string): StreamEvent {
  const narrative: Partial<AgentProgressNarrativeItem>[] = [];
  const stepId = String(update.step_index ?? 'planner');
  const state = String(update.state || '').toUpperCase();
  const status =
    state === 'ERROR' || state === 'FAILED'
      ? 'failed'
      : state === 'DONE' || state === 'COMPLETED'
        ? 'done'
        : 'running';

  const rawThinking = typeof update.thinking === 'string' ? update.thinking : '';
  const thoughtHeadline = extractThoughtHeadline(rawThinking);
  if (thoughtHeadline) {
    const fullText = extractThoughtFullText(rawThinking, thoughtHeadline);
    narrative.push({
      id: `thought:${stepId}`,
      kind: 'thought',
      text: thoughtHeadline,
      ...(fullText ? { fullText } : {}),
      status,
    });
  }

  const rawText = [update.modified_response, update.response, update.text, update.content].find(
    (v): v is string => typeof v === 'string' && v.trim().length > 0,
  );
  const hasToolCalls =
    (Array.isArray(update.tool_calls) && update.tool_calls.length > 0) ||
    update.has_tool_calls === true;

  if (rawText) {
    if (hasToolCalls) {
      const commentaryHeadline = extractThoughtHeadline(rawText);
      if (commentaryHeadline) {
        const fullText = extractThoughtFullText(rawText, commentaryHeadline);
        narrative.push({
          id: `commentary:${stepId}`,
          kind: 'thought',
          text: commentaryHeadline,
          ...(fullText ? { fullText } : {}),
          status: 'done',
        });
      }
      return {
        session,
        commentary: rawText,
        ...(narrative.length > 0 ? { narrative } : {}),
      };
    }
    return {
      session,
      segmentResult: rawText,
      ...(narrative.length > 0 ? { narrative } : {}),
    };
  }

  return narrative.length > 0 ? { session, narrative } : { session };
}

interface AgentResponseSegment {
  stepIndex: string;
  text: string;
  epoch: number;
  narrativeEmitted: boolean;
}

function appendSegmentText(segment: AgentResponseSegment, update: Record<string, any>): void {
  if (typeof update.text_delta === 'string') {
    segment.text += update.text_delta;
    return;
  }
  const fallback =
    typeof update.text === 'string'
      ? update.text
      : typeof update.response === 'string'
        ? update.response
        : typeof update.content === 'string'
          ? update.content
          : undefined;
  if (!fallback) return;
  if (!segment.text || fallback.startsWith(segment.text)) {
    segment.text = fallback;
  } else {
    segment.text += fallback;
  }
}

function joinSegments(segments: readonly AgentResponseSegment[]): string {
  let out = '';
  for (const segment of segments) {
    if (!segment.text.trim()) continue;
    if (out && !out.endsWith('\n') && !segment.text.startsWith('\n')) {
      out += '\n';
    }
    out += segment.text;
  }
  return out.trim();
}

export function createAntigravityAdapter(): CliAdapter {
  const segments: AgentResponseSegment[] = [];
  const segmentsByKey = new Map<string, AgentResponseSegment>();
  const transcriptEnricher = createTranscriptToolEnricher();
  let boundaryEpoch = 0;
  let syntheticSeq = 0;
  let openSyntheticKey: string | undefined;

  const flushPendingCommentary = (): Partial<AgentProgressNarrativeItem>[] => {
    const narrative: Partial<AgentProgressNarrativeItem>[] = [];
    for (const segment of segments) {
      if (segment.narrativeEmitted) continue;
      if (!segment.text.trim()) continue;
      segment.narrativeEmitted = true;
      const headline = extractThoughtHeadline(segment.text);
      if (headline) {
        const fullText = extractThoughtFullText(segment.text, headline);
        narrative.push({
          id: `commentary:${segment.stepIndex}`,
          kind: 'thought',
          text: headline,
          ...(fullText ? { fullText } : {}),
          status: 'done',
        });
      }
    }
    return narrative;
  };

  return {
    promptMode: 'arg',
    args,
    createActivityMonitor: createAntigravityActivityMonitor,
    parse(record): StreamEvent {
      const session = extractSession(record);

      if (record.event === 'init') {
        return { session };
      }

      if (record.event === 'result' && record.result) {
        const res = record.result;
        const status = String(res.status || '').toUpperCase();
        if (status === 'ERROR' || status === 'FAILED' || res.error) {
          return { session, error: res.error || res.response || 'Antigravity turn failed' };
        }
        const trailingSegments = segments.filter(
          (segment) => segment.epoch === boundaryEpoch && segment.text.trim().length > 0,
        );
        if (trailingSegments.length > 0) {
          return { session, result: joinSegments(trailingSegments) };
        }
        for (let i = segments.length - 1; i >= 0; i -= 1) {
          const segment = segments[i]!;
          if (segment.text.trim().length > 0) {
            return { session, result: segment.text.trim() };
          }
        }
        return { session, result: typeof res.response === 'string' ? res.response : '' };
      }

      if (record.event === 'step_update' && record.step_update) {
        const update = record.step_update;
        const stepType = String(update.step_type || '');
        const normalizedStepType = stepType.toLowerCase();

        if (!normalizedStepType) {
          return { session };
        }

        if (normalizedStepType === 'agent_response') {
          const rawStepIndex = update.step_index;
          const hasExplicitStepIndex =
            rawStepIndex !== undefined && rawStepIndex !== null && String(rawStepIndex).trim() !== '';
          let key: string;
          let stepIndex: string;

          if (hasExplicitStepIndex) {
            openSyntheticKey = undefined;
            stepIndex = String(rawStepIndex).trim();
            key = `explicit:${stepIndex}`;
            const numericIndex = Number(stepIndex);
            if (Number.isFinite(numericIndex) && numericIndex >= 0) {
              syntheticSeq = Math.max(syntheticSeq, Math.floor(numericIndex));
            }
          } else if (openSyntheticKey) {
            key = openSyntheticKey;
            stepIndex = segmentsByKey.get(key)!.stepIndex;
          } else {
            syntheticSeq += 1;
            stepIndex = String(syntheticSeq);
            key = `auto:${stepIndex}`;
            openSyntheticKey = key;
          }

          let segment = segmentsByKey.get(key);
          if (!segment) {
            segment = {
              stepIndex,
              text: '',
              epoch: boundaryEpoch,
              narrativeEmitted: false,
            };
            segmentsByKey.set(key, segment);
            segments.push(segment);
          }

          appendSegmentText(segment, update);

          const state = String(update.state || '').toUpperCase();
          if (!hasExplicitStepIndex && (state === 'DONE' || state === 'COMPLETED')) {
            openSyntheticKey = undefined;
          }

          return { session };
        }

        if (normalizedStepType === 'planner_response') {
          return parsePlannerResponse(update, session);
        }

        if (
          normalizedStepType === 'user_input' ||
          normalizedStepType === 'error_message'
        ) {
          return { session };
        }

        openSyntheticKey = undefined;
        const narrative = flushPendingCommentary();
        boundaryEpoch += 1;

        const toolIdentifier =
          typeof update.tool_name === 'string' && update.tool_name.trim()
            ? update.tool_name.trim()
            : stepType;

        if (normalizedStepType === 'system_message' || isInternalMetaTool(toolIdentifier)) {
          return {
            session,
            ...(narrative.length > 0 ? { narrative } : {}),
          };
        }

        const stepIndexStr =
          update.step_index !== undefined && update.step_index !== null
            ? String(update.step_index).trim()
            : undefined;
        const enriched = transcriptEnricher.lookup(session, stepIndexStr);

        return {
          session,
          ...(narrative.length > 0 ? { narrative } : {}),
          steps: [buildToolStep(update, stepType, enriched)],
        };
      }

      return session ? { session } : {};
    },
  };
}

export const antigravity: CliAdapter = {
  promptMode: 'arg',
  args,
  createActivityMonitor: createAntigravityActivityMonitor,
  parse(record): StreamEvent {
    const session = extractSession(record);

    if (record.event === 'init') {
      return { session };
    }

    if (record.event === 'result' && record.result) {
      const res = record.result;
      const status = String(res.status || '').toUpperCase();
      if (status === 'ERROR' || status === 'FAILED' || res.error) {
        return { session, error: res.error || res.response || 'Antigravity turn failed' };
      }
      return { session, result: typeof res.response === 'string' ? res.response : '' };
    }

    if (record.event === 'step_update' && record.step_update) {
      const update = record.step_update;
      const stepType = String(update.step_type || '');
      const normalizedStepType = stepType.toLowerCase();
      if (normalizedStepType === 'planner_response') {
        return parsePlannerResponse(update, session);
      }
      if (
        !normalizedStepType ||
        normalizedStepType === 'user_input' ||
        normalizedStepType === 'error_message' ||
        normalizedStepType === 'system_message' ||
        normalizedStepType === 'agent_response'
      ) {
        return { session };
      }
      const toolIdentifier =
        typeof update.tool_name === 'string' && update.tool_name.trim()
          ? update.tool_name.trim()
          : stepType;
      if (isInternalMetaTool(toolIdentifier)) {
        return { session };
      }
      return {
        session,
        steps: [buildToolStep(update, stepType)],
      };
    }

    return session ? { session } : {};
  },
};
