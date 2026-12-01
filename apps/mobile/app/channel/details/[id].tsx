import React, { useCallback, useState } from 'react';
import { ActivityIndicator, View } from 'react-native';
import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import type { ChannelMemberRow, ChatMessage } from '@buzz-botmux/chat-client';
import { ChannelSettings } from '@/components/ChannelSettings';
import { useToast } from '@/components/CopyFeedback';
import { ConversationBack } from '@/components/ConversationHeader';
import { useBubai } from '@/store/BubaiProvider';
import { useBuzzTheme } from '@/theme/ThemeProvider';

export default function ChannelDetailsScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { client, channels, participants, currentUserId, subscribeWsEvents } = useBubai();
  const { colors } = useBuzzTheme();
  const toast = useToast();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const channel = channels.find((item) => item.id === id);
  const keys = channel?.dmKey?.split('|') ?? [];
  const peer =
    channel?.kind === 'dm' && keys.length <= 2
      ? participants.find(
          (p) => p.id !== currentUserId && keys.includes((p.role === 'agent' ? 'a:' : 'u:') + p.id),
        )
      : undefined;
  const [members, setMembers] = useState<ChannelMemberRow[]>([]);
  const [owner, setOwner] = useState<string>();
  const [pins, setPins] = useState<ChatMessage[]>([]);
  useFocusEffect(
    useCallback(() => {
      if (!client || !id) return;
      let mounted = true;
      let membersUpdated = false;
      let pinsUpdated = false;
      const stop = subscribeWsEvents((event) => {
        if (event.type === 'channel.members.updated' && event.payload.channelId === id) {
          membersUpdated = true;
          setMembers(event.payload.members);
          setOwner(event.payload.ownerId);
        } else if (event.type === 'pins.updated' && event.payload.channelId === id) {
          pinsUpdated = true;
          setPins(event.payload.pins ?? []);
        }
      });
      void Promise.all([
        client.getChannelMembers(id).then((result) => {
          if (mounted && !membersUpdated) {
            setMembers(result.members);
            setOwner(result.ownerId);
          }
        }),
        client.getPins(id).then((result) => {
          if (mounted && !pinsUpdated) setPins(result.pins);
        }),
      ]).catch((error) => {
        if (mounted) toast(`加载频道详情失败：${error instanceof Error ? error.message : String(error)}`);
      });
      return () => {
        mounted = false;
        stop();
      };
    }, [id, client, subscribeWsEvents, toast]),
  );
  const close = () => {
    if (router.canGoBack()) router.back();
    else router.replace('/(tabs)');
  };
  if (!channel)
    return (
      <View style={{ flex: 1, paddingTop: insets.top, backgroundColor: colors.surface }}>
        <ConversationBack onPress={close} />
        <ActivityIndicator color={colors.onSurface} />
      </View>
    );
  return (
    <ChannelSettings
      channel={channel}
      peer={peer}
      members={members}
      ownerId={owner}
      setMembers={setMembers}
      pins={pins}
      close={close}
      leave={() => router.dismissTo('/(tabs)')}
      openAgent={(p) => router.push({ pathname: '/agent/[id]', params: { id: p.id, channelId: id } })}
      openActivity={(p) =>
        router.push(`/agent/activity/${encodeURIComponent(p.id)}?channelId=${encodeURIComponent(id)}`)
      }
    />
  );
}
