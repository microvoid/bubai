import { readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  basenameOf,
  normalizeProgressSnapshot,
  truncateLabel,
  type AgentProgressSnapshot,
  type AgentProgressStep,
  type AgentProgressStepKind,
} from '../../../core/progress/index.js';
import type { TurnProgressAdapter, TurnProgressQuery } from './types.js';

const CLOCK_SKEW_MS = 2_000;
const MAX_RECENT_FILES = 20;
const MAX_FILE_BYTES = 24 * 1024 * 1024;
const MAX_STAT_CACHE_ENTRIES = 64;
const MAX_TRIGGERS_PER_FILE = 16;

interface ClaudeLogFileMeta {
  path: string;
  mtimeMs: number;
  size: number;
}

interface CachedClaudeLogEntry {
  mtimeMs: number;
  size: number;
  byTrigger: Map<string, AgentProgressSnapshot | null>;
}

const claudeLogStatCache = new Map<string, CachedClaudeLogEntry>();

function getCachedClaudeProgress(
  file: ClaudeLogFileMeta,
  triggerId: string,
): { hit: true; snapshot: AgentProgressSnapshot | null } | { hit: false } {
  const entry = claudeLogStatCache.get(file.path);
  if (!entry || entry.mtimeMs !== file.mtimeMs || entry.size !== file.size) {
    return { hit: false };
  }
  // Touch LRU position
  claudeLogStatCache.delete(file.path);
  claudeLogStatCache.set(file.path, entry);
  if (!entry.byTrigger.has(triggerId)) {
    return { hit: false };
  }
  return { hit: true, snapshot: entry.byTrigger.get(triggerId) ?? null };
}

function setCachedClaudeProgress(
  file: ClaudeLogFileMeta,
  triggerId: string,
  snapshot: AgentProgressSnapshot | undefined,
): void {
  let entry = claudeLogStatCache.get(file.path);
  if (!entry || entry.mtimeMs !== file.mtimeMs || entry.size !== file.size) {
    entry = { mtimeMs: file.mtimeMs, size: file.size, byTrigger: new Map() };
  } else {
    claudeLogStatCache.delete(file.path);
  }
  if (entry.byTrigger.size >= MAX_TRIGGERS_PER_FILE && !entry.byTrigger.has(triggerId)) {
    const oldestTrigger = entry.byTrigger.keys().next().value;
    if (oldestTrigger !== undefined) entry.byTrigger.delete(oldestTrigger);
  }
  entry.byTrigger.set(triggerId, snapshot ?? null);
  claudeLogStatCache.set(file.path, entry);
  while (claudeLogStatCache.size > MAX_STAT_CACHE_ENTRIES) {
    const oldestPath = claudeLogStatCache.keys().next().value;
    if (oldestPath === undefined) break;
    claudeLogStatCache.delete(oldestPath);
  }
}

function mapClaudeTool(name: string, input: Record<string, unknown>): { kind: AgentProgressStepKind; label: string } {
  const desc = typeof input.description === 'string' && input.description.trim() ? input.description.trim() : undefined;
  const filePath =
    typeof input.file_path === 'string'
      ? input.file_path
      : typeof input.path === 'string'
        ? input.path
        : undefined;

  if (name === 'Read') {
    return { kind: 'read', label: desc || (filePath ? `读取 ${basenameOf(filePath)}` : '读取文件') };
  }
  if (name === 'Bash') {
    const cmd = typeof input.command === 'string' ? input.command : undefined;
    return { kind: 'shell', label: desc || (cmd ? truncateLabel(cmd, 64) : '执行终端命令') };
  }
  if (name === 'Edit' || name === 'Write' || name === 'MultiEdit' || name === 'NotebookEdit') {
    const verb = name === 'Write' ? '写入' : '编辑';
    return { kind: 'edit', label: desc || (filePath ? `${verb} ${basenameOf(filePath)}` : `${verb}文件`) };
  }
  if (name === 'Grep' || name === 'Glob') {
    const pat = typeof input.pattern === 'string' ? input.pattern : undefined;
    return { kind: 'search', label: desc || (pat ? `搜索 ${truncateLabel(pat, 48)}` : '搜索代码') };
  }
  if (name === 'WebSearch' || name === 'WebFetch') {
    const q = typeof input.query === 'string' ? input.query : undefined;
    return { kind: 'web', label: desc || (q ? `网页搜索 ${truncateLabel(q, 48)}` : '访问网页') };
  }
  if (name === 'Agent' || name === 'Task' || name === 'TodoWrite' || name === 'TaskCreate') {
    const subject = typeof input.subject === 'string' ? input.subject : undefined;
    return { kind: 'task', label: desc || subject || 'Async tasks running' };
  }
  return { kind: 'tool', label: desc || (name ? `调用 ${name}` : '执行工具') };
}

