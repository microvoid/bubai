export type ChannelAutoTitleStatus = 'untitled' | 'auto' | 'manual';

export interface DisplayableChannel {
  name: string;
  topic?: string | null;
  kind?: string;
  autoTitleStatus?: ChannelAutoTitleStatus;
}

export type ChannelTranslateFn = (key: string, defaultValue: string) => string;

const DEFAULT_UNTITLED_CHANNEL_LABEL = 'Untitled channel';

export function isUntitledChannel(
  channel: Pick<DisplayableChannel, 'kind' | 'autoTitleStatus'> | null | undefined,
): boolean {
  return Boolean(
    channel && channel.kind !== 'dm' && channel.autoTitleStatus === 'untitled',
  );
}

export function getChannelDisplayName(
  channel: DisplayableChannel,
  t?: ChannelTranslateFn,
): string {
  if (channel.kind === 'dm') {
    return channel.topic || channel.name;
  }
  if (isUntitledChannel(channel)) {
    return t
      ? t('chat:channel.untitled', DEFAULT_UNTITLED_CHANNEL_LABEL)
      : DEFAULT_UNTITLED_CHANNEL_LABEL;
  }
  return channel.name;
}

export function getChannelDisplayTitle(
  channel: DisplayableChannel,
  t?: ChannelTranslateFn,
): string {
  if (channel.kind === 'dm') {
    return channel.topic || channel.name;
  }
  if (isUntitledChannel(channel)) {
    return t
      ? t('chat:channel.untitled', DEFAULT_UNTITLED_CHANNEL_LABEL)
      : DEFAULT_UNTITLED_CHANNEL_LABEL;
  }
  return `#${channel.name}`;
}
