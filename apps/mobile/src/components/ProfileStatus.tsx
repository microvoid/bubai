import type { ProfileStatus } from '@buzz-botmux/chat-client';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { ScrollView } from 'react-native-gesture-handler';
import { useBuzzTheme } from '@/theme/ThemeProvider';
import { useBubai } from '@/store/BubaiProvider';
import { BuzzBottomSheet, useSheetScrollOffset } from './BuzzBottomSheet';
import { useToast } from './CopyFeedback';
import { CreationChoice } from './CreationChoice';
import { LocalDateTimeField } from './LocalDateTimeField';

const presets = [['🗣️', '开会中'], ['🚌', '通勤中'], ['🤒', '病假中'], ['🏖️', '度假中'], ['🏠', '远程办公']] as const;
const durations = [
  { value: '1', label: '1 小时' }, { value: '8', label: '8 小时' }, { value: '24', label: '1 天' },
  { value: '168', label: '1 周' }, { value: 'custom', label: '自定义' },
] as const;

function useVisibleStatus(status: ProfileStatus | null | undefined) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!status || status.expiresAt <= now) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.min(2147483646, Math.max(1, status.expiresAt - Date.now())));
    return () => clearTimeout(timer);
  }, [status, now]);
  return status && status.expiresAt > Date.now() ? status : null;
}

export function ProfileStatusLabel({ status }: { status?: ProfileStatus }) {
  const { colors } = useBuzzTheme();
  const active = useVisibleStatus(status);
  return active && <Text numberOfLines={1} style={{ color: colors.onSurfaceVariant }}>{[active.emoji, active.text].filter(Boolean).join(' ')}</Text>;
}

export function OwnProfileStatus({ participantStatus }: { participantStatus?: ProfileStatus }) {
  const { client, serverUrl, currentUserId, authToken } = useBubai();
  const { colors } = useBuzzTheme();
  const toast = useToast();
  const [editor, setEditor] = useState<{ initial: ProfileStatus | null } | null>(null);
  const cache = useQueryClient();
  const queryKey = ['profile-status', serverUrl, currentUserId];
  const query = useQuery({
    queryKey,
    queryFn: () => client!.getProfileStatus(), enabled: Boolean(client && authToken),
  });
  const refetch = query.refetch;
  useEffect(() => {
    if (client && authToken) void refetch();
  }, [client, authToken, refetch, participantStatus?.text, participantStatus?.emoji, participantStatus?.expiresAt]);
  const active = useVisibleStatus(query.data?.status === undefined ? participantStatus : query.data.status);
  if (!authToken || !client) return null;
  return <>
    <Pressable testID="profile-status" accessibilityRole="button" accessibilityLabel={active
      ? '设置状态，' + [active.emoji, active.text].filter(Boolean).join(' ') : '设置状态'} onPress={async () => {
        const result = await query.refetch();
        if (result.error) toast('未能读取状态，请稍后重试');
        else setEditor({ initial: result.data?.status ?? null });
      }}
      style={[styles.statusButton, { backgroundColor: colors.surface }]}>
      {active ? <Text style={{ color: colors.onSurface }}>{[active.emoji, active.text].filter(Boolean).join(' ')}</Text>
        : <><Ionicons name="happy-outline" size={19} color={colors.onSurface} /><Text style={{ color: colors.onSurface }}>设置状态</Text></>}
    </Pressable>
    {editor && <StatusEditor initial={editor.initial} close={() => setEditor(null)} save={async next => {
      cache.setQueryData(queryKey, await client.setProfileStatus(next));
    }} />}
  </>;
}