export function parseClaudeProgress(
  log: string,
  query: TurnProgressQuery,
): AgentProgressSnapshot | undefined {
  let matched = false;
  let totalTools = 0;
  const steps: AgentProgressStep[] = [];
  const stepById = new Map<string, AgentProgressStep>();

  for (const line of log.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }

    const msg = (entry.message && typeof entry.message === 'object'
      ? entry.message
      : entry) as Record<string, unknown>;
    const role = typeof msg.role === 'string' ? msg.role : typeof entry.type === 'string' ? entry.type : '';
    const content = msg.content;

    if (role === 'user') {
      if (Array.isArray(content)) {
        let sawToolResult = false;
        for (const block of content) {
          if (!block || typeof block !== 'object') continue;
          const b = block as Record<string, unknown>;
          if (b.type === 'tool_result' && typeof b.tool_use_id === 'string') {
            sawToolResult = true;
            const target = stepById.get(b.tool_use_id);
            if (target) target.status = b.is_error ? 'failed' : 'done';
          }
        }
        if (sawToolResult) continue;
      }

      const rawText = typeof content === 'string' ? content : JSON.stringify(content ?? '');
      if (rawText.includes(query.triggerId)) {
        matched = true;
        totalTools = 0;
        steps.length = 0;
        stepById.clear();
      } else if (matched) {
        break;
      }
      continue;
    }

    if (!matched) continue;

    if (role === 'assistant' && Array.isArray(content)) {
      for (const block of content) {
        if (!block || typeof block !== 'object') continue;
        const b = block as Record<string, unknown>;
        if (b.type !== 'tool_use') continue;
        const name = typeof b.name === 'string' ? b.name : 'tool';
        const id = typeof b.id === 'string' ? b.id : `claude-${totalTools + 1}`;
        const input = (b.input && typeof b.input === 'object' && !Array.isArray(b.input)
          ? b.input
          : {}) as Record<string, unknown>;
        totalTools += 1;
        const mapped = mapClaudeTool(name, input);
        const step: AgentProgressStep = {
          id,
          kind: mapped.kind,
          label: mapped.label,
          status: 'running',
        };
        steps.push(step);
        stepById.set(id, step);
      }
    }
  }

  if (!matched || steps.length === 0) return undefined;

  const runningStep = [...steps].reverse().find((s) => s.status === 'running');
  return normalizeProgressSnapshot({
    activeLabel: runningStep?.label || steps[steps.length - 1]!.label,
    toolCount: totalTools,
    steps,
    updatedAt: Date.now(),
  });
}

async function collectRecentClaudeLogs(dir: string, earliest: number, depth = 0): Promise<ClaudeLogFileMeta[]> {
  if (depth > 3) return [];
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const results: ClaudeLogFileMeta[] = [];

  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...(await collectRecentClaudeLogs(full, earliest, depth + 1)));
    } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      const info = await stat(full).catch(() => null);
      if (info && info.mtimeMs >= earliest && info.size <= MAX_FILE_BYTES) {
        results.push({ path: full, mtimeMs: info.mtimeMs, size: info.size });
      }
    }
  }
  return results;
}

export const claudeProgressAdapter: TurnProgressAdapter = {
  id: 'claude',
  supports(cliId?: string) {
    return cliId === 'claude' || cliId === 'claude-code';
  },
  async readProgress(query: TurnProgressQuery) {
    const root = query.roots?.claude ?? join(homedir(), '.claude', 'projects');
    const earliest = query.createdAt.getTime() - CLOCK_SKEW_MS;
    if (!Number.isFinite(earliest)) return undefined;

    const files = (await collectRecentClaudeLogs(root, earliest))
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, MAX_RECENT_FILES);

    for (const file of files) {
      const cached = getCachedClaudeProgress(file, query.triggerId);
      if (cached.hit) {
        if (cached.snapshot) return cached.snapshot;
        continue;
      }
      try {
        const content = await readFile(file.path, 'utf8');
        if (!content.includes(query.triggerId)) {
          setCachedClaudeProgress(file, query.triggerId, undefined);
          continue;
        }
        const progress = parseClaudeProgress(content, query);
        setCachedClaudeProgress(file, query.triggerId, progress);
        if (progress) return progress;
      } catch {
        // Ignore transient read errors while CLI is appending.
      }
    }
    return undefined;
  },
};
