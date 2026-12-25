import {
  buzzGrid,
  buzzRadii,
  buzzTypography,
} from '@bubai/design-tokens';
import { Ionicons } from '@expo/vector-icons';
import { useQuery } from '@tanstack/react-query';
import { useLocalSearchParams, useRouter } from 'expo-router';
import React, { memo, useCallback, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ActivityIndicator,
  Alert,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  type PressableStateCallbackType,
} from 'react-native';
import {
  BuzzBottomSheet,
  useSheetScrollOffset,
} from '@/components/BuzzBottomSheet';
import { useToast } from '@/components/CopyFeedback';
import { useCloseProfileScreen } from '@/components/ProfileSurface';
import {
  SecondaryRow,
  SecondarySection,
  useSecondaryTokens,
} from '@/components/SecondarySurface';
import {
  isInviteLinkToken,
  mobileGetInvite,
  mobileInviteDecision,
} from '@/services/auth';
import { useBubaiActions, useBubaiAuth } from '@/store/BubaiProvider';

const InviteScreen = memo(function InviteScreen() {
  const { t } = useTranslation();
  const { id } = useLocalSearchParams<{ id: string }>();
  const {
    authToken,
    serverUrl,
    activeOrgId,
    currentUserId,
    authUser,
  } = useBubaiAuth();
  const { reloadAccount, switchOrganization } = useBubaiActions();
  const tokens = useSecondaryTokens();
  const toast = useToast();
  const router = useRouter();
  const close = useCloseProfileScreen();
  const sheetScroll = useSheetScrollOffset();

  const [refreshNeeded, setRefreshNeeded] = useState(false);
  const [joined, setJoined] = useState<{ id: string; name: string } | null>(
    null,
  );
  const [pending, setPending] = useState<'accept' | 'decline' | null>(null);

  const isShareLink = Boolean(id && isInviteLinkToken(id));

  const invite = useQuery({
    queryKey: ['invite', serverUrl, currentUserId, id],
    enabled: Boolean(authToken && serverUrl && id),
    queryFn: () => mobileGetInvite(serverUrl!, authToken!, id),
  });

  const decide = useCallback(
    async (accept: boolean) => {
      if (!serverUrl || !authToken || !invite.data || pending) return;
      setPending(accept ? 'accept' : 'decline');
      try {
        if (!accept && isShareLink) {
          router.dismissTo('/(tabs)');
          return;
        }
        await mobileInviteDecision(serverUrl, authToken, id, accept);
        if (!accept) {
          router.dismissTo('/(tabs)');
          return;
        }
        setJoined({
          id: invite.data.organizationId,
          name:
            invite.data.organizationName ||
            t('auth:invite.defaultCommunity', 'Community'),
        });
        try {
          await reloadAccount();
        } catch {
          setRefreshNeeded(true);
        }
      } catch (error) {
        toast(
          t('auth:invite.handleFailed', {
            defaultValue: 'Failed to handle invitation: {message}',
            message: error instanceof Error ? error.message : String(error),
          }),
        );
      } finally {
        setPending(null);
      }
    },
    [
      authToken,
      id,
      invite.data,
      isShareLink,
      pending,
      reloadAccount,
      router,
      serverUrl,
      t,
      toast,
    ],
  );

  const handleEnterCommunity = useCallback(async () => {
    if (!joined || pending) return;
    setPending('accept');
    try {
      if (refreshNeeded) await reloadAccount();
      if (joined.id !== activeOrgId) await switchOrganization(joined.id);
      router.dismissTo('/(tabs)');
    } catch (err) {
      toast(
        t('auth:invite.joinedRefreshFailed', {
          defaultValue: 'Joined community, but refresh failed: {message}',
          message: err instanceof Error ? err.message : String(err),
        }),
      );
    } finally {
      setPending(null);
    }
  }, [
    activeOrgId,
    joined,
    pending,
    refreshNeeded,
    reloadAccount,
    router,
    switchOrganization,
    t,
    toast,
  ]);

  const handleCloseInvite = useCallback(() => {
    if (!pending) close();
  }, [close, pending]);

  const handleEnterPress = useCallback(() => {
    void handleEnterCommunity();
  }, [handleEnterCommunity]);

  const handlePrimaryPress = useCallback(() => {
    if (!authToken) {
      router.push('/connect?resume=1');
      return;
    }
    if (isShareLink && invite.data?.alreadyMember) {
      const targetOrgId = invite.data.organizationId;
      void (async () => {
        setPending('accept');
        try {
          if (targetOrgId !== activeOrgId) await switchOrganization(targetOrgId);
          router.dismissTo('/(tabs)');
        } catch (err) {
          toast(
            t('auth:invite.joinedRefreshFailed', {
              defaultValue: 'Joined community, but refresh failed: {message}',
              message: err instanceof Error ? err.message : String(err),
            }),
          );
        } finally {
          setPending(null);
        }
      })();
      return;
    }
    void decide(true);
  }, [
    activeOrgId,
    authToken,
    decide,
    invite.data?.alreadyMember,
    invite.data?.organizationId,
    isShareLink,
    router,
    switchOrganization,
    t,
    toast,
  ]);

  const handleDeclinePress = useCallback(() => {
    Alert.alert(
      t('auth:invite.declineConfirmTitle', 'Decline this invitation?'),
      undefined,
      [
        { text: t('common:actions.cancel'), style: 'cancel' },
        {
          text: t('auth:invite.decline', 'Decline'),
          style: 'destructive',
          onPress: () => void decide(false),
        },
      ],
    );
  }, [decide, t]);

  const handleRetryPress = useCallback(() => {
    void invite.refetch();
  }, [invite]);

  const host = useMemo(() => {
    if (!serverUrl) return '';
    try {
      return new URL(serverUrl).host;
    } catch {
      return serverUrl;
    }
  }, [serverUrl]);

  const actionDisabled = Boolean(pending || !invite.data);
  const primaryDisabled = authToken ? actionDisabled : false;
  const hasInfoCard = Boolean(
    invite.data?.organizationName || host || authUser?.name,
  );

  const dynamicStyles = useMemo(
    () => ({
      iconCircle: { backgroundColor: tokens.rowPressedBg },
      inkPrimary: { color: tokens.inkPrimary },
      inkSecondary: { color: tokens.inkSecondary },
      dangerInk: { color: tokens.dangerInk },
      primaryBtn: { backgroundColor: tokens.primaryFill },
      primaryBtnText: { color: tokens.primaryInk },
      secondaryBtn: {
        backgroundColor: tokens.sheetCardBg,
        borderColor: tokens.cardBorder,
      },
      secondaryBtnPressed: {
        backgroundColor: tokens.rowPressedBg,
      },
    }),
    [
      tokens.cardBorder,
      tokens.dangerInk,
      tokens.inkPrimary,
      tokens.inkSecondary,
      tokens.primaryFill,
      tokens.primaryInk,
      tokens.rowPressedBg,
      tokens.sheetCardBg,
    ],
  );

  const enterBtnStyle = useCallback(
    ({ pressed }: PressableStateCallbackType) => [
      styles.continueBtn,
      dynamicStyles.primaryBtn,
      Boolean(pending) && styles.disabled,
      pressed && !pending && styles.pressedFade,
    ],
    [dynamicStyles.primaryBtn, pending],
  );

  const cancelBtnStyle = useCallback(
    ({ pressed }: PressableStateCallbackType) => [
      styles.actionBtn,
      styles.secondaryBtnBase,
      dynamicStyles.secondaryBtn,
      pressed && !pending && dynamicStyles.secondaryBtnPressed,
      Boolean(pending) && styles.disabled,
    ],
    [dynamicStyles.secondaryBtn, dynamicStyles.secondaryBtnPressed, pending],
  );

  const primaryBtnStyle = useCallback(
    ({ pressed }: PressableStateCallbackType) => [
      styles.actionBtn,
      dynamicStyles.primaryBtn,
      primaryDisabled && styles.disabled,
      pressed && !primaryDisabled && styles.pressedFade,
    ],
    [dynamicStyles.primaryBtn, primaryDisabled],
  );

  const declineBtnStyle = useCallback(
    ({ pressed }: PressableStateCallbackType) => [
      styles.declineBtn,
      actionDisabled && styles.disabled,
      pressed && !actionDisabled && styles.pressedFade,
    ],
    [actionDisabled],
  );

  if (joined) {
    return (
      <BuzzBottomSheet
        visible
        mode="embedded"
        onClose={handleEnterPress}
        testID="invite-joined-sheet"
        backdropLabel={t('auth:invite.enterCommunity', 'Enter community')}
        surfaceColor={tokens.sheetBg}
        scrollOffsetRef={sheetScroll.scrollOffsetRef}
        scrollAtTop={sheetScroll.atTop}
        bottomPadding={8}
      >
        <ScrollView
          bounces={false}
          keyboardShouldPersistTaps="handled"
          onScroll={sheetScroll.onScroll}
          scrollEventThrottle={sheetScroll.scrollEventThrottle}
          contentContainerStyle={styles.sheetContent}
        >
          <View style={styles.hero}>
            <View style={[styles.iconCircle, dynamicStyles.iconCircle]}>
              <Ionicons
                name="checkmark-circle-outline"
                size={24}
                color={tokens.statusOnline}
              />
            </View>
            <Text
              accessibilityRole="header"
              style={[
                buzzTypography.title,
                styles.heroTitle,
                dynamicStyles.inkPrimary,
              ]}
            >
              {t('auth:invite.joinedTitle', {
                defaultValue: 'Joined {name}',
                name: joined.name,
              })}
            </Text>
          </View>

          <Pressable
            accessibilityRole="button"
            testID="enter-community"
            disabled={Boolean(pending)}
            onPress={handleEnterPress}
            style={enterBtnStyle}
          >
            <Text style={[buzzTypography.label, dynamicStyles.primaryBtnText]}>
              {t('auth:invite.enterCommunity', 'Enter community')}
            </Text>
          </Pressable>
        </ScrollView>
      </BuzzBottomSheet>
    );
  }

  return (
    <BuzzBottomSheet
      visible
      mode="embedded"
      onClose={handleCloseInvite}
      testID="invite-sheet"
      backdropLabel={t('auth:invite.closeInvite', 'Close invitation')}
      surfaceColor={tokens.sheetBg}
      scrollOffsetRef={sheetScroll.scrollOffsetRef}
      scrollAtTop={sheetScroll.atTop}
      bottomPadding={8}
    >
      <ScrollView
        bounces={false}
        keyboardShouldPersistTaps="handled"
        onScroll={sheetScroll.onScroll}
        scrollEventThrottle={sheetScroll.scrollEventThrottle}
        contentContainerStyle={styles.sheetContent}
      >
        <View style={styles.hero}>
          <View style={[styles.iconCircle, dynamicStyles.iconCircle]}>
            <Ionicons
              name="person-add-outline"
              size={22}
              color={tokens.inkPrimary}
            />
          </View>
          <Text
            accessibilityRole="header"
            style={[
              buzzTypography.title,
              styles.heroTitle,
              dynamicStyles.inkPrimary,
            ]}
          >
            {authToken
              ? isShareLink && invite.data?.alreadyMember
                ? t('auth:invite.alreadyMemberMobile', 'You are already a member of this community')
                : t('auth:invite.joinQuestion', 'Join this community?')
              : t('auth:invite.title', 'Community Invitation')}
          </Text>
        </View>

        {hasInfoCard && (
          <SecondarySection inSheet style={styles.infoSection}>
            {Boolean(invite.data?.organizationName) && (
              <SecondaryRow
                icon="people-outline"
                title={t('auth:invite.communityLabel', 'Community')}
                subtitle={invite.data?.organizationName}
                showChevron={false}
              />
            )}
            {Boolean(host) && (
              <SecondaryRow
                icon="globe-outline"
                title={t('auth:invite.serverLabel', 'Server')}
                subtitle={host}
                showChevron={false}
              />
            )}
            {Boolean(authUser?.name) && (
              <SecondaryRow
                icon="person-outline"
                title={t('auth:invite.identityLabel', 'Signed in as')}
                subtitle={authUser?.name}
                showChevron={false}
              />
            )}
          </SecondarySection>
        )}

        {invite.isLoading && (
          <ActivityIndicator color={tokens.inkSecondary} style={styles.loader} />
        )}

        {Boolean(invite.error) && (
          <Pressable
            accessibilityRole="button"
            onPress={handleRetryPress}
            style={styles.errorRow}
          >
            <Text style={[buzzTypography.bodySmall, dynamicStyles.dangerInk]}>
              {t('auth:invite.errorRetry', {
                defaultValue: '{message} · Retry',
                message: invite.error?.message ?? '',
              })}
            </Text>
          </Pressable>
        )}

        <View style={styles.actions}>
          <Pressable
            accessibilityRole="button"
            disabled={Boolean(pending)}
            onPress={close}
            style={cancelBtnStyle}
          >
            <Text style={[buzzTypography.label, dynamicStyles.inkPrimary]}>
              {t('common:actions.cancel')}
            </Text>
          </Pressable>

          <Pressable
            accessibilityRole="button"
            accessibilityLabel={
              authToken
                ? t('auth:invite.accept', 'Accept invitation')
                : t('auth:invite.signInToView', 'Sign in to view invitation')
            }
            disabled={primaryDisabled}
            onPress={handlePrimaryPress}
            style={primaryBtnStyle}
          >
            {Boolean(authToken) && (
              <Ionicons name="checkmark" size={18} color={tokens.primaryInk} />
            )}
            <Text style={[buzzTypography.label, dynamicStyles.primaryBtnText]}>
              {authToken
                ? pending === 'accept'
                  ? t('auth:invite.joining', 'Joining...')
                  : isShareLink && invite.data?.alreadyMember
                    ? t('auth:invite.enterCommunity', 'Enter community')
                    : t('auth:invite.join', 'Join')
                : t('auth:invite.signInToView', 'Sign in to view invitation')}
            </Text>
          </Pressable>
        </View>

        {Boolean(authToken) && !isShareLink && (
          <Pressable
            accessibilityRole="button"
            disabled={actionDisabled}
            onPress={handleDeclinePress}
            style={declineBtnStyle}
          >
            <Text style={[buzzTypography.bodySmall, dynamicStyles.inkSecondary]}>
              {t('auth:invite.declineAction', 'Decline invitation')}
            </Text>
          </Pressable>
        )}
      </ScrollView>
    </BuzzBottomSheet>
  );
});

