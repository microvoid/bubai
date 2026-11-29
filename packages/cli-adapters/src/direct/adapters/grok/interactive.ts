import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { normalizeProgressSnapshot, type AgentProgressStep } from '../../../progress/index.js';
import { attachmentInstructions } from '../../attachments.js';
import { grokRuntimeArgs } from './index.js';
import type { DirectRuntimeOptions } from '../../options.js';
import type { CliProgress, GrokSessionHooks } from '../../types.js';

export function grokInteractiveArgs(runtime?: DirectRuntimeOptions): string[] {
  return ['--sandbox', 'workspace', '--permission-mode', 'acceptEdits', 'agent', ...grokRuntimeArgs(runtime), '--no-leader', 'stdio'];
}

export class GrokSessionNotFoundError extends Error {}

interface InteractiveTurn extends GrokSessionHooks {
  stdin: Writable;
  stdout: Readable;
  cwd: string;
  prompt: string;
  session?: string;
  runtime?: DirectRuntimeOptions;
  signal: AbortSignal;
  progress: CliProgress;
}

interface PermissionOption {
  kind: string;
  optionId: string;
}

const progressKinds: Record<string, AgentProgressStep['kind']> = {
  read: 'read', search: 'search', execute: 'shell', edit: 'edit', delete: 'edit', move: 'edit', fetch: 'web',
};

function oneTimeOption(options: PermissionOption[], kind: 'allow_once' | 'reject_once') {
  const matching = options.filter(item => item?.kind === kind);
  const id = matching[0]?.optionId;
  if (matching.length !== 1 || typeof id !== 'string' || !id) return;
  if (options.filter(item => item?.optionId === id).length === 1) return matching[0];
}

