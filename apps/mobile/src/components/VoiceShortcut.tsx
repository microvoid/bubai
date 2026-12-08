import React, { memo, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Alert, Pressable, StyleSheet, Text, View } from 'react-native';
import { ScrollView } from 'react-native-gesture-handler';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { buzzRadii, buzzTypography } from '@bubai/design-tokens';
import {
  RecordingPresets,
  useAudioRecorder,
  getRecordingPermissionsAsync,
  requestRecordingPermissionsAsync,
  setAudioModeAsync,
} from 'expo-audio';
import { deleteAsync } from 'expo-file-system';
import { useRouter } from 'expo-router';
import {
  useBubaiActions,
  useBubaiAuth,
  useBubaiParticipants,
} from '@/store/BubaiProvider';
import { useBuzzTheme } from '@/theme/ThemeProvider';
import { BuzzBottomSheet, useSheetScrollOffset } from './BuzzBottomSheet';
import { useToast } from './CopyFeedback';
import { NavigationGlass } from './NavigationGlass';

const VoiceShortcutRow = memo(function VoiceShortcutRow({
  label,
  onPress,
  icon,
  index,
  accent,
}: {
  label: string;
  onPress: () => void;
  icon?: React.ComponentProps<typeof Ionicons>['name'];
  index?: number;
  accent?: boolean;
}) {
  const { colors } = useBuzzTheme();
  return (
    <Pressable
      accessible
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={() => {
        void Haptics.selectionAsync().catch(() => {});
        onPress();
      }}
      style={({ pressed }) => [
        {
          minHeight: 50,
          paddingHorizontal: 16,
          flexDirection: 'row',
          alignItems: 'center',
          gap: 12,
          borderTopWidth: index ? StyleSheet.hairlineWidth : 0,
          borderTopColor: colors.outline,
          backgroundColor: pressed ? colors.surfaceContainerHigh : 'transparent',
        },
      ]}
    >
      {icon && (
        <Ionicons
          name={icon}
          size={19}
          color={accent ? colors.primary : colors.onSurface}
        />
      )}
      <Text
        style={[
          buzzTypography.titleSmall,
          { color: accent ? colors.primary : colors.onSurface },
        ]}
      >
        {label}
      </Text>
    </Pressable>
  );
});

