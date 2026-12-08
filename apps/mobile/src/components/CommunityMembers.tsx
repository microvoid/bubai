import type { ProfileStatus } from '@bubai/chat-client';
import {
  buzzGrid,
  buzzRadii,
  buzzTypography,
} from '@bubai/design-tokens';
import { Ionicons } from '@expo/vector-icons';
import { useQuery } from '@tanstack/react-query';
import React, {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';
import {
  ActivityIndicator,
  Alert,
  FlatList,
  Platform,
  Pressable,
  RefreshControl,
  StyleSheet,
  Text,
  TextInput,
  View,
  type ListRenderItemInfo,
  type PressableStateCallbackType,
} from 'react-native';
import { BuzzAvatar } from '@/components/BuzzAvatar';
import { BuzzBottomSheet } from '@/components/BuzzBottomSheet';
import { useToast } from '@/components/CopyFeedback';
import {
  SecondaryDivider,
  SecondaryEmptyState,
  SecondaryRow,
  SecondarySection,
  SecondarySheetHeader,
  useSecondaryTokens,
} from '@/components/SecondarySurface';
import {
  mobileCancelInvitation,
  mobileCommunityRoster,
  mobileInviteMember,
  mobileRemoveMember,
  mobileSetMemberRole,
} from '@/services/auth';
import { displayLabel } from '@/services/displayLabels';
import { useBubaiAuth, useBubaiParticipantMap } from '@/store/BubaiProvider';
import { ProfileStatusLabel } from './ProfileStatus';

type RosterData = Awaited<ReturnType<typeof mobileCommunityRoster>>;
type RosterMember = RosterData['members'][number];
type RosterInvitation = RosterData['invitations'][number];

const EMPTY_MEMBERS: readonly RosterMember[] = [];
const EMPTY_INVITATIONS: readonly RosterInvitation[] = [];

const memberKeyExtractor = (member: RosterMember) => member.id;

const MemberSeparator = memo(function MemberSeparator() {
  return <SecondaryDivider inset={64} />;
});

const CommunityMemberRow = memo(function CommunityMemberRow({
  member,
  status,
  editable,
  onManage,
}: {
  member: RosterMember;
  status: ProfileStatus | null | undefined;
  editable: boolean;
  onManage: (member: RosterMember) => void;
}) {
  const { t } = useTranslation();
  const tokens = useSecondaryTokens();
  const roleLabel = displayLabel(member.role);
  const accessibilityLabel = `${member.user.name} · ${roleLabel}`;

  const handleManage = useCallback(() => {
    onManage(member);
  }, [member, onManage]);

  const dynamicStyles = useMemo(
    () => ({
      name: { color: tokens.inkPrimary },
      role: { color: tokens.inkSecondary },
      pressedCircle: { backgroundColor: tokens.rowPressedBg },
    }),
    [tokens.inkPrimary, tokens.inkSecondary, tokens.rowPressedBg],
  );

  const renderMoreIcon = useCallback(
    ({ pressed }: PressableStateCallbackType) => (
      <View style={[styles.moreCircle, pressed && dynamicStyles.pressedCircle]}>
        <Ionicons
          name="ellipsis-horizontal"
          color={tokens.inkSecondary}
          size={20}
        />
      </View>
    ),
    [dynamicStyles.pressedCircle, tokens.inkSecondary],
  );

  return (
    <View style={styles.memberRow}>
      <BuzzAvatar
        name={member.user.name}
        uri={member.user.image}
        size={36}
        backgroundColor={tokens.rowPressedBg}
      />
      <View style={styles.memberBody}>
        <View accessible accessibilityLabel={accessibilityLabel}>
          <Text
            numberOfLines={1}
            style={[buzzTypography.titleSmall, dynamicStyles.name]}
          >
            {member.user.name}
          </Text>
          <Text
            numberOfLines={1}
            style={[buzzTypography.caption, dynamicStyles.role]}
          >
            {roleLabel}
          </Text>
        </View>
        <ProfileStatusLabel status={status ?? undefined} />
      </View>
      {editable && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('settings:community.manageMemberLabel', {
            defaultValue: 'Manage {name}',
            name: member.user.name,
          })}
          onPress={handleManage}
          style={styles.moreHitTarget}
        >
          {renderMoreIcon}
        </Pressable>
      )}
    </View>
  );
});

