import { randomUUID } from 'node:crypto';
import type { TurnContext } from '../bridge-provider';

export type GrokPermissionRequest = { title: string; input: unknown };
type Answer = { askId: string; larkAppId: string; permissionOwnerId?: string; selections: string[][] };
type Ask = { askId: string; expiresAt: number; question: string };

const approvalTimeout = () => new Error('等待权限确认已超时，工具未执行。');
function stopped(signal: AbortSignal) {
  return signal.reason?.name === 'TimeoutError' ? approvalTimeout() : signal.reason;
}

async function sendAsk(sdk: NonNullable<TurnContext['sdk']>, messageId: string, ask: Ask, signal: AbortSignal) {
  const receipt = await sdk.createToolPermissionAsk(messageId, ask, signal).catch((err: Error & { status?: number }) => {
    if (signal.aborted) throw stopped(signal);
    if (err.status === 403) {
      throw new Error('无法向本地 Agent 所有者发送权限确认。请确认已登录，且所有者有权查看此对话。工具未执行。');
    }
    if (err.status === 404) {
      throw new Error('权限确认未送达。请确认当前对话仍在运行，且服务端已支持工具审批。工具未执行。');
    }
    throw new Error('无法连接 BubAI 发送权限确认，工具未执行。', { cause: err });
  });
  if (receipt?.ask?.askId !== ask.askId || !receipt.ask.permissionOwnerId) {
    throw new Error('BubAI 未确认权限请求的接收者，工具未执行。');
  }
  return receipt.ask.permissionOwnerId;
}

export function grokApprovals() {
  const pending = new Map<string, { bot: string; resolve: (answer: Answer) => void; disconnect: AbortController }>();
  return {
    answered(answer: Answer) {
      const entry = pending.get(answer.askId);
      if (entry && entry.bot === answer.larkAppId && answer.permissionOwnerId) entry.resolve(answer);
    },
    disconnected(agentIds: string[]) {
      for (const entry of pending.values()) {
        if (agentIds.includes(entry.bot)) entry.disconnect.abort(new Error('桥接已断开，本次权限确认已取消，工具未执行。'));
      }
    },
    async request(ctx: TurnContext, request: GrokPermissionRequest, turnSignal: AbortSignal) {
      const details = typeof request.input === 'string' ? request.input : JSON.stringify(request.input, null, 2);
      if (!ctx.sdk) throw new Error('无法连接 BubAI 发送权限确认，工具未执行。');
      if (!request.title?.trim() || !details || details === '{}') throw new Error('Grok 没有提供完整的工具操作，无法确认，工具未执行。');
      const question = `Grok 请求在本机执行 ${request.title}\n${details}`;
      // Never ask someone to approve a truncated operation.
      if (question.length > 32_768) throw new Error('工具操作过长，确认卡片无法完整显示，工具未执行。');
      const askId = randomUUID();
      const expiresAt = Math.min(Date.now() + 5 * 60_000, ctx.initial.deadline ?? Infinity);
      const remaining = expiresAt - Date.now();
      if (turnSignal.aborted) throw stopped(turnSignal);
      if (remaining <= 0) throw approvalTimeout();
      const disconnect = new AbortController();
      const signal = AbortSignal.any([turnSignal, disconnect.signal, AbortSignal.timeout(remaining)]);
      const result = Promise.withResolvers<Answer>();
      const abort = () => result.reject(stopped(signal));
      pending.set(askId, { bot: ctx.initial.agentId, resolve: result.resolve, disconnect });
      signal.addEventListener('abort', abort, { once: true });
      try {
        const [ownerId, answer] = await Promise.all([
          sendAsk(ctx.sdk, ctx.initial.messageId, { askId, expiresAt, question }, signal),
          result.promise,
        ]);
        if (signal.aborted) throw stopped(signal);
        if (Date.now() >= expiresAt) throw approvalTimeout();
        if (ownerId !== answer.permissionOwnerId) throw new Error('无法核实权限确认者的身份，工具未执行。');
        const selection = answer.selections;
        if (!Array.isArray(selection) || selection.length !== 1 || !Array.isArray(selection[0]) ||
            selection[0].length !== 1 || !['allow_once', 'reject'].includes(selection[0][0])) {
          throw new Error('未收到有效的一次性权限选择，工具未执行。');
        }
        return selection[0][0] === 'allow_once';
      } finally {
        pending.delete(askId);
        signal.removeEventListener('abort', abort);
      }
    },
  };
}
