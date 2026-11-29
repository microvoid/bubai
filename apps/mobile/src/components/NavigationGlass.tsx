import React from 'react';
import { View, type ViewProps } from 'react-native';

type Props = ViewProps & {
  grouped?: boolean;
  menuOpen?: boolean;
  appearance?: 'light' | 'dark';
  fallbackColor?: string;
};

export function NavigationGlass({ grouped, menuOpen, appearance, fallbackColor, style, ...props }: Props) {
  return <View {...props} style={[!grouped && { backgroundColor: fallbackColor, borderRadius: 32, overflow: 'hidden' }, style]} />;
}
