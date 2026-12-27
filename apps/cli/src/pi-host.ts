import { normalizeProgressSnapshot } from '@bubx/bot-adapters/progress';
import {
  createGatewayAskRegistry,
  readArtifact,
  type GatewayAskRegistry,
  type GatewayTurnInteractionBridge,
  type TurnContext,
} from '@bubx/bot-adapters/transports/gateway';
import type { AgentTurnHost } from '@bubx/agent';

/**
 * Thin Pi-oriented wrapper over the shared `createGatewayAskRegistry()`, kept
 * for backwards compatibility with existing callers/tests.
 */
export function askRegistry() {
  const shared = createGatewayAskRegistry();
  return {
    answered: shared.answered,
    forTurn: shared.forTurn,
    async ask(ctx: TurnContext, question: string, options: string[], signal: AbortSignal) {
      const bridge = shared.forTurn(ctx);
      if (!bridge) throw new Error('Missing gateway SDK for interactive ask');
      return await bridge.askUser(
        {
          title: question,
          questions: [
            {
              question,
              options: options.map((label) => ({ key: label, label })),
            },
          ],
        },
        signal,
      );
    },
  };
}

export function turnHost(
  ctx: TurnContext,
  asksOrBridge: ReturnType<typeof askRegistry> | GatewayAskRegistry | GatewayTurnInteractionBridge | undefined,
): AgentTurnHost {
  const resolveBridge = (): GatewayTurnInteractionBridge | undefined => {
    if (!asksOrBridge) return undefined;
    if ('askUser' in asksOrBridge && typeof asksOrBridge.askUser === 'function') {
      return asksOrBridge;
    }
    if ('forTurn' in asksOrBridge && typeof asksOrBridge.forTurn === 'function') {
      return asksOrBridge.forTurn(ctx);
    }
    return undefined;
  };
  return {
    async onProgress(snapshot) {
      const normalized = normalizeProgressSnapshot(snapshot);
      if (normalized) await ctx.progress(normalized);
    },
    onActivity() {
      ctx.activity?.();
    },
    askUser: async ({ question, options }, signal) => {
      const bridge = resolveBridge();
      if (!bridge) throw new Error('Missing gateway SDK for interactive ask');
      return await bridge.askUser(
        {
          title: question,
          questions: [
            {
              question,
              options: options.map((label) => ({ key: label, label })),
            },
          ],
        },
        signal,
      );
    },
    async sendNotice(text, signal) {
      const event = ctx.event!;
      await ctx.sdk!.sendBotMessage(
        {
          botId: ctx.initial.agentId,
          channelId: event.channel.id,
          threadId: event.replyTarget.threadId ?? event.threadId,
          standalone: true,
          content: text,
        },
        signal,
      );
    },
    async emitArtifact(artifact) {
      const files = ctx.files!;
      if (files.artifacts.length >= 16) throw new Error('Too many artifacts');
      await readArtifact(files, artifact);
      files.artifacts.push(artifact);
    },
  };
}
