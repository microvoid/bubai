import React from 'react';
import { View, type ViewProps } from 'react-native';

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

export function NavigationGlass({
  grouped,
  menuOpen,
  appearance,
  fallbackColor,
  cornerRadius,
  spacing,
  interactive,
  tintColor,
  style,
  ...props
}: NavigationGlassProps) {
  const resolvedCornerRadius = cornerRadius && cornerRadius > 0 ? cornerRadius : 32;
  return (
    <View
      {...props}
      style={[
        !grouped && {
          backgroundColor: fallbackColor,
          borderRadius: resolvedCornerRadius,
          borderCurve: 'continuous',
          overflow: 'hidden',
        },
        style,
      ]}
    />
  );
}
