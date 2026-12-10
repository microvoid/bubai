import { requireNativeView } from 'expo';
import type { ViewProps } from 'react-native';

export type NavigationGlassProps = ViewProps & {
  grouped?: boolean;
  menuOpen?: boolean;
  appearance?: 'light' | 'dark';
  fallbackColor?: string;
  cornerRadius?: number;
  spacing?: number;
  interactive?: boolean;
  tintColor?: string;
};

export const NavigationGlass = requireNativeView<NavigationGlassProps>('BuzzGlass');