const PendingInvitationRow = memo(function PendingInvitationRow({
  invitation,
  busy,
  onCancel,
}: {
  invitation: RosterInvitation;
  busy: boolean;
  onCancel: (invitationId: string) => void;
}) {
  const { t } = useTranslation();
  const tokens = useSecondaryTokens();

  const handleCancel = useCallback(() => {
    onCancel(invitation.id);
  }, [invitation.id, onCancel]);

  const dynamicStyles = useMemo(
    () => ({
      dangerInk: { color: tokens.dangerInk },
      pressedBg: { backgroundColor: tokens.rowPressedBg },
    }),
    [tokens.dangerInk, tokens.rowPressedBg],
  );

  const cancelBtnStyle = useCallback(
    ({ pressed }: PressableStateCallbackType) => [
      styles.revokeBtn,
      pressed && !busy && dynamicStyles.pressedBg,
      busy && styles.disabled,
    ],
    [busy, dynamicStyles.pressedBg],
  );

  return (
    <SecondaryRow
      title={invitation.email}
      icon="mail-outline"
      showChevron={false}
      trailing={
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('settings:community.revokeInvitationLabel', {
            defaultValue: 'Revoke invitation for {email}',
            email: invitation.email,
          })}
          disabled={busy}
          onPress={handleCancel}
          style={cancelBtnStyle}
        >
          <Text style={[buzzTypography.label, dynamicStyles.dangerInk]}>
            {t('settings:community.revoke', 'Revoke')}
          </Text>
        </Pressable>
      }
    />
  );
});

const MemberManageSheet = memo(function MemberManageSheet({
  member,
  busy,
  onClose,
  onToggleRole,
  onRemove,
}: {
  member: RosterMember;
  busy: boolean;
  onClose: () => void;
  onToggleRole: (member: RosterMember) => void;
  onRemove: (member: RosterMember) => void;
}) {
  const { t } = useTranslation();
  const tokens = useSecondaryTokens();

  const handleToggleRole = useCallback(() => {
    onToggleRole(member);
  }, [member, onToggleRole]);

  const handleConfirmRemove = useCallback(() => {
    Alert.alert(
      t('settings:community.removeMemberConfirmTitle', {
        defaultValue: 'Remove {name}?',
        name: member.user.name,
      }),
      undefined,
      [
        { text: t('common:actions.cancel'), style: 'cancel' },
        {
          text: t('common:actions.remove'),
          style: 'destructive',
          onPress: () => onRemove(member),
        },
      ],
    );
  }, [member, onRemove, t]);

  const dynamicStyles = useMemo(
    () => ({
      name: { color: tokens.inkPrimary },
      role: { color: tokens.inkSecondary },
    }),
    [tokens.inkPrimary, tokens.inkSecondary],
  );

  return (
    <BuzzBottomSheet
      visible
      onClose={onClose}
      surfaceColor={tokens.sheetBg}
      backdropLabel={t(
        'settings:community.closeMemberManagement',
        'Close member management',
      )}
      header={
        <SecondarySheetHeader
          title={t('settings:community.memberManagement', 'Member management')}
          onClose={onClose}
        />
      }
    >
      <View style={styles.sheetBody}>
        <View style={styles.sheetMemberPreview}>
          <BuzzAvatar
            name={member.user.name}
            uri={member.user.image}
            size={36}
            backgroundColor={tokens.rowPressedBg}
          />
          <View style={styles.memberBody}>
            <Text
              numberOfLines={1}
              style={[buzzTypography.titleSmall, dynamicStyles.name]}
            >
              {member.user.name}
            </Text>
            <Text
              numberOfLines={1}
              style={[buzzTypography.caption, dynamicStyles.role]}
            >
              {displayLabel(member.role)}
            </Text>
          </View>
        </View>

        <SecondarySection inSheet>
          <SecondaryRow
            title={
              member.role === 'admin'
                ? t('settings:community.setAsMember', 'Set as member')
                : t('settings:community.setAsAdmin', 'Set as admin')
            }
            icon="shield-outline"
            showChevron={false}
            disabled={busy}
            onPress={handleToggleRole}
          />
          <SecondaryRow
            title={t('chat:channel.removeMember', 'Remove member')}
            icon="person-remove-outline"
            destructive
            showChevron={false}
            disabled={busy}
            onPress={handleConfirmRemove}
          />
        </SecondarySection>
      </View>
    </BuzzBottomSheet>
  );
});