export default InviteScreen;

const styles = StyleSheet.create({
  sheetContent: {
    paddingHorizontal: buzzGrid.xs,
    paddingTop: buzzGrid.xxs,
    paddingBottom: buzzGrid.xxs,
    gap: buzzGrid.xs,
  },
  hero: {
    alignItems: 'center',
    gap: buzzGrid.twelve,
    paddingTop: buzzGrid.half,
  },
  iconCircle: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: 'center',
    justifyContent: 'center',
  },
  heroTitle: {
    textAlign: 'center',
  },
  infoSection: {
    marginTop: buzzGrid.half,
  },
  loader: {
    paddingVertical: buzzGrid.xxs,
  },
  errorRow: {
    minHeight: 44,
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: buzzGrid.xxs,
  },
  actions: {
    flexDirection: 'row',
    gap: buzzGrid.twelve,
    marginTop: buzzGrid.half,
  },
  actionBtn: {
    flex: 1,
    minHeight: 46,
    borderRadius: buzzRadii.md,
    flexDirection: 'row',
    gap: 6,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: buzzGrid.twelve,
  },
  secondaryBtnBase: {
    borderWidth: StyleSheet.hairlineWidth,
  },
  continueBtn: {
    minHeight: 48,
    borderRadius: buzzRadii.md,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: buzzGrid.xxs,
  },
  declineBtn: {
    minHeight: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
  disabled: {
    opacity: 0.45,
  },
  pressedFade: {
    opacity: 0.82,
  },
});
