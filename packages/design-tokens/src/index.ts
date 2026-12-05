/**
 * Cross-platform Buzz Design Tokens extracted from
 * references/buzz/mobile/lib/shared/theme/{color_scheme,grid,chat_colors,avatar_shape}.dart
 * and apps/web/src/shared/styles/tokens.css.
 */

export type ThemeMode = 'light' | 'dark';

export interface BuzzColorScheme {
  brightness: ThemeMode;
  primary: string;
  onPrimary: string;
  primaryContainer: string;
  onPrimaryContainer: string;
  secondary: string;
  onSecondary: string;
  secondaryContainer: string;
  onSecondaryContainer: string;
  tertiary: string;
  onTertiary: string;
  tertiaryContainer: string;
  onTertiaryContainer: string;
  error: string;
  onError: string;
  errorContainer: string;
  onErrorContainer: string;
  success: string;
  warning: string;
  surface: string;
  onSurface: string;
  onSurfaceVariant: string;
  outline: string;
  outlineVariant: string;
  inverseSurface: string;
  onInverseSurface: string;
  surfaceContainerLowest: string;
  surfaceContainerLow: string;
  surfaceContainer: string;
  surfaceContainerHigh: string;
  surfaceContainerHighest: string;
  receivedBubble: string;
  scrim: string;
}

export const lightColorScheme: BuzzColorScheme = {
  brightness: 'light',
  primary: '#18181B',
  onPrimary: '#FFFFFF',
  primaryContainer: '#ECECEF',
  onPrimaryContainer: '#18181B',
  secondary: '#63636B',
  onSecondary: '#FFFFFF',
  secondaryContainer: '#F2F2F5',
  onSecondaryContainer: '#18181B',
  tertiary: '#1D6FD8',
  onTertiary: '#FFFFFF',
  tertiaryContainer: '#E8F2FF',
  onTertiaryContainer: '#0E2E5C',
  error: '#CE2C31',
  onError: '#FFFFFF',
  errorContainer: '#FEEBEC',
  onErrorContainer: '#641723',
  success: '#168052',
  warning: '#B25A00',
  surface: '#FAFAFB',
  onSurface: '#141417',
  onSurfaceVariant: '#63636B',
  outline: 'rgba(24, 24, 27, 0.12)',
  outlineVariant: 'rgba(24, 24, 27, 0.07)',
  inverseSurface: '#18181B',
  onInverseSurface: '#FAFAFB',
  surfaceContainerLowest: '#FFFFFF',
  surfaceContainerLow: '#F4F4F6',
  surfaceContainer: '#ECECEF',
  surfaceContainerHigh: '#E4E4E8',
  surfaceContainerHighest: '#DCDCE2',
  receivedBubble: '#F1F1F4',
  scrim: 'rgba(12, 12, 16, 0.48)',
};

export const darkColorScheme: BuzzColorScheme = {
  brightness: 'dark',
  primary: '#F4F4F5',
  onPrimary: '#111113',
  primaryContainer: '#26262B',
  onPrimaryContainer: '#F4F4F5',
  secondary: '#A1A1AA',
  onSecondary: '#111113',
  secondaryContainer: '#222226',
  onSecondaryContainer: '#ECECEF',
  tertiary: '#78B7FF',
  onTertiary: '#0A1C33',
  tertiaryContainer: '#122A4A',
  onTertiaryContainer: '#D1E7FF',
  error: '#FF8A87',
  onError: '#1D0E10',
  errorContainer: '#3D141C',
  onErrorContainer: '#FFD4DB',
  success: '#3DD68C',
  warning: '#FFCA3A',
  surface: '#0C0C0E',
  onSurface: '#F4F4F6',
  onSurfaceVariant: '#9A9AA3',
  outline: 'rgba(244, 244, 246, 0.12)',
  outlineVariant: 'rgba(244, 244, 246, 0.07)',
  inverseSurface: '#ECECEF',
  onInverseSurface: '#141417',
  surfaceContainerLowest: '#080809',
  surfaceContainerLow: '#141417',
  surfaceContainer: '#1C1C20',
  surfaceContainerHigh: '#242429',
  surfaceContainerHighest: '#2E2E34',
  receivedBubble: '#1A1A1E',
  scrim: 'rgba(0, 0, 0, 0.72)',
};

export interface BuzzAccentChoice {
  id: string;
  name: string;
  light: string;
  dark: string;
  onLight: string;
  onDark: string;
}