const InviteMemberSheet = memo(function InviteMemberSheet({
  busy,
  onClose,
  onInvite,
}: {
  busy: boolean;
  onClose: () => void;
  onInvite: (email: string) => Promise<boolean>;
}) {
  const { t } = useTranslation();
  const tokens = useSecondaryTokens();
  const [email, setEmail] = useState('');
  const [focused, setFocused] = useState(false);

  const trimmed = email.trim();
  const canSubmit = !busy && trimmed.length > 0;

  const handleFocus = useCallback(() => setFocused(true), []);
  const handleBlur = useCallback(() => setFocused(false), []);

  const handleSubmit = useCallback(() => {
    if (!canSubmit) return;
    void onInvite(trimmed).then((ok) => {
      if (ok) {
        setEmail('');
        onClose();
      }
    });
  }, [canSubmit, onClose, onInvite, trimmed]);

  const dynamicStyles = useMemo(
    () => ({
      input: {
        color: tokens.inkPrimary,
        backgroundColor: tokens.inputBg,
        borderColor: focused ? tokens.primaryFill : tokens.cardBorder,
        borderWidth: focused ? 1.5 : StyleSheet.hairlineWidth,
      },
      submitBtn: { backgroundColor: tokens.primaryFill },
      submitText: { color: tokens.primaryInk },
    }),
    [
      focused,
      tokens.cardBorder,
      tokens.inkPrimary,
      tokens.inputBg,
      tokens.primaryFill,
      tokens.primaryInk,
    ],
  );

  const submitBtnStyle = useCallback(
    ({ pressed }: PressableStateCallbackType) => [
      styles.sheetPrimaryBtn,
      dynamicStyles.submitBtn,
      !canSubmit && styles.disabled,
      pressed && canSubmit && styles.pressedFade,
    ],
    [canSubmit, dynamicStyles.submitBtn],
  );

  return (
    <BuzzBottomSheet
      visible
      onClose={onClose}
      keyboardAvoiding
      surfaceColor={tokens.sheetBg}
      backdropLabel={t(
        'settings:community.closeInviteMember',
        'Close invite member',
      )}
      header={
        <SecondarySheetHeader
          title={t('settings:community.inviteMember', 'Invite member')}
          onClose={onClose}
        />
      }
    >
      <View style={styles.sheetBody}>
        <TextInput
          placeholder={t('settings:community.inviteeEmail', 'Invitee email')}
          placeholderTextColor={tokens.inkSecondary}
          accessibilityLabel={t(
            'settings:community.inviteeEmail',
            'Invitee email',
          )}
          value={email}
          onChangeText={setEmail}
          onFocus={handleFocus}
          onBlur={handleBlur}
          onSubmitEditing={handleSubmit}
          autoFocus
          editable={!busy}
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="email-address"
          returnKeyType="done"
          style={[buzzTypography.body, styles.sheetInput, dynamicStyles.input]}
        />
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('settings:community.sendInvite', 'Send invite')}
          disabled={!canSubmit}
          onPress={handleSubmit}
          style={submitBtnStyle}
        >
          <Text style={[buzzTypography.label, dynamicStyles.submitText]}>
            {busy
              ? t('settings:community.sending', 'Sending...')
              : t('settings:community.sendInvite', 'Send invite')}
          </Text>
        </Pressable>
      </View>
    </BuzzBottomSheet>
  );
});

export interface CommunityMembersProps {
  initiallyExpanded?: boolean;
  inviteSheetOpen?: boolean;
  onInviteSheetClose?: () => void;
  onCanManageChange?: (canManage: boolean) => void;
}

