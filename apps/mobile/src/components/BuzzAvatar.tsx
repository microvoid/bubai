import { BUZZ_AGENT_SQUIRCLE_SVG_PATH } from '@buzz-botmux/design-tokens';
import React, { useId, useState } from 'react';
import { Image, StyleSheet, Text, View } from 'react-native';
import Svg, { ClipPath, Defs, ForeignObject, Image as SvgImage, Path } from 'react-native-svg';
import { useMediaCredentials } from '../store/BubaiProvider';
import { avatarSource } from '../services/avatarSource';
import { useBuzzTheme } from '../theme/ThemeProvider';

interface BuzzAvatarProps {
  name: string;
  uri?: string | null;
  size?: number;
  isAgent?: boolean;
  status?: 'online' | 'offline';
  ringColor?: string;
  backgroundColor?: string;
}

/**
 * Buzz-faithful Avatar:
 * - Agents use the exact Buzz squircle Bezier clip (`BUZZ_AGENT_SQUIRCLE_SVG_PATH`).
 * - Humans use a crisp circle.
 * - Optional status badge cut out at the bottom-right corner.
 */
export function BuzzAvatar({
  name,
  uri,
  size = 44,
  isAgent = false,
  status,
  ringColor,
  backgroundColor,
}: BuzzAvatarProps) {
  const { colors } = useBuzzTheme();
  const { serverUrl, authToken } = useMediaCredentials();
  const source = avatarSource(uri, serverUrl, authToken);
  const [loaded, setLoaded] = useState<string>();
  const onLoad = () => setLoaded(source?.uri);
  const showInitial = !source || loaded !== source.uri;
  const clipId = useId().replace(/:/g, '');
  const initial = Array.from(name.trim())[0]?.toUpperCase() || '?';
  const dotSize = Math.max(10, Math.round(size * 0.27));
  const dotBorder = Math.max(2, Math.round(size * 0.055));
  const bg = backgroundColor ?? colors.surfaceContainerHigh;
  const fg = colors.onSurface;

  return (
    <View style={{ width: size, height: size }}>
      {isAgent ? (
        <View style={{ width: size, height: size, alignItems: 'center', justifyContent: 'center' }}>
          <Svg width={size} height={size} viewBox="0 0 100 100">
            <Defs>
              <ClipPath id={clipId}>
                <Path d={BUZZ_AGENT_SQUIRCLE_SVG_PATH} />
              </ClipPath>
            </Defs>
            <Path d={BUZZ_AGENT_SQUIRCLE_SVG_PATH} fill={bg} />
            {source && (source.headers ? (
              <ForeignObject width={100} height={100} clipPath={`url(#${clipId})`}>
                <Image source={source} onLoad={onLoad} onError={() => setLoaded(undefined)}
                  style={{ width: 100, height: 100 }} resizeMode="cover" />
              </ForeignObject>
            ) : (
              <SvgImage href={source} x={0} y={0} width={100} height={100}
                preserveAspectRatio="xMidYMid slice" clipPath={`url(#${clipId})`} onLoad={onLoad} />
            ))}
          </Svg>
          {showInitial && (
            <View style={StyleSheet.absoluteFill} pointerEvents="none">
              <View style={styles.initialCenter}>
                <Text
                  style={{
                    color: fg,
                    fontSize: Math.round(size * 0.42),
                    fontWeight: '600',
                  }}
                >
                  {initial}
                </Text>
              </View>
            </View>
          )}
        </View>
      ) : (
        <View
          style={{
            width: size,
            height: size,
            borderRadius: size / 2,
            backgroundColor: bg,
            overflow: 'hidden',
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          {source && <Image source={source} onLoad={onLoad} onError={() => setLoaded(undefined)}
            style={[StyleSheet.absoluteFill, { width: size, height: size }]} resizeMode="cover" />}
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
        </View>
      )}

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
}

const styles = StyleSheet.create({
  initialCenter: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
