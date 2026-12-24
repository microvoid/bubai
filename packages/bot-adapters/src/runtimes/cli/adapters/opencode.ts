import type { AgentProgressStepKind } from '../../../core/progress/index.js';
import type { CliAdapter } from '../types.js';

function toolKindFor(tool: string): AgentProgressStepKind {
  const key = tool.toLowerCase();
  if (/read|list|view/.test(key)) return 'read';
  if (/grep|glob|find|search/.test(key)) return 'search';
  if (/bash|shell|exec|cmd/.test(key)) return 'shell';
  if (/write|edit|patch/.test(key)) return 'edit';
  if (/web|fetch/.test(key)) return 'web';
  return 'tool';
}

export const opencode: CliAdapter = {
  promptMode: 'arg',
  args(permission, session, prompt = '') {
    return [
      'run',
      '--format', 'json',
      ...(permission === 'full-access' ? ['--auto'] : []),
      ...(session ? ['--session', session] : []),
      '--',
      prompt,
    ];
  },
  parse(record) {
    const session = record.sessionID || record.part?.sessionID;
    if (record.type === 'error') {
      const msg =
        record.error?.data?.message ||
        record.error?.message ||
        record.message ||
        'OpenCode turn failed';
      return { session, error: String(msg) };
    }
    if (record.type === 'text' && typeof record.part?.text === 'string') {
      return { session, delta: record.part.text };
    }
    if (record.type === 'step_finish' && record.part?.tokens && typeof record.part.tokens === 'object') {
      const tok = record.part.tokens as Record<string, any>;
      const input = typeof tok.input === 'number' ? tok.input : 0;
      const output = typeof tok.output === 'number' ? tok.output : 0;
      const reasoning = typeof tok.reasoning === 'number' ? tok.reasoning : undefined;
      const cacheRead = typeof tok.cache?.read === 'number' ? tok.cache.read : undefined;
      const cacheWrite = typeof tok.cache?.write === 'number' ? tok.cache.write : undefined;
      const totalTokens = input + (cacheRead ?? 0) + (cacheWrite ?? 0) + output;
      if (totalTokens > 0) {
        return {
          session,
          usageMode: 'step',
          usage: {
            v: 1,
            provider: typeof record.part.providerID === 'string' ? record.part.providerID : 'opencode',
            model: typeof record.part.modelID === 'string' ? record.part.modelID : undefined,
            totalTokens,
            uncachedInputTokens: input,
            ...(cacheRead !== undefined ? { cacheReadTokens: cacheRead } : {}),
            ...(cacheWrite !== undefined ? { cacheWriteTokens: cacheWrite } : {}),
            outputTokens: output,
            ...(reasoning !== undefined && reasoning > 0 ? { reasoningTokens: reasoning } : {}),
            ...(typeof record.part.cost === 'number' && record.part.cost > 0 ? { costUsd: record.part.cost } : {}),
            source: 'cli_stream',
          },
        };
      }
    }
    if (record.type === 'tool_use' && record.part) {
      const part = record.part;
      const rawStatus = String(part.state?.status || '').toLowerCase();
      const status =
        rawStatus === 'error' || rawStatus === 'failed'
          ? 'failed'
          : rawStatus === 'completed' || rawStatus === 'done'
            ? 'done'
            : 'running';
      const label = part.state?.title || part.tool || 'tool';
      return {
        session,
        steps: [
          {
            id: String(part.callID || part.id || label),
            kind: toolKindFor(String(part.tool || label)),
            label: String(label),
            status,
          },
        ],
      };
    }
    return session ? { session } : {};
  },
};
