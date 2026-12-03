import { createWebhookHandler } from '@bubx/bot-adapters/transports/webhook';

export interface Env {
  BUB_SERVER_URL: string;
  BUB_INSTALLATION_ID: string;
  BUB_WEBHOOK_SECRET: string;
  BUB_API_TOKEN: string;
  FEISHU_APP_ID: string;
  FEISHU_APP_SECRET: string;
}

async function getFeishuTenantToken(env: Env): Promise<string> {
  const res = await fetch(
    'https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        app_id: env.FEISHU_APP_ID,
        app_secret: env.FEISHU_APP_SECRET,
      }),
    },
  );
  const data = (await res.json()) as { tenant_access_token?: string };
  if (!data.tenant_access_token) {
    throw new Error('Failed to fetch Feishu tenant_access_token');
  }
  return data.tenant_access_token;
}

async function sendFeishuTextMessage(env: Env, chatId: string, text: string): Promise<void> {
  const token = await getFeishuTenantToken(env);
  await fetch('https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      receive_id: chatId,
      msg_type: 'text',
      content: JSON.stringify({ text }),
    }),
  });
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    // 1. Feishu Event Callback -> BubAI Bridge Ingress
    if (url.pathname === '/feishu/events' && request.method === 'POST') {
      const payload = (await request.json()) as Record<string, unknown>;
      if (payload.type === 'url_verification' && typeof payload.challenge === 'string') {
        return Response.json({ challenge: payload.challenge });
      }

      const event = payload.event as
        | {
            message?: {
              message_id?: string;
              chat_id?: string;
              content?: string;
            };
            sender?: {
              sender_id?: { open_id?: string };
            };
          }
        | undefined;

      if (event?.message?.chat_id && event.message.message_id) {
        let text = event.message.content ?? '';
        try {
          const parsed = JSON.parse(text) as { text?: string };
          if (typeof parsed.text === 'string') text = parsed.text;
        } catch {
          // Keep raw content
        }
        ctx.waitUntil(
          fetch(`${env.BUB_SERVER_URL.replace(/\/+$/, '')}/api/workshop/bridge/messages`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${env.BUB_API_TOKEN}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              installationId: env.BUB_INSTALLATION_ID,
              provider: 'feishu',
              externalChatId: event.message.chat_id,
              externalMessageId: event.message.message_id,
              senderExternalId: event.sender?.sender_id?.open_id,
              content: text,
            }),
          }),
        );
      }
      return Response.json({ ok: true });
    }

    // 2. BubAI Outbound Webhook (including workshop.ping) -> Feishu Reply
    const bubHandler = createWebhookHandler({
      secret: env.BUB_WEBHOOK_SECRET,
      botToken: env.BUB_API_TOKEN,
      mode: 'background',
      async onTurn({ event }) {
        const meta = (event.metadata ?? {}) as { externalChatId?: string };
        if (meta.externalChatId && event.content) {
          await sendFeishuTextMessage(env, meta.externalChatId, event.content);
        }
      },
    });
    return bubHandler(request, ctx);
  },
};
