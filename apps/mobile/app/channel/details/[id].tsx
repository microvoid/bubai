import type {
  ChannelMemberRow,
  ChatMessage,
  Participant,
} from '@bubai/chat-client';
import { Stack, useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import React, { memo, useCallback, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ActivityIndicator, StyleSheet, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { ChannelSettings } from '@/components/ChannelSettings';
import { useToast } from '@/components/CopyFeedback';
import {
  SecondaryHeader,
  useSecondaryTokens,
} from '@/components/SecondarySurface';
import {
  useBubaiActions,
  useBubaiAuth,
  useBubaiChannel,
  useBubaiParticipantMap,
} from '@/store/BubaiProvider';

const ChannelDetailsScreen = memo(function ChannelDetailsScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const channel = useBubaiChannel(id);
  const participantMap = useBubaiParticipantMap();
  const { currentUserId } = useBubaiAuth();
  const { client, subscribeWsEvents } = useBubaiActions();
  const tokens = useSecondaryTokens();
  const toast = useToast();
  const router = useRouter();
  const { t } = useTranslation();

  const peer = useMemo(() => {
    if (channel?.kind !== 'dm' || !channel.dmKey) return undefined;
    const keys = channel.dmKey.split('|');
    if (keys.length > 2) return undefined;
    for (const entry of keys) {
      const expectedRole = entry.startsWith('a:')
        ? 'agent'
        : entry.startsWith('u:')
          ? 'human'
          : null;
      if (!expectedRole) continue;
      const rawId = entry.slice(2);
      if (!rawId || rawId === currentUserId) continue;
      const candidate = participantMap.get(rawId);
      if (candidate && candidate.role === expectedRole) return candidate;
    }
    return undefined;
  }, [channel?.dmKey, channel?.kind, currentUserId, participantMap]);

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
        if (
          event.type === 'channel.members.updated' &&
          event.payload.channelId === id
        ) {
          membersUpdated = true;
          setMembers(event.payload.members);
          setOwner(event.payload.ownerId);
        } else if (
          event.type === 'pins.updated' &&
          event.payload.channelId === id
        ) {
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
        if (mounted) {
          toast(
            t('chat:channel.detailsLoadFailed', {
              defaultValue: 'Failed to load channel details: {reason}',
              reason: error instanceof Error ? error.message : String(error),
            }),
          );
        }
      });
      return () => {
        mounted = false;
        stop();
      };
    }, [id, client, subscribeWsEvents, t, toast]),
  );

  const close = useCallback(() => {
    if (router.canGoBack()) router.back();
    else router.replace('/(tabs)');
  }, [router]);

  const leave = useCallback(() => {
    router.dismissTo('/(tabs)');
  }, [router]);

  const openAgent = useCallback(
    (p: Participant) => {
      router.push({
        pathname: '/agent/[id]',
        params: { id: p.id, channelId: id },
      });
    },
    [id, router],
  );

  const openActivity = useCallback(
    (p: Participant) => {
      router.push(
        `/agent/activity/${encodeURIComponent(p.id)}?channelId=${encodeURIComponent(id)}`,
      );
    },
    [id, router],
  );

  const rootStyle = useMemo(
    () => ({ backgroundColor: tokens.pageBg }),
    [tokens.pageBg],
  );

  if (!channel) {
    return (
      <SafeAreaView style={[styles.root, rootStyle]} edges={['top', 'bottom']}>
        <Stack.Screen options={{ headerShown: false }} />
        <SecondaryHeader
          variant="back"
          title={t('chat:channel.detailsTitle', 'Channel details')}
          leftLabel={t('chat:channel.closeDetails', 'Close channel details')}
          onLeftPress={close}
        />
        <View style={styles.loaderWrap}>
          <ActivityIndicator color={tokens.inkSecondary} />
        </View>
      </SafeAreaView>
    );
  }

  return (
    <>
      <Stack.Screen options={{ headerShown: false }} />
      <ChannelSettings
        channel={channel}
        peer={peer}
        members={members}
        ownerId={owner}
        setMembers={setMembers}
        pins={pins}
        close={close}
        leave={leave}
        openAgent={openAgent}
        openActivity={openActivity}
      />
    </>
  );
});

export default ChannelDetailsScreen;

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  loaderWrap: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
