import { attachmentInstructions } from '../attachments.js';
import { parseMessageStream } from './claude.js';
import type { CliAdapter } from '../types.js';
import type { DirectRuntimeOptions } from '../options.js';

export function grokRuntimeArgs(runtime?: DirectRuntimeOptions): string[] {
  return [
    ...(runtime?.model ? ['--model', runtime.model] : []),
    ...(runtime?.reasoningEffort ? ['--reasoning-effort', runtime.reasoningEffort] : []),
  ];
}

const args: CliAdapter['args'] = (permission, session, _prompt, runtime) => {
  const perms = {
    'read-only': ['--sandbox', 'read-only', '--permission-mode', 'plan'],
    'workspace-write': ['--no-plan', '--sandbox', 'workspace', '--permission-mode', 'acceptEdits'],
    'full-access': ['--no-plan', '--permission-mode', 'bypassPermissions'],
  };
  return [
    '--output-format', 'streaming-messages-json',
    '--rules', attachmentInstructions,
    ...perms[permission],
    ...grokRuntimeArgs(runtime),
    ...(session ? ['--resume', session] : []),
    '-p',
  ];
};

export function createGrokAdapter(): CliAdapter {
  let cancelledTool: string | undefined;
  return {
    args,
    parse(record) {
      const event = parseMessageStream(record, 'Grok');
      if (record.type === 'user' && Array.isArray(record.message?.content)) {
        for (const block of record.message.content) {
          if (block.type !== 'tool_result' || block.is_error !== true) continue;
          const text = Array.isArray(block.content) && block.content.length === 1 && block.content[0]?.type === 'text'
            ? block.content[0].text : block.content;
          if (typeof text !== 'string') continue;
          const match = /^User cancelled the execution for tool `([\w.:-]+)`\.?$/.exec(text.trim());
          if (match) cancelledTool = match[1];
        }
      }
      if (record.type === 'result' && event.error === 'cancelled') {
        const details = Array.isArray(record.errors) ? record.errors.filter((text: unknown) => text && text !== 'cancelled') : [];
        if (details.length) return { ...event, error: details.join('\n') };
        if (cancelledTool) return { ...event, error: `Grok 工具 ${cancelledTool} 的执行已取消。` };
      }
      return event;
    },
  };
}
