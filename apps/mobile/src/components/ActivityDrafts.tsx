import { Ionicons } from '@expo/vector-icons';
import { useFocusEffect, useRouter } from 'expo-router';
import { useCallback, useMemo, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { useBubai } from '@/store/BubaiProvider';
import { discardDraft, listDrafts, type ComposerDraft } from '@/store/useDraft';
import { useBuzzTheme } from '@/theme/ThemeProvider';

export function ActivityDrafts() {
  const { serverUrl, activeOrgId, currentUserId } = useBubai();
  const account = useMemo(
    () => [serverUrl, activeOrgId, currentUserId],
    [serverUrl, activeOrgId, currentUserId],
  );
  return <WorkspaceDrafts key={JSON.stringify(account)} account={account} />;
}

function WorkspaceDrafts({ account }: { account: (string | null)[] }) {
  const { channels } = useBubai();
  const names = useMemo(() => new Map(channels.map((c) => [c.id, c.name])), [channels]);
  const [rows, setDrafts] = useState<ComposerDraft[]>([]);
  const drafts = rows.filter((draft) => names.has(draft.channel));
  const refresh = useCallback(() => setDrafts(listDrafts(account, [...names.keys()])), [account, names]);
  useFocusEffect(refresh);
  const { colors } = useBuzzTheme();
  const router = useRouter();
  if (!drafts.length)
    return (
      <Text style={{ textAlign: 'center', color: colors.onSurfaceVariant, paddingVertical: 48 }}>
        暂无草稿
      </Text>
    );
  return (
    <>
      {drafts.map((draft) => (
        <View
          key={JSON.stringify([draft.channel, draft.thread])}
          style={{ flexDirection: 'row', alignItems: 'center', marginHorizontal: 16 }}
        >
          <Ionicons
            name="create-outline"
            size={18}
            color={colors.onSurfaceVariant}
            style={{ marginRight: 12 }}
          />
          <Pressable
            accessibilityRole="button"
            style={{ flex: 1, paddingVertical: 12, gap: 4 }}
            onPress={() =>
              router.push(
                draft.thread
                  ? {
                      pathname: '/thread/[channelId]/[rootId]',
                      params: { channelId: draft.channel, rootId: draft.thread },
                    }
                  : { pathname: '/channel/[id]', params: { id: draft.channel } },
              )
            }
          >
            <Text numberOfLines={2} style={{ color: colors.onSurface, fontSize: 16 }}>
              {draft.text}
            </Text>
            <Text style={{ color: colors.onSurfaceVariant }}>
              #{names.get(draft.channel)}
              {draft.thread ? ' · 话题' : ''}
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="删除草稿"
            hitSlop={8}
            style={{ padding: 12 }}
            onPress={() => {
              discardDraft(account, draft);
              refresh();
            }}
          >
            <Ionicons name="trash-outline" size={19} color={colors.onSurfaceVariant} />
          </Pressable>
        </View>
      ))}
    </>
  );
}