export const buzzAccentChoices: readonly BuzzAccentChoice[] = [
  { id: 'neutral', name: 'Black', light: '#18181B', dark: '#F4F4F5', onLight: '#FFFFFF', onDark: '#111113' },
  { id: '#d7d72e', name: 'Chartreuse', light: '#D7D72E', dark: '#D7D72E', onLight: '#000000', onDark: '#000000' },
  { id: '#f97316', name: 'Flame', light: '#D93A0C', dark: '#E55A2B', onLight: '#FFFFFF', onDark: '#FFFFFF' },
  { id: '#ec4899', name: 'Magenta', light: '#CC1F7A', dark: '#E04495', onLight: '#FFFFFF', onDark: '#FFFFFF' },
  { id: '#c0a2f1', name: 'Iris', light: '#6C4EF0', dark: '#8A70FF', onLight: '#FFFFFF', onDark: '#FFFFFF' },
  { id: '#3b82f6', name: 'Cobalt', light: '#2B4FE0', dark: '#5678FF', onLight: '#FFFFFF', onDark: '#FFFFFF' },
  { id: '#22c55e', name: 'Jade', light: '#0B8467', dark: '#1CA583', onLight: '#FFFFFF', onDark: '#FFFFFF' },
] as const;

export const DEFAULT_BUZZ_ACCENT_ID = 'neutral';

/** Buzz Mobile spacing grid (references/buzz/mobile/lib/shared/theme/grid.dart). */
export const buzzGrid = {
  quarter: 2,
  half: 4,
  xxs: 8,
  twelve: 12,
  xs: 16,
  gutter: 20,
  sm: 24,
  md: 32,
  lg: 40,
  xl: 48,
  xxl: 64,
  xxxl: 80,
  inventoryIconSize: 20,
  inventoryLabelGap: 8,
  inventorySectionTopInset: 18,
  inventoryRowInset: 11,
} as const;

export const buzzRadii = {
  xs: 8,
  sm: 10,
  md: 12,
  card: 18,
  sheet: 24,
  pill: 999,
} as const;

export const buzzMessageLayout = {
  avatar: 22,
  avatarGap: 8,
  insetX: 14,
  insetY: 11,
  widthFraction: 0.92,
  ownWidthFraction: 0.82,
} as const;

export const buzzTypography = {
  message: { fontSize: 16, lineHeight: 23, letterSpacing: 0 },
  author: { fontSize: 14.5, lineHeight: 18, fontWeight: '600' as const },
  timestamp: { fontSize: 12.5, lineHeight: 16, fontVariant: ['tabular-nums'] as ('tabular-nums')[] },
  channelTitle: { fontSize: 16, lineHeight: 22, letterSpacing: -0.2, fontWeight: '600' as const },
  filter: { fontSize: 14.5, lineHeight: 20, fontWeight: '500' as const },
  largeTitle: { fontSize: 28, lineHeight: 34, fontWeight: '700' as const, letterSpacing: -0.5 },
  title: { fontSize: 20, lineHeight: 26, fontWeight: '600' as const, letterSpacing: -0.25 },
  titleSmall: { fontSize: 15, lineHeight: 20, fontWeight: '600' as const },
  sectionLabel: { fontSize: 12, lineHeight: 16, fontWeight: '600' as const, letterSpacing: 0.4 },
  body: { fontSize: 15, lineHeight: 22, fontWeight: '400' as const },
  bodySmall: { fontSize: 13.5, lineHeight: 19, fontWeight: '400' as const },
  label: { fontSize: 13, lineHeight: 18, fontWeight: '600' as const },
  caption: { fontSize: 12, lineHeight: 16, fontWeight: '500' as const },
  micro: { fontSize: 11, lineHeight: 14, fontWeight: '600' as const, fontVariant: ['tabular-nums'] as ('tabular-nums')[] },
} as const;

/**
 * Exact Buzz agent squircle SVG path in a 0..100 coordinate box
 * (matches _agentSquirclePath in references/buzz/mobile/lib/shared/widgets/avatar_shape.dart).
 */
export const BUZZ_AGENT_SQUIRCLE_SVG_PATH =
  'M 50 0 C 93 0 100 7 100 50 C 100 93 93 100 50 100 C 7 100 0 93 0 50 C 0 7 7 0 50 0 Z';

export function getBuzzColors(mode: ThemeMode): BuzzColorScheme {
  return mode === 'dark' ? darkColorScheme : lightColorScheme;
}

export function getBuzzAccent(accentId: string, mode: ThemeMode): { fill: string; foreground: string } {
  const match =
    buzzAccentChoices.find((c) => c.id === accentId || c.name.toLowerCase() === accentId.toLowerCase()) ??
    buzzAccentChoices[0];
  return mode === 'dark'
    ? { fill: match.dark, foreground: match.onDark }
    : { fill: match.light, foreground: match.onLight };
}
