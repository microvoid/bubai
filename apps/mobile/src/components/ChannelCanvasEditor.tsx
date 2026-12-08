import type { BubaiClient, ChannelCanvas } from '@bubai/chat-client';
import {
  buzzGrid,
  buzzRadii,
  buzzTypography,
} from '@bubai/design-tokens';
import React, {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';
import {
  Alert,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
  type PressableStateCallbackType,
} from 'react-native';
import { useToast } from './CopyFeedback';
import { useSecondaryTokens } from './SecondarySurface';

export const ChannelCanvasEditor = memo(function ChannelCanvasEditor({
  client,
  channelId,
  userId,
}: {
  client: BubaiClient;
  channelId: string;
  userId: string;
}) {
  const { t } = useTranslation();
  const tokens = useSecondaryTokens();
  const toast = useToast();
  const [canvas, setCanvas] = useState<ChannelCanvas>();
  const [draft, setDraft] = useState<string | null>(null);
  const [focused, setFocused] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [reload, setReload] = useState(0);
  const [saving, setSaving] = useState(false);
  const sending = useRef(false);

  useEffect(() => {
    let current = true;
    setCanvas(undefined);
    setDraft(null);
    setLoadError(false);
    client
      .getChannelCanvas(channelId, userId)
      .then((result) => {
        if (current) setCanvas(result);
      })
      .catch(() => {
        if (current) setLoadError(true);
      });
    return () => {
      current = false;
    };
  }, [client, channelId, userId, reload]);

  const save = useCallback(
    async (content: string) => {
      if (sending.current || !canvas?.editable) return;
      sending.current = true;
      setSaving(true);
      try {
        setCanvas(
          await client.saveChannelCanvas(
            channelId,
            userId,
            content.trim(),
            canvas.revision,
          ),
        );
        setDraft(null);
      } catch (err) {
        toast(
          t('chat:canvas.saveFailed', {
            defaultValue: 'Failed to save canvas: {reason}',
            reason: err instanceof Error ? err.message : String(err),
          }),
        );
      } finally {
        sending.current = false;
        setSaving(false);
      }
    },
    [canvas, channelId, client, t, toast, userId],
  );

  const handleRetry = useCallback(() => {
    setReload((n) => n + 1);
  }, []);

  const handleStartEdit = useCallback(() => {
    if (!canvas) return;
    setDraft(canvas.content);
  }, [canvas]);

  const handleCancelEdit = useCallback(() => {
    setDraft(null);
  }, []);

  const handleSaveDraft = useCallback(() => {
    if (draft === null) return;
    void save(draft);
  }, [draft, save]);

  const handleRemove = useCallback(() => {
    Alert.alert(
      t('chat:canvas.removeConfirmTitle', 'Remove channel canvas?'),
      undefined,
      [
        { text: t('common:actions.cancel'), style: 'cancel' },
        {
          text: t('common:actions.remove'),
          style: 'destructive',
          onPress: () => void save(''),
        },
      ],
    );
  }, [save, t]);

  const handleFocus = useCallback(() => setFocused(true), []);
  const handleBlur = useCallback(() => setFocused(false), []);

  const dynamicStyles = useMemo(
    () => ({
      card: {
        backgroundColor: tokens.cardBg,
        borderColor: tokens.cardBorder,
      },
      inkPrimary: { color: tokens.inkPrimary },
      inkSecondary: { color: tokens.inkSecondary },
      actionInk: { color: tokens.primaryFill },
      dangerInk: { color: tokens.dangerInk },
      pressedBg: { backgroundColor: tokens.rowPressedBg },
      input: {
        color: tokens.inkPrimary,
        backgroundColor: tokens.inputBg,
        borderColor: focused ? tokens.primaryFill : tokens.cardBorder,
        borderWidth: focused ? 1.5 : StyleSheet.hairlineWidth,
      },
    }),
    [
      focused,
      tokens.cardBg,
      tokens.cardBorder,
      tokens.dangerInk,
      tokens.inkPrimary,
      tokens.inkSecondary,
      tokens.inputBg,
      tokens.primaryFill,
      tokens.rowPressedBg,
    ],
  );

  const actionStyle = useCallback(
    ({ pressed }: PressableStateCallbackType) => [
      styles.actionBtn,
      pressed && !saving && dynamicStyles.pressedBg,
      saving && styles.disabled,
    ],
    [dynamicStyles.pressedBg, saving],
  );

  const saveDisabled =
    saving || !canvas || draft === null || draft.trim() === canvas.content;

  const saveActionStyle = useCallback(
    ({ pressed }: PressableStateCallbackType) => [
      styles.actionBtn,
      pressed && !saveDisabled && dynamicStyles.pressedBg,
      saveDisabled && styles.disabled,
    ],
    [dynamicStyles.pressedBg, saveDisabled],
  );

  if (!canvas) {
    if (loadError) {
      return (
        <View style={[styles.card, dynamicStyles.card]}>
          <Pressable
            accessibilityRole="button"
            onPress={handleRetry}
            style={actionStyle}
          >
            <Text style={[buzzTypography.label, dynamicStyles.actionInk]}>
              {t('chat:canvas.retryLoad', 'Retry loading canvas')}
            </Text>
          </Pressable>
        </View>
      );
    }
    return (
      <View style={[styles.card, dynamicStyles.card]}>
        <Text style={[buzzTypography.bodySmall, dynamicStyles.inkSecondary]}>
          {t('chat:canvas.loading', 'Loading canvas...')}
        </Text>
      </View>
    );
  }

  return (
    <View style={[styles.card, dynamicStyles.card]}>
      {draft === null ? (
        <>
          {canvas.content.length > 0 && (
            <Text
              numberOfLines={4}
              style={[buzzTypography.bodySmall, dynamicStyles.inkPrimary]}
            >
              {canvas.content}
            </Text>
          )}

          {!canvas.editable && !canvas.content && (
            <Text style={[buzzTypography.bodySmall, dynamicStyles.inkSecondary]}>
              {t('chat:canvas.empty', 'No canvas yet')}
            </Text>
          )}

          {canvas.editable && (
            <View style={styles.actionsRow}>
              <Pressable
                accessibilityRole="button"
                disabled={saving}
                onPress={handleStartEdit}
                style={actionStyle}
              >
                <Text style={[buzzTypography.label, dynamicStyles.actionInk]}>
                  {canvas.content
                    ? t('chat:canvas.edit', 'Edit canvas')
                    : t('chat:canvas.add', 'Add canvas')}
                </Text>
              </Pressable>

              {Boolean(canvas.content) && (
                <Pressable
                  accessibilityRole="button"
                  disabled={saving}
                  onPress={handleRemove}
                  style={actionStyle}
                >
                  <Text style={[buzzTypography.label, dynamicStyles.dangerInk]}>
                    {t('chat:canvas.remove', 'Remove canvas')}
                  </Text>
                </Pressable>
              )}
            </View>
          )}
        </>
      ) : (
        <>
          <TextInput
            multiline
            autoFocus
            accessibilityLabel={t('chat:canvas.inputLabel', 'Markdown canvas')}
            placeholder={t(
              'chat:canvas.placeholder',
              'Write canvas content in Markdown...',
            )}
            placeholderTextColor={tokens.inkSecondary}
            value={draft}
            onChangeText={setDraft}
            onFocus={handleFocus}
            onBlur={handleBlur}
            editable={!saving}
            style={[buzzTypography.bodySmall, styles.input, dynamicStyles.input]}
          />
          <View style={styles.actionsRow}>
            <Pressable
              accessibilityRole="button"
              disabled={saving}
              onPress={handleCancelEdit}
              style={actionStyle}
            >
              <Text style={[buzzTypography.label, dynamicStyles.inkSecondary]}>
                {t('chat:canvas.cancelEdit', 'Cancel editing')}
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              disabled={saveDisabled}
              onPress={handleSaveDraft}
              style={saveActionStyle}
            >
              <Text style={[buzzTypography.label, dynamicStyles.actionInk]}>
                {t('chat:canvas.save', 'Save canvas')}
              </Text>
            </Pressable>
          </View>
        </>
      )}
    </View>
  );
});

const styles = StyleSheet.create({
  card: {
    paddingHorizontal: buzzGrid.xs,
    paddingVertical: buzzGrid.twelve,
    gap: buzzGrid.xxs,
    borderRadius: buzzRadii.md,
    borderWidth: StyleSheet.hairlineWidth,
  },
  input: {
    minHeight: 120,
    borderRadius: buzzRadii.sm,
    paddingHorizontal: buzzGrid.twelve,
    paddingVertical: 10,
    textAlignVertical: 'top',
  },
  actionsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: buzzGrid.xxs,
  },
  actionBtn: {
    minHeight: 40,
    paddingHorizontal: buzzGrid.xxs,
    borderRadius: buzzRadii.xs,
    justifyContent: 'center',
  },
  disabled: {
    opacity: 0.45,
  },
});
