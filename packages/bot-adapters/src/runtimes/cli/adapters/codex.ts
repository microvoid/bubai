import {
  extractThoughtHeadline,
  summarizeShellCommand,
  truncateLabel,
} from '../../../core/progress/index.js';
import { physicalPath } from '../../../core/process/index.js';
import path from 'node:path';
import type { CliAdapter } from '../types.js';

export function codexSpawnOptions(workingDir: string, env: NodeJS.ProcessEnv) {
  const cwd = physicalPath(workingDir);
  const childEnv = { ...env };
  // Codex's workspace-write policy also grants the inherited temporary directory.
  for (const key of ['TMPDIR', 'TMP', 'TEMP']) {
    const value = env[key];
    if (value) childEnv[key] = physicalPath(path.isAbsolute(value) ? value : cwd + path.sep + value);
  }
  return { cwd, env: childEnv };
}

export const codex: CliAdapter = {
  args(permission, session, _prompt, runtime) {
    const perms =
      permission === 'full-access'
        ? ['--dangerously-bypass-approvals-and-sandbox']
        : ['--sandbox', permission];
    return [
      'exec',
      '--json',
      '--skip-git-repo-check',
      ...perms,
      ...(session ? ['resume'] : []),
      ...(runtime?.model ? ['--model', runtime.model] : []),
      ...(runtime?.reasoningEffort ? ['-c', `model_reasoning_effort=${JSON.stringify(runtime.reasoningEffort)}`] : []),
      ...(runtime?.serviceTier ? ['-c', `service_tier=${JSON.stringify(runtime.serviceTier)}`] : []),
      ...(session ? [session] : []),
      '-',
    ];
  },
  parse(record, runtime) {
    if (record.type === 'thread.started') return { session: record.thread_id };
    if (record.type === 'turn.failed') return { error: record.error?.message || 'Codex turn failed' };
    if (record.type === 'turn.completed' && record.usage && typeof record.usage === 'object') {
      const u = record.usage as Record<string, unknown>;
      const rawInput = typeof u.input_tokens === 'number' ? u.input_tokens : 0;
      const cacheRead = typeof u.cached_input_tokens === 'number' ? u.cached_input_tokens : undefined;
      const output = typeof u.output_tokens === 'number' ? u.output_tokens : 0;
      const uncachedInput = cacheRead !== undefined ? Math.max(0, rawInput - cacheRead) : rawInput;
      const total = uncachedInput + (cacheRead ?? 0) + output;
      if (total > 0) {
        return {
          usageMode: 'cumulative',
          usage: {
            v: 1,
            provider: 'openai',
            ...(runtime?.model ? { model: runtime.model } : {}),
            totalTokens: total,
            uncachedInputTokens: uncachedInput,
            ...(cacheRead !== undefined ? { cacheReadTokens: cacheRead } : {}),
            outputTokens: output,
            source: 'cli_stream',
          },
        };
      }
      return {};
    }
    const item = record.item;
    if (!item || !['item.started', 'item.updated', 'item.completed'].includes(record.type)) return {};
    if (item.type === 'agent_message') {
      const text = typeof item.text === 'string' ? item.text : '';
      if (item.phase && item.phase !== 'final_answer') {
        const headline = extractThoughtHeadline(text);
        return {
          commentary: text,
          ...(headline
            ? {
                narrative: [
                  {
                    id: `commentary:${item.id || 'msg'}`,
                    kind: 'thought',
                    text: headline,
                    status: record.type === 'item.completed' ? 'done' : 'running',
                  },
                ],
              }
            : {}),
        };
      }
      return { segmentResult: text };
    }
    // Codex reports an unsupported service tier as a successful turn with a
    // recoverable error item. Surface the native diagnostic to the caller.
    if (runtime?.serviceTier && item.type === 'error' && /^Configured service tier .*will be omitted from requests/i.test(item.message))
      return { error: item.message };
    if (item.type === 'reasoning') {
      const rawText = Array.isArray(item.summary)
        ? item.summary.filter((s: unknown): s is string => typeof s === 'string').join('\n')
        : typeof item.text === 'string'
          ? item.text
          : typeof item.summary === 'string'
            ? item.summary
            : '';
      const headline = extractThoughtHeadline(rawText);
      if (!headline) return {};
      return {
        narrative: [
          {
            id: `thought:${item.id || 'reasoning'}`,
            kind: 'thought',
            text: headline,
            status: record.type === 'item.completed' ? 'done' : 'running',
          },
        ],
      };
    }
    const kind = item.type === 'command_execution' ? 'shell' : item.type === 'file_change' ? 'edit' : 'tool';
    const rawCmd = typeof item.command === 'string' ? item.command : '';
    const label =
      item.type === 'command_execution' && rawCmd
        ? summarizeShellCommand(rawCmd) || truncateLabel(rawCmd, 64)
        : item.command || item.tool || item.type;
    const detail = item.type === 'command_execution' && rawCmd.trim() ? rawCmd : undefined;
    return {
      steps: [
        {
          id: item.id,
          kind,
          label,
          ...(detail ? { detail } : {}),
          status:
            item.status === 'failed' || (typeof item.exit_code === 'number' && item.exit_code !== 0)
              ? 'failed'
              : record.type === 'item.completed'
                ? 'done'
                : 'running',
        },
      ],
    };
  },
};
