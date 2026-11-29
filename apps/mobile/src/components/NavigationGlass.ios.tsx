import { requireNativeView } from 'expo';
import type { ViewProps } from 'react-native';

export const NavigationGlass = requireNativeView<ViewProps & {
  grouped?: boolean;
  menuOpen?: boolean;
  appearance?: 'light' | 'dark';
  fallbackColor?: string;
}>('BuzzGlass');
