import type { BetterAuthClientPlugin } from 'better-auth/client';
import type { llmGateway } from './index.js';

export function llmGatewayClient() {
  return {
    id: 'llm-gateway',
    $InferServerPlugin: {} as ReturnType<typeof llmGateway>,
    pathMethods: {
      '/llm/v1/chat/completions': 'POST',
      '/llm/v1/models': 'GET',
      '/llm/quota': 'GET',
    },
  } satisfies BetterAuthClientPlugin;
}
