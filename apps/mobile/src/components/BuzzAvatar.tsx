import { Image } from 'expo-image';
import React, { useCallback, useMemo, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { useMediaCredentials } from '../store/BubaiProvider';
import { avatarSource } from '../services/avatarSource';
import { useBuzzTheme } from '../theme/ThemeProvider';

export interface BuzzAvatarProps {
  name: string;
  uri?: string | null;
  size?: number;
  isAgent?: boolean;
  status?: 'online' | 'offline';
  ringColor?: string;
  backgroundColor?: string;
  accessibilityLabel?: string;
}

/**
 * Buzz-faithful Avatar:
 * - Agents use native GPU-accelerated continuous squircle corners (`borderCurve: 'continuous'`).
 * - Humans use a crisp circle.
 * - Images are rendered with `expo-image` (`memory-disk` cache + recyclingKey).
 * - Optional status badge cut out at the bottom-right corner.
 */
export const BuzzAvatar = React.memo(function BuzzAvatar({
  name,
  uri,
  size = 44,
  isAgent = false,
  status,
  ringColor,
  backgroundColor,
  accessibilityLabel,
}: BuzzAvatarProps) {
  const { colors } = useBuzzTheme();
  const { serverUrl, authToken } = useMediaCredentials();
  const source = useMemo(
    () => avatarSource(uri, serverUrl, authToken),
    [uri, serverUrl, authToken],
  );
  const [loadedUri, setLoadedUri] = useState<string | undefined>(undefined);
  const sourceUri = source?.uri;
  const handleLoad = useCallback(() => {
    if (sourceUri) setLoadedUri(sourceUri);
  }, [sourceUri]);
  const handleError = useCallback(() => {
    setLoadedUri(undefined);
  }, []);

  const showInitial = !sourceUri || loadedUri !== sourceUri;
  const initial = Array.from(name.trim())[0]?.toUpperCase() || '?';
  const dotSize = Math.max(10, Math.round(size * 0.27));
  const dotBorder = Math.max(2, Math.round(size * 0.055));
  const bg = backgroundColor ?? colors.surfaceContainerHigh;
  const fg = colors.onSurface;
  const radius = isAgent ? Math.round(size * 0.28) : size / 2;

  const isAccessibleImage = Boolean(accessibilityLabel);

  return (
    <View
      accessible={isAccessibleImage}
      accessibilityRole={isAccessibleImage ? 'image' : undefined}
      accessibilityLabel={accessibilityLabel}
      accessibilityElementsHidden={!isAccessibleImage}
      importantForAccessibility={isAccessibleImage ? 'yes' : 'no-hide-descendants'}
      style={{ width: size, height: size }}
    >
      <View
        style={[
          styles.frame,
          {
            width: size,
            height: size,
            borderRadius: radius,
            borderCurve: isAgent ? 'continuous' : undefined,
            backgroundColor: bg,
          },
        ]}
      >
        {showInitial && (
          <Text
            style={{
              color: fg,
              fontSize: Math.round(size * 0.42),
              fontWeight: '600',
            }}
          >
            {initial}
          </Text>
        )}
        {source && (
          <Image
            source={source}
            cachePolicy="memory-disk"
            recyclingKey={source.uri}
            contentFit="cover"
            transition={100}
            onLoad={handleLoad}
            onError={handleError}
            style={[StyleSheet.absoluteFill, { width: size, height: size }]}
          />
        )}
      </View>

      {status && (
        <View
          style={{
            position: 'absolute',
            right: -1,
            bottom: -1,
            width: dotSize,
            height: dotSize,
            borderRadius: dotSize / 2,
            backgroundColor: status === 'online' ? colors.success : colors.onSurfaceVariant,
            borderWidth: dotBorder,
            borderColor: ringColor ?? colors.surface,
          }}
        />
      )}
    </View>
  );
});

const styles = StyleSheet.create({
  frame: {
    overflow: 'hidden',
    alignItems: 'center',
    justifyContent: 'center',
  },
});
