import type { ProfileStatus } from '@bubai/chat-client';
import {
  buzzGrid,
  buzzRadii,
  buzzTypography,
} from '@bubai/design-tokens';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import React, { memo, useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { StyleSheet, Text, TextInput, View } from 'react-native';
import { ScrollView } from 'react-native-gesture-handler';
import {
  useBubaiActions,
  useBubaiAuth,
  useMediaCredentials,
} from '@/store/BubaiProvider';
import { BuzzBottomSheet, useSheetScrollOffset } from './BuzzBottomSheet';
import { useToast } from './CopyFeedback';
import { CreationChoice } from './CreationChoice';
import { LocalDateTimeField } from './LocalDateTimeField';
import {
  SecondaryRow,
  SecondarySection,
  SecondarySheetHeader,
  useSecondaryTokens,
} from './SecondarySurface';

type DurationValue = '1' | '8' | '24' | '168' | 'custom';

function useVisibleStatus(status: ProfileStatus | null | undefined) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!status || status.expiresAt <= now) return;
    const timer = setTimeout(
      () => setNow(Date.now()),
      Math.min(2147483646, Math.max(1, status.expiresAt - Date.now())),
    );
    return () => clearTimeout(timer);
  }, [status, now]);
  return status && status.expiresAt > Date.now() ? status : null;
}

export const ProfileStatusLabel = memo(function ProfileStatusLabel({
  status,
}: {
  status?: ProfileStatus;
}) {
  const tokens = useSecondaryTokens();
  const active = useVisibleStatus(status);
  const textStyle = useMemo(
    () => ({ color: tokens.inkSecondary }),
    [tokens.inkSecondary],
  );
  if (!active) return null;
  return (
    <Text numberOfLines={1} style={[buzzTypography.caption, textStyle]}>
      {[active.emoji, active.text].filter(Boolean).join(' ')}
    </Text>
  );
});

export const OwnProfileStatus = memo(function OwnProfileStatus({
  participantStatus,
}: {
  participantStatus?: ProfileStatus;
}) {
  const { t } = useTranslation();
  const { currentUserId } = useBubaiAuth();
  const { serverUrl, authToken } = useMediaCredentials();
  const { client } = useBubaiActions();
  const toast = useToast();
  const [editor, setEditor] = useState<{ initial: ProfileStatus | null } | null>(
    null,
  );
  const cache = useQueryClient();
  const queryKey = useMemo(
    () => ['profile-status', serverUrl, currentUserId] as const,
    [serverUrl, currentUserId],
  );
  const query = useQuery({
    queryKey,
    queryFn: () => client!.getProfileStatus(),
    enabled: Boolean(client && authToken),
  });
  const refetch = query.refetch;
  useEffect(() => {
    if (client && authToken) void refetch();
  }, [
    client,
    authToken,
    refetch,
    participantStatus?.text,
    participantStatus?.emoji,
    participantStatus?.expiresAt,
  ]);
  const active = useVisibleStatus(
    query.data?.status === undefined ? participantStatus : query.data.status,
  );

  const handleOpenEditor = useCallback(async () => {
    const result = await refetch();
    if (result.error) {
      toast(t('settings:status.loadFailed', 'Could not load status. Please try again later.'));
    } else {
      setEditor({ initial: result.data?.status ?? null });
    }
  }, [refetch, t, toast]);

  const handleCloseEditor = useCallback(() => {
    setEditor(null);
  }, []);

  const handleSaveStatus = useCallback(
    async (next: ProfileStatus | null) => {
      if (!client) return;
      cache.setQueryData(queryKey, await client.setProfileStatus(next));
    },
    [cache, client, queryKey],
  );

  if (!authToken || !client) return null;

  const summary = active
    ? [active.emoji, active.text].filter(Boolean).join(' ')
    : '';
  const hasEmojiAndText = Boolean(active?.emoji && active?.text);
  const setStatusLabel = t('settings:status.setStatus', 'Set a status');
  const rowTitle = active
    ? hasEmojiAndText
      ? active.text
      : summary
    : setStatusLabel;

  return (
    <>
      <SecondaryRow
        testID="profile-status"
        accessibilityLabel={
          active
            ? t('settings:status.setStatusWithSummary', {
                defaultValue: 'Set status, {summary}',
                summary,
              })
            : setStatusLabel
        }
        title={rowTitle}
        titleTone={active ? 'primary' : 'secondary'}
        icon={hasEmojiAndText || active?.emoji ? undefined : 'happy-outline'}
        leading={
          hasEmojiAndText ? (
            <Text style={styles.rowEmoji}>{active?.emoji}</Text>
          ) : undefined
        }
        tall={false}
        onPress={handleOpenEditor}
      />
      {editor && (
        <StatusEditor
          initial={editor.initial}
          close={handleCloseEditor}
          save={handleSaveStatus}
        />
      )}
    </>
  );
});

