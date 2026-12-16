import { useAudioPlayer, useAudioPlayerStatus } from 'expo-audio';
import { Ionicons } from '@expo/vector-icons';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ActivityIndicator, Pressable, StyleSheet, Text } from 'react-native';
import { resolveCachedAttachmentUri } from '../services/attachments';

export function formatMediaDuration(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(totalSeconds) ? totalSeconds : 0));
  return `${Math.floor(safe / 60)}:${String(safe % 60).padStart(2, '0')}`;
}

export interface VoiceMessageProps {
  attachmentId?: string;
  name?: string;
  url: string;
  durationMs?: number;
  server: string;
  token: string | null;
  color: string;
}

export const VoiceMessage = React.memo(function VoiceMessage({
  attachmentId,
  name,
  url,
  durationMs,
  server,
  token,
  color,
}: VoiceMessageProps) {
  const { t } = useTranslation();
  const player = useAudioPlayer(null);
  const status = useAudioPlayerStatus(player);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const loadedUriRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  const sourceKey = `${server}\0${attachmentId ?? url}`;
  const sourceKeyRef = useRef(sourceKey);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (sourceKeyRef.current !== sourceKey) {
      sourceKeyRef.current = sourceKey;
      loadedUriRef.current = null;
      setFailed(false);
    }
  }, [sourceKey]);

  const toggle = useCallback(async () => {
    if (loading) return;
    if (status.playing) {
      player.pause();
      return;
    }
    if (!loadedUriRef.current) {
      setLoading(true);
      setFailed(false);
      const activeKey = sourceKey;
      try {
        const localUri = await resolveCachedAttachmentUri(
          server,
          { id: attachmentId || url, url, name },
          token,
        );
        if (!mountedRef.current || sourceKeyRef.current !== activeKey) return;
        player.replace({ uri: localUri });
        loadedUriRef.current = localUri;
        player.play();
      } catch {
        if (mountedRef.current && sourceKeyRef.current === activeKey) {
          setFailed(true);
        }
      } finally {
        if (mountedRef.current && sourceKeyRef.current === activeKey) {
          setLoading(false);
        }
      }
      return;
    }
    if (
      status.didJustFinish ||
      (status.duration > 0 && status.currentTime >= status.duration)
    ) {
      await player.seekTo(0);
    }
    player.play();
  }, [
    attachmentId,
    loading,
    name,
    player,
    server,
    sourceKey,
    status.currentTime,
    status.didJustFinish,
    status.duration,
    status.playing,
    token,
    url,
  ]);

  const handlePress = useCallback(() => {
    void toggle();
  }, [toggle]);

  const fallbackSeconds = durationMs && durationMs > 0 ? durationMs / 1000 : 0;
  const displaySeconds = status.playing
    ? status.currentTime
    : status.duration > 0
      ? status.duration
      : fallbackSeconds;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={
        loading
          ? t('chat:voice.loading', 'Loading voice message')
          : status.playing
            ? t('chat:voice.pause', 'Pause voice message')
            : t('chat:voice.play', 'Play voice message')
      }
      onPress={handlePress}
      style={styles.button}
    >
      {loading ? (
        <ActivityIndicator size="small" color={color} />
      ) : (
        <Ionicons
          name={failed ? 'refresh' : status.playing ? 'pause' : 'play'}
          color={color}
          size={20}
        />
      )}
      <Text style={[styles.label, { color }]}>
        {failed
          ? t('chat:voice.loadFailedRetry', 'Failed to load, tap to retry')
          : t('chat:voice.label', 'Voice message')}
      </Text>
      {!failed && (
        <Text style={[styles.duration, { color }]}>
          {formatMediaDuration(displaySeconds)}
        </Text>
      )}
    </Pressable>
  );
});

const styles = StyleSheet.create({
  button: {
    minWidth: 130,
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  label: {
    fontSize: 16,
  },
  duration: {
    fontSize: 13,
    fontVariant: ['tabular-nums'],
  },
});
