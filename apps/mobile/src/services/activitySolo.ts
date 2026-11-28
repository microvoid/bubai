import type { ActivityItem, Channel } from '@buzz-botmux/chat-client';

export function activitySoloSeed(serverUrl: string, item: ActivityItem, channel?: Channel) {
  const content = item.message.content.trim();
  if (!content) return undefined;
  if (channel?.id === item.channelId && channel.kind !== 'dm' && channel.visibility === 'public' && !channel.soloAgentId) {
    const link = new URL(serverUrl);
    link.hash = new URLSearchParams({ channel: item.channelId, message: item.messageId }).toString();
    return { id: item.messageId, text: link.toString() + '\n\n' };
  }
  const quote = content.split('\n').map(line => line ? '> ' + line : '>').join('\n');
  const encoder = new TextEncoder();
  if (encoder.encode(quote).length <= 6144) return { id: item.messageId, text: quote + '\n\n' };
  let size = 0;
  let preview = '';
  for (const char of quote) {
    size += encoder.encode(char).length;
    if (size > 6141) break;
    preview += char;
  }
  return { id: item.messageId, text: preview.trimEnd() + '…\n\n' };
}