export const CommunityMembers = memo(function CommunityMembers({
  inviteSheetOpen = false,
  onInviteSheetClose,
  onCanManageChange,
}: CommunityMembersProps) {
  const { t } = useTranslation();
  const { serverUrl, authToken, currentUserId, activeOrgId } = useBubaiAuth();
  const participantMap = useBubaiParticipantMap();
  const tokens = useSecondaryTokens();
  const toast = useToast();

  const [managingMember, setManagingMember] = useState<RosterMember | null>(null);
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  const roster = useQuery({
    queryKey: ['community-roster', serverUrl, activeOrgId, currentUserId],
    enabled: Boolean(serverUrl && authToken && activeOrgId),
    queryFn: () => mobileCommunityRoster(serverUrl!, authToken!, activeOrgId!),
  });

  const members = roster.data?.members ?? EMPTY_MEMBERS;
  const pendingInvitations = useMemo(
    () =>
      roster.data?.invitations.filter((inv) => inv.status === 'pending') ??
      EMPTY_INVITATIONS,
    [roster.data?.invitations],
  );

  const canManage = useMemo(() => {
    const role = members.find((m) => m.userId === currentUserId)?.role;
    return role === 'owner' || role === 'admin';
  }, [currentUserId, members]);

  useEffect(() => {
    onCanManageChange?.(canManage);
  }, [canManage, onCanManageChange]);

  const run = useCallback(
    async (action: () => Promise<unknown>): Promise<boolean> => {
      if (busy) return false;
      setBusy(true);
      try {
        await action();
        setManagingMember(null);
        await roster.refetch();
        return true;
      } catch (err) {
        toast(
          t('settings:community.manageFailed', {
            defaultValue: 'Member management failed: {reason}',
            reason: err instanceof Error ? err.message : String(err),
          }),
        );
        return false;
      } finally {
        setBusy(false);
      }
    },
    [busy, roster, t, toast],
  );

  const handleRefresh = useCallback(() => {
    setRefreshing(true);
    void roster.refetch().finally(() => {
      setRefreshing(false);
    });
  }, [roster]);

  const handleRetry = useCallback(() => {
    void roster.refetch();
  }, [roster]);

  const handleOpenManage = useCallback((member: RosterMember) => {
    setManagingMember(member);
  }, []);

  const handleCloseManage = useCallback(() => {
    setManagingMember(null);
  }, []);

  const handleToggleRole = useCallback(
    (member: RosterMember) => {
      if (!serverUrl || !authToken || !activeOrgId) return;
      void run(() =>
        mobileSetMemberRole(
          serverUrl,
          authToken,
          activeOrgId,
          member.id,
          member.role === 'admin' ? 'member' : 'admin',
        ),
      );
    },
    [activeOrgId, authToken, run, serverUrl],
  );

  const handleRemove = useCallback(
    (member: RosterMember) => {
      if (!serverUrl || !authToken || !activeOrgId) return;
      void run(() =>
        mobileRemoveMember(serverUrl, authToken, activeOrgId, member.id),
      );
    },
    [activeOrgId, authToken, run, serverUrl],
  );

  const handleInvite = useCallback(
    async (trimmedEmail: string): Promise<boolean> => {
      if (!serverUrl || !authToken || !activeOrgId) return false;
      return run(() =>
        mobileInviteMember(serverUrl, authToken, activeOrgId, trimmedEmail),
      );
    },
    [activeOrgId, authToken, run, serverUrl],
  );

  const handleCancelInvitation = useCallback(
    (invitationId: string) => {
      if (!serverUrl || !authToken) return;
      void run(() => mobileCancelInvitation(serverUrl, authToken, invitationId));
    },
    [authToken, run, serverUrl],
  );

  const handleCloseInvite = useCallback(() => {
    onInviteSheetClose?.();
  }, [onInviteSheetClose]);

  const renderMemberItem = useCallback(
    ({ item }: ListRenderItemInfo<RosterMember>) => {
      const status = participantMap.get(item.userId)?.customStatus;
      const editable =
        canManage && item.userId !== currentUserId && item.role !== 'owner';
      return (
        <CommunityMemberRow
          member={item}
          status={status}
          editable={editable}
          onManage={handleOpenManage}
        />
      );
    },
    [canManage, currentUserId, handleOpenManage, participantMap],
  );

  const dynamicStyles = useMemo(
    () => ({
      sectionLabel: { color: tokens.inkSecondary },
      errorBanner: { backgroundColor: tokens.dangerBg },
      errorText: { color: tokens.dangerInk },
    }),
    [tokens.dangerBg, tokens.dangerInk, tokens.inkSecondary],
  );

  const listHeader = useMemo(
    () => (
      <View style={styles.listHeader}>
        {Boolean(roster.error) && (
          <Pressable
            accessibilityRole="button"
            onPress={handleRetry}
            style={[styles.errorBanner, dynamicStyles.errorBanner]}
          >
            <Text style={[buzzTypography.bodySmall, dynamicStyles.errorText]}>
              {t('settings:community.tapToRetryError', {
                defaultValue: '{message} · Tap to retry',
                message: roster.error?.message ?? '',
              })}
            </Text>
          </Pressable>
        )}
        {roster.isLoading && members.length === 0 ? (
          <View style={styles.loaderWrap}>
            <ActivityIndicator color={tokens.inkSecondary} />
          </View>
        ) : Boolean(roster.data) ? (
          <Text
            style={[
              buzzTypography.sectionLabel,
              styles.sectionHeader,
              dynamicStyles.sectionLabel,
            ]}
          >
            {t('settings:community.membersHeader', {
              defaultValue: 'Members · {count}',
              count: members.length,
            })}
          </Text>
        ) : null}
      </View>
    ),
    [
      dynamicStyles.errorBanner,
      dynamicStyles.errorText,
      dynamicStyles.sectionLabel,
      handleRetry,
      members.length,
      roster.data,
      roster.error,
      roster.isLoading,
      t,
      tokens.inkSecondary,
    ],
  );

  const listEmpty = useMemo(() => {
    if (roster.isLoading || roster.error) return null;
    return (
      <SecondaryEmptyState
        icon="people-outline"
        title={t('settings:community.noMembersTitle', 'No community members')}
        description={t(
          'settings:community.noMembersDescription',
          'Invited collaborators will appear here.',
        )}
      />
    );
  }, [roster.error, roster.isLoading, t]);

  const listFooter = useMemo(() => {
    if (!canManage || pendingInvitations.length === 0) return null;
    return (
      <SecondarySection
        title={t('settings:community.pendingInvitationsHeader', {
          defaultValue: 'Pending invitations · {count}',
          count: pendingInvitations.length,
        })}
        style={styles.pendingSection}
      >
        {pendingInvitations.map((invitation) => (
          <PendingInvitationRow
            key={invitation.id}
            invitation={invitation}
            busy={busy}
            onCancel={handleCancelInvitation}
          />
        ))}
      </SecondarySection>
    );
  }, [busy, canManage, handleCancelInvitation, pendingInvitations, t]);

  if (!serverUrl || !authToken || !activeOrgId) return null;

  return (
    <View style={styles.container}>
      <FlatList
        data={members}
        keyExtractor={memberKeyExtractor}
        renderItem={renderMemberItem}
        ItemSeparatorComponent={MemberSeparator}
        ListHeaderComponent={listHeader}
        ListEmptyComponent={listEmpty}
        ListFooterComponent={listFooter}
        contentContainerStyle={styles.listContent}
        keyboardShouldPersistTaps="handled"
        initialNumToRender={16}
        maxToRenderPerBatch={10}
        windowSize={9}
        removeClippedSubviews={Platform.OS === 'android'}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={handleRefresh}
            tintColor={tokens.inkSecondary}
          />
        }
      />

      {Boolean(managingMember) && (
        <MemberManageSheet
          member={managingMember!}
          busy={busy}
          onClose={handleCloseManage}
          onToggleRole={handleToggleRole}
          onRemove={handleRemove}
        />
      )}

      {inviteSheetOpen && (
        <InviteMemberSheet
          busy={busy}
          onClose={handleCloseInvite}
          onInvite={handleInvite}
        />
      )}
    </View>
  );
});

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  listContent: {
    paddingBottom: buzzGrid.lg,
    flexGrow: 1,
  },
  listHeader: {
    paddingHorizontal: buzzGrid.xs,
    paddingTop: buzzGrid.xxs,
    gap: buzzGrid.xxs,
  },
  sectionHeader: {
    paddingHorizontal: buzzGrid.half,
    paddingVertical: 6,
  },
  loaderWrap: {
    paddingVertical: buzzGrid.lg,
    alignItems: 'center',
  },
  errorBanner: {
    minHeight: 44,
    borderRadius: buzzRadii.md,
    paddingHorizontal: buzzGrid.xs,
    paddingVertical: 10,
    justifyContent: 'center',
  },
  memberRow: {
    minHeight: 56,
    paddingHorizontal: buzzGrid.xs,
    paddingVertical: 10,
    flexDirection: 'row',
    alignItems: 'center',
    gap: buzzGrid.twelve,
  },
  memberBody: {
    flex: 1,
    gap: 2,
  },
  moreHitTarget: {
    width: 44,
    height: 44,
    marginRight: -8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  moreCircle: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
  },
  pendingSection: {
    paddingHorizontal: buzzGrid.xs,
    marginTop: buzzGrid.sm,
  },
  revokeBtn: {
    minHeight: 44,
    minWidth: 44,
    paddingHorizontal: 10,
    marginRight: -6,
    borderRadius: buzzRadii.xs,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sheetBody: {
    paddingHorizontal: buzzGrid.xs,
    paddingTop: buzzGrid.xs,
    paddingBottom: buzzGrid.xs,
    gap: buzzGrid.twelve,
  },
  sheetMemberPreview: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: buzzGrid.twelve,
    paddingHorizontal: buzzGrid.half,
    paddingVertical: buzzGrid.half,
  },
  sheetInput: {
    minHeight: 48,
    paddingHorizontal: 14,
    borderRadius: buzzRadii.md,
  },
  sheetPrimaryBtn: {
    minHeight: 48,
    borderRadius: buzzRadii.md,
    alignItems: 'center',
    justifyContent: 'center',
  },
  disabled: {
    opacity: 0.45,
  },
  pressedFade: {
    opacity: 0.78,
  },
});