function StatusEditor({ initial, close, save }: {
  initial: ProfileStatus | null; close: () => void; save: (value: ProfileStatus | null) => Promise<void>;
}) {
  const { colors } = useBuzzTheme();
  const [text, setText] = useState(initial?.text ?? '');
  const [emoji, setEmoji] = useState(initial?.emoji ?? '');
  const [duration, setDuration] = useState<(typeof durations)[number]['value']>(initial ? 'custom' : '24');
  const [initialTime] = useState(() => initial?.expiresAt ?? Date.now() + 86400000);
  const [customTime, setCustomTime] = useState<number | null>(initialTime);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [focused, setFocused] = useState(false);
  const set = async (clear: boolean) => {
    if (busy) return;
    const expiresAt = duration === 'custom' ? customTime : Date.now() + Number(duration) * 3600000;
    if (!clear && (!expiresAt || expiresAt <= Date.now())) { setError('请选择将来的到期时间'); return; }
    setBusy(true);
    try { await save(clear ? null : { text: text.trim(), emoji: emoji.trim(), expiresAt: expiresAt! }); close(); }
    catch { setBusy(false); setError('状态未保存，请重试'); }
  };
  const sheetScroll = useSheetScrollOffset();
  const canSave = !busy && Boolean(text.trim() || emoji.trim());
  return (
    <BuzzBottomSheet
      visible
      onClose={close}
      backdropLabel="关闭状态编辑"
      scrollOffsetRef={sheetScroll.scrollOffsetRef}
      scrollAtTop={sheetScroll.atTop}
      keyboardAvoiding
      sheetStyle={styles.sheet}
      bottomPadding={8}
      header={
        <View style={styles.bar}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="关闭"
            onPress={close}
            style={({ pressed }) => [styles.barIconBtn, pressed && { opacity: 0.6 }]}
          >
            <Ionicons name="close" size={22} color={colors.onSurface} />
          </Pressable>
          <Text accessibilityRole="header" style={{ color: colors.onSurface, fontSize: 17, fontWeight: '600' }}>
            设置状态
          </Text>
          <Pressable
            testID="profile-status-save"
            accessibilityRole="button"
            accessibilityLabel="保存状态"
            disabled={!canSave}
            onPress={() => {
              void Haptics.selectionAsync().catch(() => {});
              void set(false);
            }}
            style={({ pressed }) => [styles.barIconBtn, pressed && canSave && { opacity: 0.6 }]}
          >
            <Ionicons name="checkmark" size={23} color={canSave ? colors.primary : colors.onSurfaceVariant} />
          </Pressable>
        </View>
      }
    >
      <ScrollView
        keyboardShouldPersistTaps="handled"
        onScroll={sheetScroll.onScroll}
        scrollEventThrottle={sheetScroll.scrollEventThrottle}
      >
        <View
          style={[
            styles.fields,
            {
              backgroundColor: colors.surfaceContainerLowest,
              borderColor: focused ? colors.primary : colors.outline,
            },
          ]}
        >
          <TextInput
            testID="profile-status-emoji"
            accessibilityLabel="状态表情"
            placeholder="☺"
            value={emoji}
            onChangeText={setEmoji}
            onFocus={() => setFocused(true)}
            onBlur={() => setFocused(false)}
            maxLength={64}
            style={{ color: colors.onSurface, fontSize: 24, minWidth: 48, textAlign: 'center' }}
          />
          <TextInput
            testID="profile-status-text"
            accessibilityLabel="状态文字"
            placeholder="你现在在做什么？"
            placeholderTextColor={colors.onSurfaceVariant}
            onFocus={() => setFocused(true)}
            onBlur={() => setFocused(false)}
            maxLength={280}
            value={text}
            onChangeText={setText}
            style={{ color: colors.onSurface, flex: 1, fontSize: 16 }}
          />
        </View>
        <CreationChoice id="profile-status-duration" label="持续时间" options={durations} value={duration} select={setDuration} disabled={busy} />
        {duration === 'custom' && <LocalDateTimeField label="结束时间" initial={initialTime} onChange={setCustomTime} />}
        <Text style={{ color: colors.onSurfaceVariant, fontSize: 13, fontWeight: '600', marginTop: 14, marginBottom: 8 }}>常用状态</Text>
        <View style={[styles.presetsCard, { backgroundColor: colors.surfaceContainerLow, borderColor: colors.outline }]}>
          {presets.map(([glyph, label], index) => (
            <Pressable
              key={label}
              testID={'profile-status-preset-' + index}
              accessibilityRole="button"
              style={({ pressed }) => [
                styles.row,
                index > 0 && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.outline },
                pressed && { backgroundColor: colors.surfaceContainerHigh },
              ]}
              onPress={() => {
                void Haptics.selectionAsync().catch(() => {});
                setEmoji(glyph);
                setText(label);
              }}
            >
              <Text style={{ fontSize: 20 }}>{glyph}</Text>
              <Text style={{ color: colors.onSurface, fontSize: 15 }}>{label}</Text>
            </Pressable>
          ))}
        </View>
        {initial && (
          <Pressable
            testID="profile-status-clear"
            accessibilityRole="button"
            onPress={() => {
              void Haptics.selectionAsync().catch(() => {});
              void set(true);
            }}
            disabled={busy}
            style={({ pressed }) => [
              styles.clearRow,
              {
                backgroundColor: pressed ? colors.surfaceContainerHigh : colors.surfaceContainerLow,
                borderColor: colors.outline,
              },
            ]}
          >
            <Ionicons name="trash-outline" size={18} color={colors.error} />
            <Text style={{ color: colors.error, fontSize: 15, fontWeight: '500' }}>清除状态</Text>
          </Pressable>
        )}
        {Boolean(error) && <Text accessibilityRole="alert" style={{ color: colors.error, marginTop: 8 }}>{error}</Text>}
      </ScrollView>
    </BuzzBottomSheet>
  );
}

const styles = StyleSheet.create({
  statusButton: { minHeight: 40, paddingHorizontal: 14, borderRadius: 20, flexDirection: 'row', alignItems: 'center', gap: 7 },
  sheet: { maxHeight: '86%', paddingHorizontal: 16 },
  bar: { minHeight: 48, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 4 },
  barIconBtn: { width: 44, height: 44, borderRadius: 22, alignItems: 'center', justifyContent: 'center' },
  fields: { flexDirection: 'row', borderRadius: 14, borderWidth: 1, minHeight: 52, paddingHorizontal: 10, gap: 8 },
  presetsCard: { borderRadius: 14, borderWidth: StyleSheet.hairlineWidth, overflow: 'hidden' },
  row: { flexDirection: 'row', alignItems: 'center', minHeight: 48, gap: 14, paddingHorizontal: 14 },
  clearRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', minHeight: 48, gap: 8, marginTop: 12, borderRadius: 14, borderWidth: StyleSheet.hairlineWidth },
});
