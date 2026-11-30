import type { CliAdapter } from '../types.js';

export const pi: CliAdapter = {
  executable: 'pi',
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
      const content = record.message.content;
      if (typeof content === 'string') return { session, result: content };
      if (Array.isArray(content)) {
        const text = content
          .filter((part: any) => part?.type === 'text' && typeof part.text === 'string')
          .map((part: any) => part.text)
          .join('');
        if (text) return { session, result: text };
      }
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
