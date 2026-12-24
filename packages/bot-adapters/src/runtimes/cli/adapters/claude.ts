import {
  basenameOf,
  extractThoughtHeadline,
  summarizeShellCommand,
  truncateLabel,
  type AgentProgressNarrativeItem,
  type AgentProgressStep,
  type AgentProgressStepKind,
} from '../../../core/progress/index.js';
import type { CliAdapter } from '../types.js';
const toolKinds: Record<string, AgentProgressStepKind> = {
  Read: 'read',
  Bash: 'shell',
  Write: 'edit',
  Edit: 'edit',
  Grep: 'search',
  Glob: 'search',
};

export const claude: CliAdapter = {
  args(permission, session, _prompt, runtime) {
    const perms =
      permission === 'read-only'
        ? ['--permission-mode', 'plan', '--tools', 'Read,Glob,Grep', '--strict-mcp-config']
        : permission === 'workspace-write'
          ? ['--permission-mode', 'acceptEdits']
          : ['--dangerously-skip-permissions'];
    return [
      '-p',
      '--output-format',
      'stream-json',
      '--verbose',
      ...perms,
      ...(runtime?.model ? ['--model', runtime.model] : []),
      ...(runtime?.reasoningEffort ? ['--effort', runtime.reasoningEffort] : []),
      ...(session ? ['--resume', session] : []),
    ];
  },
  parse: (record) => parseMessageStream(record, 'Claude'),
};

function extractClaudeResultUsage(record: Record<string, any>) {
  const usage = record.usage && typeof record.usage === 'object' ? record.usage : null;
  if (!usage) return undefined;
  const uncachedInputTokens = typeof usage.input_tokens === 'number' ? usage.input_tokens : undefined;
  const cacheReadTokens =
    typeof usage.cache_read_input_tokens === 'number' ? usage.cache_read_input_tokens : undefined;
  const cacheWriteTokens =
    typeof usage.cache_creation_input_tokens === 'number'
      ? usage.cache_creation_input_tokens
      : undefined;
  const outputTokens = typeof usage.output_tokens === 'number' ? usage.output_tokens : undefined;
  const totalTokens =
    (uncachedInputTokens ?? 0) +
    (cacheReadTokens ?? 0) +
    (cacheWriteTokens ?? 0) +
    (outputTokens ?? 0);
  if (totalTokens <= 0) return undefined;

  let model: string | undefined;
  let contextWindowTokens: number | undefined;
  if (record.modelUsage && typeof record.modelUsage === 'object') {
    const entries = Object.entries(record.modelUsage as Record<string, any>);
    if (entries.length > 0) {
      // Pick the model entry with highest token volume
      entries.sort((a, b) => {
        const aTok = (Number(a[1]?.inputTokens) || 0) + (Number(a[1]?.outputTokens) || 0);
        const bTok = (Number(b[1]?.inputTokens) || 0) + (Number(b[1]?.outputTokens) || 0);
        return bTok - aTok;
      });
      model = entries[0]![0];
      const cw = Number(entries[0]![1]?.contextWindow);
      if (Number.isFinite(cw) && cw > 0) contextWindowTokens = Math.floor(cw);
    }
  }

  return {
    v: 1 as const,
    provider: 'anthropic',
    ...(model ? { model } : {}),
    totalTokens,
    ...(uncachedInputTokens !== undefined ? { uncachedInputTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(typeof record.total_cost_usd === 'number' && record.total_cost_usd > 0
      ? { costUsd: record.total_cost_usd }
      : {}),
    ...(typeof record.duration_ms === 'number' && record.duration_ms > 0
      ? { durationMs: record.duration_ms }
      : {}),
    ...(typeof record.num_turns === 'number' && record.num_turns > 0
      ? { llmCalls: record.num_turns }
      : {}),
    ...(contextWindowTokens ? { contextWindowTokens } : {}),
    source: 'cli_stream' as const,
  };
}

export function parseMessageStream(record: Record<string, any>, cli: string): ReturnType<CliAdapter['parse']> {
  if (record.type === 'result') {
    if (record.is_error || record.subtype !== 'success')
      return { error: record.result || record.errors?.join('\n') || `${cli} turn failed` };
    const usage = extractClaudeResultUsage(record);
    return {
      result: record.result,
      session: record.session_id,
      ...(usage ? { usage, usageMode: 'cumulative' as const } : {}),
    };
  }
  const blocks = record.message?.content;
  if (!Array.isArray(blocks)) return { session: record.session_id };
  const hasToolUse = blocks.some((b) => b && typeof b === 'object' && b.type === 'tool_use');
  const msgKey = String(record.message?.id || record.uuid || 'msg');
  const steps: Partial<AgentProgressStep>[] = [];
  const narrative: Partial<AgentProgressNarrativeItem>[] = [];
  const commentaryTexts: string[] = [];
  const proseTexts: string[] = [];

  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i];
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'thinking') {
      const rawThinking =
        typeof block.thinking === 'string'
          ? block.thinking
          : typeof block.text === 'string'
            ? block.text
            : '';
      const headline = extractThoughtHeadline(rawThinking);
      if (headline) {
        narrative.push({
          id: `thinking:${msgKey}:${i}`,
          kind: 'thought',
          text: headline,
          status: 'done',
        });
      }
      continue;
    }
    if (block.type === 'text') {
      const rawText = typeof block.text === 'string' ? block.text : '';
      if (hasToolUse) {
        if (rawText.trim()) commentaryTexts.push(rawText.trim());
        const headline = extractThoughtHeadline(rawText);
        if (headline) {
          narrative.push({
            id: `commentary:${msgKey}:${i}`,
            kind: 'thought',
            text: headline,
            status: 'done',
          });
        }
      } else if (record.type === 'assistant' && rawText.trim()) {
        proseTexts.push(rawText.trim());
      }
      continue;
    }
    if (block.type === 'tool_result') {
      steps.push({ id: block.tool_use_id, status: block.is_error ? 'failed' : 'done' });
      continue;
    }
    if (block.type === 'tool_use') {
      const input = block.input && typeof block.input === 'object' ? (block.input as Record<string, unknown>) : {};
      const description =
        typeof input.description === 'string' && input.description.trim()
          ? truncateLabel(input.description, 64)
          : undefined;
      const filePath =
        typeof input.file_path === 'string' && input.file_path.trim()
          ? input.file_path.trim()
          : typeof input.path === 'string' && input.path.trim()
            ? input.path.trim()
            : undefined;
      const pattern =
        typeof input.pattern === 'string' && input.pattern.trim()
          ? input.pattern.trim()
          : undefined;
      const command =
        typeof input.command === 'string' && input.command.trim()
          ? input.command.trim()
          : undefined;
      const label =
        description ||
        (filePath ? basenameOf(filePath) : undefined) ||
        (pattern ? truncateLabel(pattern, 64) : undefined) ||
        (command ? summarizeShellCommand(command) || truncateLabel(command, 64) : undefined) ||
        block.name;
      const detail = command || filePath || pattern;
      steps.push({
        id: block.id,
        label,
        kind: toolKinds[block.name] || 'tool',
        status: 'running',
        ...(detail ? { detail } : {}),
      });
    }
  }

  return {
    session: record.session_id,
    ...(steps.length > 0 ? { steps } : {}),
    ...(narrative.length > 0 ? { narrative } : {}),
    ...(commentaryTexts.length > 0 ? { commentary: commentaryTexts.join('\n\n') } : {}),
    ...(proseTexts.length > 0 ? { segmentResult: proseTexts.join('\n\n') } : {}),
  };
}
