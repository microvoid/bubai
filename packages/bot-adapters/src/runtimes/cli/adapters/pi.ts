import type { CliAdapter } from '../types.js';

export const pi: CliAdapter = {
  promptMode: 'arg',
  args(_permission, session, prompt = '') {
    return [
      '-p',
      '--mode', 'json',
      ...(session ? ['--session-id', session] : []),
      prompt,
    ];
  },
  parse(record) {
    const session = record.sessionId || record.session_id;
    if (record.type === 'error' || record.error) {
      return { session, error: String(record.error?.message || record.error || record.message || 'Pi turn failed') };
    }
    if (record.type === 'message_end' && record.message?.role === 'assistant') {
      const u = record.message.usage;
      const usage =
        u && typeof u === 'object'
          ? {
              v: 1 as const,
              provider: typeof record.message.provider === 'string' ? record.message.provider : 'pi',
              model: typeof record.message.model === 'string' ? record.message.model : undefined,
              totalTokens:
                typeof u.totalTokens === 'number'
                  ? u.totalTokens
                  : (Number(u.input) || 0) +
                    (Number(u.cacheRead) || 0) +
                    (Number(u.cacheWrite) || 0) +
                    (Number(u.output) || 0),
              ...(typeof u.input === 'number' ? { uncachedInputTokens: u.input } : {}),
              ...(typeof u.cacheRead === 'number' ? { cacheReadTokens: u.cacheRead } : {}),
              ...(typeof u.cacheWrite === 'number' ? { cacheWriteTokens: u.cacheWrite } : {}),
              ...(typeof u.output === 'number' ? { outputTokens: u.output } : {}),
              ...(typeof u.cost?.total === 'number' && u.cost.total > 0 ? { costUsd: u.cost.total } : {}),
              source: 'cli_stream' as const,
            }
          : undefined;
      const validUsage = usage && usage.totalTokens > 0 ? usage : undefined;
      const content = record.message.content;
      if (typeof content === 'string') {
        return { session, result: content, ...(validUsage ? { usage: validUsage, usageMode: 'step' as const } : {}) };
      }
      if (Array.isArray(content)) {
        const text = content
          .filter((part: any) => part?.type === 'text' && typeof part.text === 'string')
          .map((part: any) => part.text)
          .join('');
        if (text) {
          return { session, result: text, ...(validUsage ? { usage: validUsage, usageMode: 'step' as const } : {}) };
        }
      }
      if (validUsage) return { session, usage: validUsage, usageMode: 'step' as const };
    }
    if (record.type === 'tool_execution_start') {
      return {
        session,
        steps: [{ id: String(record.toolCallId || record.toolName || 'tool'), kind: 'tool', label: String(record.toolName || 'tool'), status: 'running' }],
      };
    }
    if (record.type === 'tool_execution_end') {
      return {
        session,
        steps: [{ id: String(record.toolCallId || record.toolName || 'tool'), status: record.isError ? 'failed' : 'done' }],
      };
    }
    return session ? { session } : {};
  },
};
