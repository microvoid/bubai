export type ChannelOrder = 'alpha' | 'recent';
type SortableChannel = { id: string; name: string; topic?: string; kind?: string; createdAt: number; lastMessageAt?: number | null };

export function orderChannels<T extends SortableChannel>(channels: T[], order: ChannelOrder): T[] {
  const name = (channel: T) => (channel.kind === 'dm' ? channel.topic || channel.name : channel.name).toLowerCase();
  const recent = (channel: T) => Math.max(channel.createdAt, channel.lastMessageAt ?? 0);
  const compare = (left: string, right: string) => left < right ? -1 : left > right ? 1 : 0;
  return [...channels].sort((a, b) =>
    (order === 'recent' ? recent(b) - recent(a) : 0) || compare(name(a), name(b)) || compare(a.id, b.id)
  );
}

export function activeUntil(lastMessageAt: number | null | undefined, days: number) {
  if (lastMessageAt === undefined) return Infinity; // An older server or cached snapshot has no history evidence.
  return lastMessageAt === null ? 0 : lastMessageAt + days * 86400000;
}

export function reminderPresets(now: Date) {
  const nineAm = (afterDays: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + afterDays, 9).getTime();
  return [
    { label: '30 分钟后', dueAt: now.getTime() + 30 * 60000 },
    { label: '1 小时后', dueAt: now.getTime() + 60 * 60000 },
    { label: '3 小时后', dueAt: now.getTime() + 180 * 60000 },
    { label: '明天上午 9 点', dueAt: nineAm(1) },
    { label: '下周一上午 9 点', dueAt: nineAm((8 - now.getDay()) % 7 || 7) },
  ];
}
