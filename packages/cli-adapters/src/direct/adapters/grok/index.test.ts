import { expect, test } from 'bun:test';
import { createGrokAdapter } from './index.js';

const terminal = {
  type: 'result', subtype: 'error_during_execution', is_error: true,
  stop_reason: 'cancelled', errors: ['cancelled'], session_id: 'session-1',
};
const toolName = 'run_terminal_command';
const toolCancellation = 'User cancelled the execution for tool `run_terminal_command`';
const toolCall = {
  type: 'assistant', session_id: 'session-1',
  message: { role: 'assistant', content: [{ type: 'tool_use', id: 'call-1', name: toolName, input: { command: 'pwd' } }] },
};
function toolResult(content: unknown, isError = true) {
  return {
    type: 'user', session_id: 'session-1',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call-1', is_error: isError, content }] },
  };
}

test('Grok retains the cancelled tool from the message stream when the terminal reason is bare', () => {
  const grok = createGrokAdapter();
  grok.parse({ type: 'system', subtype: 'init', session_id: 'session-1', permissionMode: 'acceptEdits' });
  expect(grok.parse(toolCall).steps?.[0].label).toBe(toolName);
  expect(grok.parse(toolResult(toolCancellation)).steps?.[0].status).toBe('failed');
  expect(grok.parse(terminal).error).toBe('Grok 工具 run_terminal_command 的执行已取消。');
});

test('Grok reports generic cancellation without a matching failed tool and preserves the terminal outcome', () => {
  for (const other of [toolResult(toolCancellation, false), toolResult('Command failed'), toolCall]) {
    const grok = createGrokAdapter();
    grok.parse(other);
    expect(grok.parse(terminal).error).toBe('cancelled');
  }
  const grok = createGrokAdapter();
  grok.parse(toolResult([{ type: 'text', text: toolCancellation }]));
  expect(grok.parse({ ...terminal, result: 'cancelled', errors: ['specific error'] }).error).toBe('specific error');
  expect(grok.parse({ type: 'result', subtype: 'success', result: 'recovered', session_id: 'session-1' }))
    .toEqual({ result: 'recovered', session: 'session-1' });
});
