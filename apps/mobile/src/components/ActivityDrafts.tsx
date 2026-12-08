import { buzzGrid, buzzTypography } from '@bubai/design-tokens';
import { Ionicons } from '@expo/vector-icons';
import { useFocusEffect, useRouter } from 'expo-router';
import React, { memo, useCallback, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Pressable,
  StyleSheet,
  Text,
  View,
  type PressableStateCallbackType,
} from 'react-native';
import { useBubaiAuth, useBubaiChannelMap } from '@/store/BubaiProvider';
import { discardDraft, listDrafts, type ComposerDraft } from '@/store/useDraft';
import {
  SecondaryDivider,
  SecondaryEmptyState,
  useSecondaryTokens,
} from './SecondarySurface';

const DraftRow = memo(function DraftRow({
  draft,
  channelName,
  showDivider,
  onOpen,
  onDiscard,
}: {
  draft: ComposerDraft;
  channelName?: string;
  showDivider: boolean;
  onOpen: (draft: ComposerDraft) => void;
  onDiscard: (draft: ComposerDraft) => void;
}) {
  const { t } = useTranslation();
  const tokens = useSecondaryTokens();

  const handleOpen = useCallback(() => {
    onOpen(draft);
  }, [draft, onOpen]);

  const handleDiscard = useCallback(() => {
    onDiscard(draft);
  }, [draft, onDiscard]);

  const dynamicStyles = useMemo(
    () => ({
      pressed: { backgroundColor: tokens.rowPressedBg },
      inkPrimary: { color: tokens.inkPrimary },
      inkSecondary: { color: tokens.inkSecondary },
    }),
    [tokens.inkPrimary, tokens.inkSecondary, tokens.rowPressedBg],
  );

  const openPressableStyle = useCallback(
    ({ pressed }: PressableStateCallbackType) => [
      styles.rowBodyBtn,
      pressed && dynamicStyles.pressed,
    ],
    [dynamicStyles.pressed],
  );

  const renderTrashIcon = useCallback(
    ({ pressed }: PressableStateCallbackType) => (
      <View style={[styles.deleteCircle, pressed && dynamicStyles.pressed]}>
        <Ionicons
          name="trash-outline"
          size={19}
          color={tokens.inkSecondary}
        />
      </View>
    ),
    [dynamicStyles.pressed, tokens.inkSecondary],
  );

  return (
    <View>
      {showDivider && <SecondaryDivider inset={48} />}
      <View style={styles.row}>
        <Pressable
          accessibilityRole="button"
          onPress={handleOpen}
          style={openPressableStyle}
        >
          <Ionicons
            name="create-outline"
            size={18}
            color={tokens.inkSecondary}
            style={styles.leadingIcon}
          />
          <View style={styles.textWrap}>
            <Text
              numberOfLines={2}
              style={[buzzTypography.body, dynamicStyles.inkPrimary]}
            >
              {draft.text}
            </Text>
            <Text
              numberOfLines={1}
              style={[buzzTypography.caption, dynamicStyles.inkSecondary]}
            >
              #{channelName || draft.channel}
              {draft.thread ? ` · ${t('common:nav.thread')}` : ''}
            </Text>
          </View>
        </Pressable>

        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('chat:activity.deleteDraft', 'Delete draft')}
          onPress={handleDiscard}
          style={styles.deleteHitTarget}
        >
          {renderTrashIcon}
        </Pressable>
      </View>
    </View>
  );
});

const WorkspaceDrafts = memo(function WorkspaceDrafts({
  account,
}: {
  account: (string | null)[];
}) {
  const { t } = useTranslation();
  const channelMap = useBubaiChannelMap();
  const [rows, setDrafts] = useState<ComposerDraft[]>([]);
  const drafts = useMemo(
    () => rows.filter((draft) => channelMap.has(draft.channel)),
    [channelMap, rows],
  );

  const refresh = useCallback(
    () => setDrafts(listDrafts(account, Array.from(channelMap.keys()))),
    [account, channelMap],
  );
  useFocusEffect(refresh);

  const router = useRouter();

  const handleOpenDraft = useCallback(
    (draft: ComposerDraft) => {
      router.push(
        draft.thread
          ? {
              pathname: '/thread/[channelId]/[rootId]',
              params: { channelId: draft.channel, rootId: draft.thread },
            }
          : { pathname: '/channel/[id]', params: { id: draft.channel } },
      );
    },
    [router],
  );

  const handleDiscardDraft = useCallback(
    (draft: ComposerDraft) => {
      discardDraft(account, draft);
      refresh();
    },
    [account, refresh],
  );

  if (!drafts.length) {
    return (
      <SecondaryEmptyState
        icon="create-outline"
        title={t('chat:activity.noDraftsTitle', 'No drafts yet')}
        description={t(
          'chat:activity.noDraftsDescription',
          'Unsent message drafts are automatically saved here.',
        )}
      />
    );
  }

  return (
    <View>
      {drafts.map((draft, index) => (
        <DraftRow
          key={JSON.stringify([draft.channel, draft.thread])}
          draft={draft}
          channelName={channelMap.get(draft.channel)?.name}
          showDivider={index > 0}
          onOpen={handleOpenDraft}
          onDiscard={handleDiscardDraft}
        />
      ))}
    </View>
  );
});

export const ActivityDrafts = memo(function ActivityDrafts() {
  const { serverUrl, activeOrgId, currentUserId } = useBubaiAuth();
  const account = useMemo(
    () => [serverUrl, activeOrgId, currentUserId],
    [serverUrl, activeOrgId, currentUserId],
  );
  return <WorkspaceDrafts key={JSON.stringify(account)} account={account} />;
});

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingRight: buzzGrid.xxs,
  },
  rowBodyBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    paddingLeft: buzzGrid.xs,
    paddingRight: buzzGrid.xxs,
    paddingVertical: buzzGrid.twelve,
    gap: buzzGrid.twelve,
    minHeight: 56,
  },
  leadingIcon: {
    width: 20,
    textAlign: 'center',
  },
  textWrap: {
    flex: 1,
    gap: 3,
  },
  deleteHitTarget: {
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
  deleteCircle: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
