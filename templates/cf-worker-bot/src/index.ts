import { createWebhookHandler } from '@bubx/bot-adapters/transports/webhook';

export interface Env {
  BUB_WEBHOOK_SECRET: string;
  BUB_BOT_TOKEN: string;
  OPENAI_API_KEY?: string;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const handler = createWebhookHandler({
      secret: env.BUB_WEBHOOK_SECRET,
      botToken: env.BUB_BOT_TOKEN,
      mode: 'background',
      async onTurn({ event, reply }) {
        const prompt = event.content?.trim() || '(empty message)';
        await reply(`Echo from Cloudflare Worker Bot: ${prompt}`);
      },
    });
    return handler(request, ctx);
  },
};
