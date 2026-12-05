import {
  ChatsCircleIcon,
  CloudIcon,
  MonitorIcon,
  PaletteIcon,
  SendIcon,
  SlackLogoIcon,
  SparklesIcon,
  TerminalWindowIcon,
  VideoCameraIcon,
  WebhooksLogoIcon,
} from '../../design-system/icons';
import type { WorkshopPluginKind, WorkshopPluginManifest } from './types';
import styles from './WorkshopPage.module.css';

type GlyphTone = 'purple' | 'blue' | 'amber' | 'green' | 'neutral';

function resolveGlyph(
  pluginId: string,
  kind?: WorkshopPluginKind | string,
  category?: WorkshopPluginManifest['category'],
): { icon: typeof SparklesIcon; tone: GlyphTone } {
  switch (pluginId) {
    case 'bub.dreamina-cli':
      return { icon: PaletteIcon, tone: 'purple' };
    case 'bub.libtv-cli':
      return { icon: VideoCameraIcon, tone: 'amber' };
    case 'bub.remote-cf-worker':
      return { icon: CloudIcon, tone: 'amber' };
    case 'bub.remote-vps':
      return { icon: MonitorIcon, tone: 'neutral' };
    case 'bub.feishu-bridge':
      return { icon: ChatsCircleIcon, tone: 'blue' };
    case 'bub.slack-bridge':
      return { icon: SlackLogoIcon, tone: 'purple' };
    case 'bub.telegram-bridge':
      return { icon: SendIcon, tone: 'blue' };
    default:
      if (kind === 'bot-template') return { icon: TerminalWindowIcon, tone: 'green' };
      if (category === 'im-bridge') return { icon: ChatsCircleIcon, tone: 'blue' };
      if (category === 'creative') return { icon: PaletteIcon, tone: 'purple' };
      if (kind === 'remote-bot') return { icon: WebhooksLogoIcon, tone: 'neutral' };
      return { icon: SparklesIcon, tone: 'neutral' };
  }
}

export function WorkshopPluginGlyph({
  pluginId,
  kind,
  category,
  size = 'md',
}: {
  pluginId: string;
  kind?: WorkshopPluginKind | string;
  category?: WorkshopPluginManifest['category'];
  size?: 'sm' | 'md';
}) {
  const { icon: Icon, tone } = resolveGlyph(pluginId, kind, category);
  return (
    <span
      className={styles.cardIcon}
      data-tone={tone}
      data-size={size}
      aria-hidden="true"
    >
      <Icon size={size === 'sm' ? 18 : 20} />
    </span>
  );
}