const StatusPresetRow = memo(function StatusPresetRow({
  index,
  glyph,
  label,
  selected,
  disabled,
  onSelect,
}: {
  index: number;
  glyph: string;
  label: string;
  selected: boolean;
  disabled: boolean;
  onSelect: (glyph: string, label: string) => void;
}) {
  const tokens = useSecondaryTokens();
  const handlePress = useCallback(() => {
    void Haptics.selectionAsync().catch(() => {});
    onSelect(glyph, label);
  }, [glyph, label, onSelect]);

  return (
    <SecondaryRow
      testID={`profile-status-preset-${index}`}
      title={label}
      leading={<Text style={styles.presetEmoji}>{glyph}</Text>}
      trailingIcon={selected ? 'checkmark' : undefined}
      trailingIconColor={selected ? tokens.primaryFill : undefined}
      showChevron={false}
      selected={selected}
      disabled={disabled}
      tall={false}
      onPress={handlePress}
    />
  );
});

const StatusEditor = memo(function StatusEditor({
  initial,
  close,
  save,
}: {
  initial: ProfileStatus | null;
  close: () => void;
  save: (value: ProfileStatus | null) => Promise<void>;
}) {
  const { t } = useTranslation();
  const tokens = useSecondaryTokens();
  const presets = useMemo(
    () =>
      [
        ['🗣️', t('settings:status.presets.inMeeting', 'In a meeting')],
        ['🚌', t('settings:status.presets.commuting', 'Commuting')],
        ['🤒', t('settings:status.presets.outSick', 'Out sick')],
        ['🏖️', t('settings:status.presets.vacationing', 'Vacationing')],
        ['🏠', t('settings:status.presets.workingRemotely', 'Working remotely')],
      ] as const,
    [t],
  );
  const durations = useMemo(
    () =>
      [
        { value: '1' as const, label: t('settings:status.duration.hours1', '1 hour') },
        { value: '8' as const, label: t('settings:status.duration.hours8', '8 hours') },
        { value: '24' as const, label: t('settings:status.duration.days1', '1 day') },
        { value: '168' as const, label: t('settings:status.duration.weeks1', '1 week') },
        { value: 'custom' as const, label: t('settings:status.duration.custom', 'Custom') },
      ] as const,
    [t],
  );
  const [text, setText] = useState(initial?.text ?? '');
  const [emoji, setEmoji] = useState(initial?.emoji ?? '');
  const [duration, setDuration] = useState<DurationValue>(
    initial ? 'custom' : '24',
  );
  const [initialTime] = useState(() => initial?.expiresAt ?? Date.now() + 86400000);
  const [customTime, setCustomTime] = useState<number | null>(initialTime);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [focused, setFocused] = useState(false);
  const sheetScroll = useSheetScrollOffset();

  const canSave = !busy && Boolean(text.trim() || emoji.trim());

  const submitStatus = useCallback(
    async (clear: boolean) => {
      if (busy) return;
      const expiresAt =
        duration === 'custom'
          ? customTime
          : Date.now() + Number(duration) * 3600000;
      if (!clear && (!expiresAt || expiresAt <= Date.now())) {
        setError(t('settings:status.futureExpiryRequired', 'Please choose a future expiration time'));
        return;
      }
      setError('');
      setBusy(true);
      try {
        await save(
          clear
            ? null
            : { text: text.trim(), emoji: emoji.trim(), expiresAt: expiresAt! },
        );
        close();
      } catch {
        setBusy(false);
        setError(t('settings:status.saveFailed', 'Status could not be saved. Please try again.'));
      }
    },
    [busy, close, customTime, duration, emoji, save, t, text],
  );

  const handleSavePress = useCallback(() => {
    void Haptics.selectionAsync().catch(() => {});
    void submitStatus(false);
  }, [submitStatus]);

  const handleClearPress = useCallback(() => {
    void Haptics.selectionAsync().catch(() => {});
    void submitStatus(true);
  }, [submitStatus]);

  const handleSelectPreset = useCallback((glyph: string, label: string) => {
    setEmoji(glyph);
    setText(label);
    setError('');
  }, []);

  const handleFocus = useCallback(() => setFocused(true), []);
  const handleBlur = useCallback(() => setFocused(false), []);
  const handleChangeEmoji = useCallback((next: string) => {
    setEmoji(next);
    setError('');
  }, []);
  const handleChangeText = useCallback((next: string) => {
    setText(next);
    setError('');
  }, []);
  const handleSelectDuration = useCallback((next: DurationValue) => {
    setDuration(next);
    setError('');
  }, []);
  const handleCustomTimeChange = useCallback((next: number | null) => {
    setCustomTime(next);
    setError('');
  }, []);

  const dynamicStyles = useMemo(
    () => ({
      fields: {
        backgroundColor: tokens.inputBg,
        borderColor: focused ? tokens.primaryFill : tokens.cardBorder,
        borderWidth: focused ? 1.5 : StyleSheet.hairlineWidth,
      },
      fieldDivider: {
        backgroundColor: tokens.divider,
      },
      inputInk: {
        color: tokens.inkPrimary,
      },
      errorInk: {
        color: tokens.dangerInk,
      },
    }),
    [
      focused,
      tokens.cardBorder,
      tokens.dangerInk,
      tokens.divider,
      tokens.inkPrimary,
      tokens.inputBg,
      tokens.primaryFill,
    ],
  );

  return (
    <BuzzBottomSheet
      visible
      onClose={close}
      backdropLabel={t('settings:status.closeEditor', 'Close status editor')}
      scrollOffsetRef={sheetScroll.scrollOffsetRef}
      scrollAtTop={sheetScroll.atTop}
      keyboardAvoiding
      surfaceColor={tokens.sheetBg}
      sheetStyle={styles.sheet}
      bottomPadding={8}
      header={
        <SecondarySheetHeader
          title={t('settings:status.setStatus', 'Set a status')}
          actionText={t('common:actions.save')}
          actionLabel={t('settings:status.saveStatus', 'Save status')}
          actionTestID="profile-status-save"
          actionDisabled={!canSave}
          onAction={handleSavePress}
        />
      }
    >
      <ScrollView
        keyboardShouldPersistTaps="handled"
        onScroll={sheetScroll.onScroll}
        scrollEventThrottle={sheetScroll.scrollEventThrottle}
        contentContainerStyle={styles.scrollContent}
      >
        <View style={[styles.fields, dynamicStyles.fields]}>
          <TextInput
            testID="profile-status-emoji"
            accessibilityLabel={t('settings:status.emojiLabel', 'Status emoji')}
            placeholder="☺"
            placeholderTextColor={tokens.inkSecondary}
            value={emoji}
            onChangeText={handleChangeEmoji}
            onFocus={handleFocus}
            onBlur={handleBlur}
            maxLength={64}
            style={[styles.emojiInput, dynamicStyles.inputInk]}
          />
          <View style={[styles.fieldDivider, dynamicStyles.fieldDivider]} />
          <TextInput
            testID="profile-status-text"
            accessibilityLabel={t('settings:status.textLabel', 'Status text')}
            placeholder={t('settings:status.textPlaceholder', "What's your status?")}
            placeholderTextColor={tokens.inkSecondary}
            onFocus={handleFocus}
            onBlur={handleBlur}
            maxLength={280}
            value={text}
            onChangeText={handleChangeText}
            style={[buzzTypography.body, styles.textInput, dynamicStyles.inputInk]}
          />
        </View>

        <SecondarySection inSheet>
          <View style={styles.choiceContainer}>
            <CreationChoice
              id="profile-status-duration"
              label={t('settings:status.durationLabel', 'Duration')}
              options={durations}
              value={duration}
              select={handleSelectDuration}
              disabled={busy}
            />
          </View>
          {duration === 'custom' && (
            <View style={styles.customTimeContainer}>
              <LocalDateTimeField
                label={t('settings:status.endTimeLabel', 'Clear after')}
                initial={initialTime}
                onChange={handleCustomTimeChange}
              />
            </View>
          )}
        </SecondarySection>

        <SecondarySection title={t('settings:status.presetsTitle', 'Suggestions')} inSheet dividerInset={50}>
          {presets.map(([glyph, label], index) => (
            <StatusPresetRow
              key={label}
              index={index}
              glyph={glyph}
              label={label}
              selected={emoji === glyph && text === label}
              disabled={busy}
              onSelect={handleSelectPreset}
            />
          ))}
        </SecondarySection>

        {Boolean(initial) && (
          <SecondarySection inSheet style={styles.clearSection}>
            <SecondaryRow
              testID="profile-status-clear"
              title={t('settings:status.clearStatus', 'Clear status')}
              icon="trash-outline"
              destructive
              showChevron={false}
              disabled={busy}
              onPress={handleClearPress}
            />
          </SecondarySection>
        )}

        {Boolean(error) && (
          <Text
            accessibilityRole="alert"
            style={[buzzTypography.bodySmall, styles.errorText, dynamicStyles.errorInk]}
          >
            {error}
          </Text>
        )}
      </ScrollView>
    </BuzzBottomSheet>
  );
});

