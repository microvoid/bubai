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
  let bytes = 0;
  let endBeforeEllipsis = 0;
  let end = 0;
  for (const char of quote) {
    const code = char.codePointAt(0)!;
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
    end += char.length;
    if (bytes <= 6141) endBeforeEllipsis = end;
    if (bytes > 6144) return { id: item.messageId, text: quote.slice(0, endBeforeEllipsis).trimEnd() + '…\n\n' };
  }
  return { id: item.messageId, text: quote + '\n\n' };
}
