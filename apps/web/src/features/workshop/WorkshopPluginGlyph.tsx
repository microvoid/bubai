import {
  ChatsCircleIcon,
  CloudIcon,
  CoinsIcon,
  GlobeIcon,
  MonitorIcon,
  PaletteIcon,
  SendIcon,
  SlackLogoIcon,
  SparklesIcon,
  TerminalWindowIcon,
  VideoCameraIcon,
  WebhooksLogoIcon,
  WrenchIcon,
} from '../../design-system/icons';
import type {
  WorkshopGlyphName,
  WorkshopGlyphTone,
  WorkshopPluginIcon,
  WorkshopPluginKind,
  WorkshopPluginManifest,
} from './types';
import styles from './WorkshopPage.module.css';

const GLYPH_MAP: Record<WorkshopGlyphName, typeof SparklesIcon> = {
  palette: PaletteIcon,
  video: VideoCameraIcon,
  cloud: CloudIcon,
  globe: GlobeIcon,
  monitor: MonitorIcon,
  chats: ChatsCircleIcon,
  slack: SlackLogoIcon,
  send: SendIcon,
  terminal: TerminalWindowIcon,
  webhook: WebhooksLogoIcon,
  sparkles: SparklesIcon,
  coins: CoinsIcon,
};

function resolveGlyph(
  icon?: WorkshopPluginIcon,
  kind?: WorkshopPluginKind | string,
  category?: WorkshopPluginManifest['category'],
): { icon: typeof SparklesIcon; tone: WorkshopGlyphTone } {
  if (icon?.glyph && icon.glyph in GLYPH_MAP) {
    return {
      icon: GLYPH_MAP[icon.glyph],
      tone: icon.tone ?? 'neutral',
    };
  }
  if (kind === 'bot-template') return { icon: TerminalWindowIcon, tone: 'green' };
  if (kind === 'bot-capability') return { icon: GlobeIcon, tone: 'blue' };
  if (category === 'tools') return { icon: WrenchIcon, tone: 'blue' };
  if (category === 'im-bridge') return { icon: ChatsCircleIcon, tone: 'blue' };
  if (category === 'creative') return { icon: PaletteIcon, tone: 'purple' };
  if (kind === 'remote-bot') return { icon: WebhooksLogoIcon, tone: 'neutral' };
  return { icon: SparklesIcon, tone: 'neutral' };
}

export function WorkshopPluginGlyph({
  icon,
  kind,
  category,
  size = 'md',
}: {
  icon?: WorkshopPluginIcon;
  kind?: WorkshopPluginKind | string;
  category?: WorkshopPluginManifest['category'];
  size?: 'sm' | 'md';
}) {
  if (icon?.type === 'url' && icon.value) {
    return (
      <span
        className={styles.cardIcon}
        data-tone={icon.tone ?? 'neutral'}
        data-size={size}
        aria-hidden="true"
      >
        <img
          src={icon.value}
          alt=""
          className={styles.cardIconImg}
        />
      </span>
    );
  }

  const { icon: Icon, tone } = resolveGlyph(icon, kind, category);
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