const styles = StyleSheet.create({
  rowEmoji: {
    width: 20,
    fontSize: 18,
    lineHeight: 22,
    textAlign: 'center',
  },
  presetEmoji: {
    width: 22,
    fontSize: 19,
    lineHeight: 24,
    textAlign: 'center',
  },
  sheet: {
    maxHeight: '86%',
  },
  scrollContent: {
    paddingHorizontal: buzzGrid.xs,
    paddingTop: buzzGrid.half,
    paddingBottom: buzzGrid.xs,
    gap: buzzGrid.xs,
  },
  fields: {
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: buzzRadii.md,
    minHeight: 52,
    paddingHorizontal: buzzGrid.twelve,
    gap: buzzGrid.twelve,
  },
  emojiInput: {
    fontSize: 22,
    minWidth: 44,
    minHeight: 44,
    textAlign: 'center',
  },
  fieldDivider: {
    width: StyleSheet.hairlineWidth,
    height: 24,
  },
  textInput: {
    flex: 1,
    minHeight: 44,
  },
  choiceContainer: {
    paddingHorizontal: buzzGrid.xs,
  },
  customTimeContainer: {
    paddingHorizontal: buzzGrid.xs,
    paddingBottom: buzzGrid.twelve,
  },
  clearSection: {
    marginTop: buzzGrid.half,
  },
  errorText: {
    paddingHorizontal: buzzGrid.half,
  },
});