export function useVoiceShortcut(diameter: number) {
  const { t } = useTranslation();
  const { colors, mode } = useBuzzTheme();
  const toast = useToast();
  const participants = useBubaiParticipants();
  const { currentUserId } = useBubaiAuth();
  const { client, sendWsMessage } = useBubaiActions();
  const router = useRouter();
  const recorder = useAudioRecorder(RecordingPresets.HIGH_QUALITY);
  const [open, setOpen] = useState(false);
  const [agent, setAgent] = useState<(typeof participants)[number]>();
  const [recording, setRecording] = useState(false);
  const [clip, setClip] = useState<string>();
  const busy = useRef(false);
  const held = useRef(false);
  const longRecording = useRef(false);
  const messageId = useRef('');
  const agents = useMemo(
    () => participants.filter((person) => person.role === 'agent' && !person.archived),
    [participants],
  );
  async function perform(action: () => Promise<void>, errorTitle?: string) {
    if (busy.current) return;
    busy.current = true;
    const resolvedErrorTitle = errorTitle ?? t('chat:voice.failed', 'Voice message failed');
    try {
      await action();
    } catch (error) {
      toast(
        t('chat:voice.errorWithReason', {
          defaultValue: '{title}: {error}',
          title: resolvedErrorTitle,
          error: error instanceof Error ? error.message : String(error),
        }),
        'error',
      );
    } finally {
      busy.current = false;
    }
  }
  async function stop() {
    try {
      await recorder.stop();
    } finally {
      setRecording(false);
      await setAudioModeAsync({ allowsRecording: false });
    }
    return recorder.uri ?? undefined;
  }
  async function close() {
    const uri = recording ? await stop() : clip;
    setOpen(false);
    setAgent(undefined);
    setClip(undefined);
    if (uri) await deleteAsync(uri, { idempotent: true });
  }
  async function start() {
    if (!(await requestRecordingPermissionsAsync()).granted) {
      Alert.alert(
        t('chat:voice.cannotRecordTitle', 'Cannot record audio'),
        t('chat:voice.microphonePermissionMessage', 'Please allow microphone access in system settings.'),
      );
      return;
    }
    await setAudioModeAsync({ allowsRecording: true, playsInSilentMode: true });
    try {
      await recorder.prepareToRecordAsync();
      recorder.record();
      messageId.current = globalThis.expo.uuidv4();
      setRecording(true);
    } catch (error) {
      await setAudioModeAsync({ allowsRecording: false });
      throw error;
    }
  }
  async function finishHold() {
    longRecording.current = false;
    try {
      setClip(await stop());
    } finally {
      setOpen(true);
    }
  }
  async function recordWhileHeld() {
    if (!agents.length || !(await getRecordingPermissionsAsync()).granted) {
      setOpen(true);
      return;
    }
    if (!held.current) return;
    await start();
    longRecording.current = true;
    if (!held.current) await finishHold();
  }
  async function send() {
    if (!clip || !client || !agent) return;
    const { channel } = await client.openDm({
      userId: currentUserId,
      targetId: agent.id,
      targetRole: 'agent',
      targetName: agent.name,
    });
    const data = new FormData();
    data.append('channelId', channel.id);
    data.append('file', {
      uri: clip,
      type: 'audio/mp4',
      name: 'voice.m4a',
    } as unknown as Blob);
    const attachment = await client.uploadFile(data);
    await sendWsMessage({
      channelId: channel.id,
      messageId: messageId.current,
      content: '',
      attachments: [attachment],
    });
    await close();
    router.push({ pathname: '/channel/[id]', params: { id: channel.id } });
  }
  function row(
    label: string,
    action: () => void,
    options?: { icon?: React.ComponentProps<typeof Ionicons>['name']; index?: number; accent?: boolean },
  ) {
    return (
      <VoiceShortcutRow
        key={label}
        label={label}
        onPress={action}
        icon={options?.icon}
        index={options?.index}
        accent={options?.accent}
      />
    );
  }
  const button = (
    <NavigationGlass appearance={mode} fallbackColor={colors.surfaceContainerLow}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t('chat:voice.agentVoiceLabel', 'Voice to agent')}
        accessibilityHint={t(
          'chat:voice.agentVoiceHint',
          'Tap to choose an agent, hold to record, release to choose recipient',
        )}
        onPressIn={() => {
          held.current = true;
        }}
        onLongPress={() => void perform(recordWhileHeld)}
        onPressOut={() => {
          held.current = false;
          if (longRecording.current && !busy.current) void perform(finishHold);
        }}
        onPress={() => setOpen(true)}
        style={{
          width: diameter,
          height: diameter,
          alignItems: 'center',
          justifyContent: 'center',
        }}
      >
        <Ionicons
          name={recording ? 'mic' : 'mic-outline'}
          size={24}
          color={recording ? colors.error : colors.onSurface}
        />
      </Pressable>
    </NavigationGlass>
  );
  const sheetScroll = useSheetScrollOffset();
  const sheet = (
    <BuzzBottomSheet
      visible={open}
      onClose={() => void perform(close)}
      backdropLabel={t('chat:voice.closeMenu', 'Close voice menu')}
      scrollOffsetRef={sheetScroll.scrollOffsetRef}
      scrollAtTop={sheetScroll.atTop}
      bottomPadding={16}
    >
      <ScrollView
        accessible={false}
        onScroll={sheetScroll.onScroll}
        scrollEventThrottle={sheetScroll.scrollEventThrottle}
        style={{ flexGrow: 0, maxHeight: '100%' }}
        contentContainerStyle={{ paddingHorizontal: 16, paddingTop: 4, paddingBottom: 12, gap: 12 }}
      >
        <Text
          testID="voice-sheet-title"
          accessibilityRole="header"
          style={{
            fontSize: 17,
            fontWeight: '600',
            color: colors.onSurface,
            paddingHorizontal: 4,
          }}
        >
          {agent?.name ?? t('chat:voice.sendToAgentTitle', 'Send voice to agent')}
        </Text>
        <View
          style={{
            borderRadius: buzzRadii.card,
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: colors.outline,
            backgroundColor: colors.surfaceContainerLow,
            overflow: 'hidden',
          }}
        >
          {!agent &&
            (agents.length ? (
              agents.map((person, index) =>
                row(person.name, () => setAgent(person), { icon: 'sparkles-outline', index }),
              )
            ) : (
              <Text style={{ color: colors.onSurfaceVariant, padding: 16 }}>
                {t('agents:emptyInWorkspace', 'No agents in this workspace yet')}
              </Text>
            ))}
          {agent &&
            row(
              clip
                ? t('chat:voice.sendVoice', 'Send voice')
                : recording
                  ? t('chat:voice.stopRecording', 'Stop recording')
                  : t('chat:voice.startRecording', 'Start recording'),
              () =>
                void perform(
                  clip
                    ? send
                    : recording
                      ? async () => setClip(await stop())
                      : start,
                  clip
                    ? t('chat:voice.sendFailed', 'Failed to send voice')
                    : t('chat:voice.recordFailed', 'Recording failed'),
                ),
              {
                icon: clip ? 'send-outline' : recording ? 'stop-circle-outline' : 'mic-outline',
                accent: true,
              },
            )}
        </View>
        <Pressable
          accessible
          accessibilityRole="button"
          accessibilityLabel={t('common:actions.cancel')}
          onPress={() => {
            void Haptics.selectionAsync().catch(() => {});
            void perform(close);
          }}
          style={({ pressed }) => ({
            minHeight: 48,
            borderRadius: buzzRadii.card,
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: colors.outline,
            backgroundColor: pressed ? colors.surfaceContainerHigh : colors.surfaceContainerLow,
            alignItems: 'center',
            justifyContent: 'center',
          })}
        >
          <Text style={[buzzTypography.titleSmall, { color: colors.onSurfaceVariant }]}>
            {t('common:actions.cancel')}
          </Text>
        </Pressable>
      </ScrollView>
    </BuzzBottomSheet>
  );
  return { button, sheet };
}
