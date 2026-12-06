import { useAudioPlayer, useAudioPlayerStatus } from 'expo-audio';
import { Ionicons } from '@expo/vector-icons';
import { ActivityIndicator, Pressable, Text } from 'react-native';
import { useEffect, useRef, useState } from 'react';
import { resolveCachedAttachmentUri } from '../services/attachments';

export function formatMediaDuration(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(totalSeconds) ? totalSeconds : 0));
  return `${Math.floor(safe / 60)}:${String(safe % 60).padStart(2, '0')}`;
}

export function VoiceMessage({
  attachmentId,
  name,
  url,
  durationMs,
  server,
  token,
  color,
}: {
  attachmentId?: string;
  name?: string;
  url: string;
  durationMs?: number;
  server: string;
  token: string | null;
  color: string;
}) {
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

  async function toggle() {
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
  }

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
        loading ? '正在加载语音消息' : status.playing ? '暂停语音消息' : '播放语音消息'
      }
      onPress={() => void toggle()}
      style={{
        minWidth: 130,
        minHeight: 36,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
      }}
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
      <Text style={{ fontSize: 16, color }}>
        {failed ? '加载失败，点此重试' : '语音消息'}
      </Text>
      {!failed && (
        <Text style={{ fontSize: 13, color }}>
          {formatMediaDuration(displaySeconds)}
        </Text>
      )}
    </Pressable>
  );
}
