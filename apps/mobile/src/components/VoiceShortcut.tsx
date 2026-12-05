import React, { useRef, useState } from 'react';
import { Alert, Pressable, StyleSheet, Text, View } from 'react-native';
import { ScrollView } from 'react-native-gesture-handler';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { buzzRadii, buzzTypography } from '@buzz-botmux/design-tokens';
import {
  RecordingPresets,
  useAudioRecorder,
  getRecordingPermissionsAsync,
  requestRecordingPermissionsAsync,
  setAudioModeAsync,
} from 'expo-audio';
import { deleteAsync } from 'expo-file-system';
import { useRouter } from 'expo-router';
import { useBubai } from '@/store/BubaiProvider';
import { useBuzzTheme } from '@/theme/ThemeProvider';
import { BuzzBottomSheet, useSheetScrollOffset } from './BuzzBottomSheet';
import { useToast } from './CopyFeedback';
import { NavigationGlass } from './NavigationGlass';

export function useVoiceShortcut(diameter: number) {
  const { colors, mode } = useBuzzTheme();
  const toast = useToast();
  const { participants, client, currentUserId, sendWsMessage } = useBubai();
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
  const agents = participants.filter(
    (person) => person.role === 'agent' && !person.archived,
  );
  async function perform(action: () => Promise<void>, errorTitle = '语音消息失败') {
    if (busy.current) return;
    busy.current = true;
    try {
      await action();
    } catch (error) {
      toast(`${errorTitle}：${error instanceof Error ? error.message : String(error)}`, 'error');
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
      Alert.alert('无法录音', '请在系统设置中允许使用麦克风。');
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
      name: '语音.m4a',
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
      <Pressable
        key={label}
        accessible
        accessibilityRole="button"
        accessibilityLabel={label}
        onPress={() => {
          void Haptics.selectionAsync().catch(() => {});
          action();
        }}
        style={({ pressed }) => [
          {
            minHeight: 50,
            paddingHorizontal: 16,
            flexDirection: 'row',
            alignItems: 'center',
            gap: 12,
            borderTopWidth: options?.index ? StyleSheet.hairlineWidth : 0,
            borderTopColor: colors.outline,
            backgroundColor: pressed ? colors.surfaceContainerHigh : 'transparent',
          },
        ]}
      >
        {options?.icon && (
          <Ionicons
            name={options.icon}
            size={19}
            color={options.accent ? colors.primary : colors.onSurface}
          />
        )}
        <Text
          style={[
            buzzTypography.titleSmall,
            { color: options?.accent ? colors.primary : colors.onSurface },
          ]}
        >
          {label}
        </Text>
      </Pressable>
    );
  }
  const button = (
    <NavigationGlass appearance={mode} fallbackColor={colors.surfaceContainerLow}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="智能体语音"
        accessibilityHint="轻点选择智能体，长按录音，松开后选择接收者"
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
      backdropLabel="关闭语音菜单"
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
          {agent?.name ?? '给智能体发语音'}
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
                当前社区暂无智能体
              </Text>
            ))}
          {agent &&
            row(
              clip ? '发送语音' : recording ? '结束录音' : '开始录音',
              () =>
                void perform(
                  clip
                    ? send
                    : recording
                      ? async () => setClip(await stop())
                      : start,
                  clip ? '发送语音失败' : '录音操作失败',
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
          accessibilityLabel="取消"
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
          <Text style={[buzzTypography.titleSmall, { color: colors.onSurfaceVariant }]}>取消</Text>
        </Pressable>
      </ScrollView>
    </BuzzBottomSheet>
  );
  return { button, sheet };
}