export async function runGrokInteractive(turn: InteractiveTurn) {
  turn.signal.throwIfAborted();
  const scope = new AbortController();
  const signal = AbortSignal.any([turn.signal, scope.signal]);
  const lines = createInterface({ input: turn.stdout, crlfDelay: Infinity });
  const stopReading = () => lines.close();
  signal.addEventListener('abort', stopReading, { once: true });
  const onWriteError = (err: Error) => scope.abort(err);
  turn.stdin.on('error', onWriteError);
  const send = (body: object) => {
    signal.throwIfAborted();
    turn.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...body }) + '\n');
  };
  const steps = new Map<string, AgentProgressStep>();
  let sessionId = turn.session;
  let lastRejection: string | undefined;
  let content = '';
  let stage: 'initialize' | 'open' | 'configure' | 'prompt' = 'initialize';
  let expectedId = 1;
  // Loading a session can restore older choices. ACP can also silently choose a
  // default at startup. Check its actual selections before sending the prompt.
  const settings = [
    { configId: 'model', value: turn.runtime?.model },
    { configId: 'reasoning_effort', value: turn.runtime?.reasoningEffort },
  ].filter(setting => setting.value !== undefined);
  let settingIndex = 0;
  let permissionQueue = Promise.resolve();

  // Requests are serialized because a BubAI turn has one active approval card. The
  // read loop stays live so EOF, prompt completion or abort also dismisses that card.
  const permission = async (id: unknown, params: Record<string, any>) => {
    signal.throwIfAborted();
    const tool = params.toolCall;
    const choices: PermissionOption[] = Array.isArray(params.options) ? params.options : [];
    const allow = oneTimeOption(choices, 'allow_once');
    const reject = oneTimeOption(choices, 'reject_once');
    let option: PermissionOption | undefined;
    if (stage === 'prompt' && params.sessionId === sessionId && allow && typeof tool?.title === 'string' && tool.title.trim() && tool.rawInput != null) {
      const allowed = await turn.requestPermission({ title: tool.title, input: tool.rawInput }, signal);
      signal.throwIfAborted();
      option = allowed === true ? allow : reject;
      if (allowed !== true) lastRejection = tool._meta?.['x.ai/tool']?.name || tool.title;
    }
    const outcome = option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' };
    send({ id, result: { outcome } });
  };

  try {
    send({ id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } });
    for await (const line of lines) {
      signal.throwIfAborted();
      if (!line.trim()) continue;
      const packet = JSON.parse(line);
      if (packet.method !== undefined) {
        if (packet.id !== undefined) {
          if (packet.method === 'session/request_permission') {
            permissionQueue = permissionQueue.then(() => permission(packet.id, packet.params ?? {}))
              .catch(error => scope.abort(error));
          } else {
            send({ id: packet.id, error: { code: -32601, message: 'Method not supported' } });
          }
          continue;
        }
        // session/load replays old messages and tools before its response.
        if (packet.method !== 'session/update' || stage !== 'prompt' || packet.params?.sessionId !== sessionId) continue;
        const update = packet.params.update;
        if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text' && typeof update.content.text === 'string') {
          content += update.content.text;
        } else if (update?.sessionUpdate === 'tool_call' || update?.sessionUpdate === 'tool_call_update') {
          const id = update.toolCallId;
          if (typeof id !== 'string' || !id) continue;
          const previous = steps.get(id);
          // Text before a new tool call was commentary. Only return the final assistant answer.
          if (update.sessionUpdate === 'tool_call' && !previous) content = '';
          const label = update._meta?.['x.ai/tool']?.name || previous?.label || update.title;
          if (!label) continue;
          const status = update.status === 'completed' ? 'done' : update.status === 'failed' ? 'failed' : previous?.status || 'running';
          steps.set(id, { id, label, status, kind: progressKinds[update.kind] || previous?.kind || 'tool' });
          const snapshot = normalizeProgressSnapshot({ steps: [...steps.values()], toolCount: steps.size });
          if (snapshot) await turn.progress(snapshot);
        }
        continue;
      }
      if (packet.id !== expectedId) continue;
      if (packet.error) {
        if (stage === 'open' && turn.session && packet.error.data?.code === 'FS_NOT_FOUND') {
          throw new GrokSessionNotFoundError('Grok session not found: ' + turn.session);
        }
        if (stage === 'configure') {
          const { configId, value } = settings[settingIndex];
          throw new Error(`Grok rejected ${configId}=${value}: ${packet.error.message || 'configuration failed'}`);
        }
        throw new Error(packet.error.message || 'Grok request failed');
      }
      if (stage === 'initialize') {
        if (packet.result?.protocolVersion !== 1) throw new Error('Grok does not support ACP version 1');
        stage = 'open';
        send({
          id: ++expectedId, method: sessionId ? 'session/load' : 'session/new',
          params: {
            ...(sessionId ? { sessionId } : {}), cwd: turn.cwd, mcpServers: [],
            _meta: { rules: attachmentInstructions, yoloMode: false, autoMode: false },
          },
        });
      } else if (stage === 'open' || stage === 'configure') {
        if (stage === 'open') {
          sessionId ??= packet.result?.sessionId;
          if (typeof sessionId !== 'string' || !sessionId.trim()) throw new Error('Grok did not open a session');
          turn.onSession?.(sessionId);
        }
        const options = Array.isArray(packet.result?.configOptions) ? packet.result.configOptions : [];
        const selected = (key: string) => options.find((opt: { id?: string }) => opt?.id === key)?.currentValue;
        if (stage === 'configure' && selected(settings[settingIndex].configId) !== settings[settingIndex].value) {
          throw new Error(`Grok did not apply ${settings[settingIndex].configId}=${settings[settingIndex].value}`);
        }
        while (settingIndex < settings.length && selected(settings[settingIndex].configId) === settings[settingIndex].value) {
          settingIndex++;
        }
        if (settingIndex < settings.length) {
          stage = 'configure';
          send({ id: ++expectedId, method: 'session/set_config_option', params: { sessionId, ...settings[settingIndex] } });
        } else {
          stage = 'prompt';
          send({ id: ++expectedId, method: 'session/prompt', params: { sessionId, prompt: [{ type: 'text', text: turn.prompt }] } });
        }
      } else {
        const reason = packet.result?.stopReason;
        if (reason === 'cancelled' && lastRejection) throw new Error(`已拒绝 Grok 工具 ${lastRejection} 的本次执行。`);
        if (reason !== 'end_turn') throw new Error(`Grok turn stopped: ${reason || 'unknown'}`);
        if (!content.trim()) throw new Error('Grok returned no final reply');
        return { content, sessionId: sessionId! };
      }
    }
    signal.throwIfAborted();
    throw new Error('Grok closed the connection before finishing the turn');
  } finally {
    scope.abort();
    lines.close();
    signal.removeEventListener('abort', stopReading);
    turn.stdin.off('error', onWriteError);
    turn.stdin.end();
  }
}
