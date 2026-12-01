import { buzzTypography } from '@buzz-botmux/design-tokens';
import { Ionicons } from '@expo/vector-icons';
import { useQuery } from '@tanstack/react-query';
import React, { useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { BuzzButton, BuzzInput } from '@/components/BuzzComponents';
import { BuzzAvatar } from '@/components/BuzzAvatar';
import { useToast } from '@/components/CopyFeedback';
import { displayLabel } from '@/services/displayLabels';
import {
  mobileCancelInvitation,
  mobileCommunityRoster,
  mobileInviteMember,
  mobileRemoveMember,
  mobileSetMemberRole,
} from '@/services/auth';
import { useBubai } from '@/store/BubaiProvider';
import { ProfileStatusLabel } from './ProfileStatus';
import { useBuzzTheme } from '@/theme/ThemeProvider';

export function CommunityMembers({
  initiallyExpanded = false,
}: { initiallyExpanded?: boolean } = {}) {
  const { serverUrl, authToken, currentUserId, activeOrgId, participants } = useBubai();
  const { colors } = useBuzzTheme();
  const toast = useToast();
  const [expanded, setExpanded] = useState(initiallyExpanded);
  const [selected, setSelected] = useState<string | null>(null);
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const roster = useQuery({
    queryKey: ['community-roster', serverUrl, activeOrgId, currentUserId],
    enabled: expanded && Boolean(serverUrl && authToken && activeOrgId),
    queryFn: () => mobileCommunityRoster(serverUrl!, authToken!, activeOrgId!),
  });
  if (!serverUrl || !authToken || !activeOrgId) return null;
  const role = roster.data?.members.find(
    (m) => m.userId === currentUserId,
  )?.role;
  const canManage = role === 'owner' || role === 'admin';
  const run = async (action: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    try {
      await action();
      setSelected(null);
      await roster.refetch();
    } catch (err) {
      toast(`成员管理失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };
  return (
    <View>
      {!initiallyExpanded && (
        <Pressable
          testID="community-members-toggle"
          accessibilityRole="button"
          accessibilityLabel={expanded ? '收起社区成员' : '社区成员与邀请'}
          accessibilityState={{ expanded }}
          onPress={() => setExpanded(!expanded)}
          style={styles.row}
        >
          <Text
            style={[buzzTypography.body, { color: colors.onSurface, flex: 1 }]}
          >
            {expanded ? '收起社区成员' : '社区成员与邀请'}
          </Text>
          <Ionicons
            name={expanded ? 'chevron-up' : 'chevron-down'}
            size={18}
            color={colors.onSurfaceVariant}
          />
        </Pressable>
      )}
      {expanded && (
        <View style={styles.content}>
          {roster.error && (
            <Pressable onPress={() => void roster.refetch()}>
              <Text style={{ color: colors.error }}>
                {roster.error.message} · 重试
              </Text>
            </Pressable>
          )}
          {roster.isLoading && <ActivityIndicator />}
          {!!roster.data && (
            <>
              <Text
                style={[
                  buzzTypography.caption,
                  { color: colors.onSurfaceVariant },
                ]}
              >
                成员 · {roster.data.members.length}
              </Text>
              <View
                style={[
                  styles.group,
                  { backgroundColor: colors.surfaceContainerHigh },
                ]}
              >
                {roster.data.members.map((m) => {
                  const status = participants.find(person => person.id === m.userId)?.customStatus;
                  const label = m.user.name + ' · ' + displayLabel(m.role);
                  const editable =
                    canManage &&
                    m.userId !== currentUserId &&
                    m.role !== 'owner';
                  return (
                    <View key={m.id}>
                      <View style={styles.row}>
                        <BuzzAvatar
                          name={m.user.name}
                          uri={m.user.image}
                          size={36}
                          backgroundColor={colors.surfaceContainerLow}
                        />
                        <View style={{ flex: 1 }}>
                          <View accessible accessibilityLabel={label}>
                            <Text
                              style={[
                                buzzTypography.titleSmall,
                                { color: colors.onSurface },
                              ]}
                            >
                              {m.user.name}
                            </Text>
                            <Text
                              style={[
                                buzzTypography.caption,
                                { color: colors.onSurfaceVariant },
                              ]}
                            >
                              {displayLabel(m.role)}
                            </Text>
                          </View>
                          <ProfileStatusLabel status={status} />
                        </View>
                        {editable && (
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={'管理 ' + m.user.name}
                            accessibilityState={{ expanded: selected === m.id }}
                            onPress={() =>
                              setSelected(selected === m.id ? null : m.id)
                            }
                            style={styles.more}
                          >
                            <Ionicons
                              name="ellipsis-horizontal"
                              color={colors.onSurface}
                              size={20}
                            />
                          </Pressable>
                        )}
                      </View>
                      {editable && selected === m.id && (
                        <View style={styles.memberActions}>
                          <BuzzButton
                            title={
                              m.role === 'admin' ? '设为成员' : '设为管理员'
                            }
                            disabled={busy}
                            onPress={() =>
                              void run(() =>
                                mobileSetMemberRole(
                                  serverUrl,
                                  authToken,
                                  activeOrgId,
                                  m.id,
                                  m.role === 'admin' ? 'member' : 'admin',
                                ),
                              )
                            }
                          />
                          <BuzzButton
                            title="移除成员"
                            disabled={busy}
                            color={colors.error}
                            onPress={() =>
                              Alert.alert(
                                '移除 ' + m.user.name + '？',
                                undefined,
                                [
                                  { text: '取消', style: 'cancel' },
                                  {
                                    text: '移除',
                                    style: 'destructive',
                                    onPress: () =>
                                      void run(() =>
                                        mobileRemoveMember(
                                          serverUrl,
                                          authToken,
                                          activeOrgId,
                                          m.id,
                                        ),
                                      ),
                                  },
                                ],
                              )
                            }
                          />
                        </View>
                      )}
                    </View>
                  );
                })}
              </View>
              {canManage && (
                <>
                  <Text
                    style={[
                      buzzTypography.caption,
                      { color: colors.onSurfaceVariant },
                    ]}
                  >
                    邀请成员
                  </Text>
                  <BuzzInput
                    placeholder="受邀人邮箱"
                    value={email}
                    onChangeText={setEmail}
                    autoCapitalize="none"
                    autoCorrect={false}
                    keyboardType="email-address"
                    returnKeyType="done"
                  />
                  <BuzzButton
                    title="发送邀请"
                    disabled={busy || !email.trim()}
                    onPress={() =>
                      void run(async () => {
                        await mobileInviteMember(
                          serverUrl,
                          authToken,
                          activeOrgId,
                          email.trim(),
                        );
                        setEmail('');
                      })
                    }
                  />
                  {roster.data.invitations
                    .filter((i) => i.status === 'pending')
                    .map((i) => (
                      <BuzzButton
                        key={i.id}
                        title={'撤销邀请 · ' + i.email}
                        disabled={busy}
                        onPress={() =>
                          void run(() =>
                            mobileCancelInvitation(serverUrl, authToken, i.id),
                          )
                        }
                      />
                    ))}
                </>
              )}
            </>
          )}
        </View>
      )}
    </View>
  );
}
const styles = StyleSheet.create({
  content: { padding: 12, gap: 9 },
  group: { borderRadius: 18, overflow: 'hidden' },
  row: {
    minHeight: 52,
    paddingHorizontal: 16,
    paddingVertical: 8,
    flexDirection: 'row',
    gap: 12,
    alignItems: 'center',
  },
  more: {
    minWidth: 44,
    minHeight: 44,
    justifyContent: 'center',
    alignItems: 'center',
  },
  memberActions: {
    flexDirection: 'row',
    gap: 8,
    paddingHorizontal: 12,
    paddingBottom: 8,
  },
});
