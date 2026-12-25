import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { LinkBreakIcon } from '../../design-system/icons';
import { Button } from '../../design-system/ui/Button';
import type { AuthUserSummary } from './AuthContext';
import { authClient } from './auth-client';
import styles from './IdentitySetup.module.css';
import {
  acceptWorkspaceInviteLink,
  isInviteLinkToken,
  previewWorkspaceInviteLink,
} from './invite-links-api';
import { OnboardingScreen, StudioBrandMark } from './OnboardingScreen';
import {
  QuotaErrorBanner,
  extractQuotaErrorFromUnknown,
  type QuotaErrorState,
} from './QuotaErrorBanner';

interface InvitePreviewData {
  id: string;
  organizationId?: string;
  organizationName?: string;
  inviterName?: string | null;
  inviterEmail?: string | null;
  email?: string;
  role?: string;
  alreadyMember?: boolean;
}

export function InviteLanding({
  inviteId,
  user,
  onAccepted,
  onRejected,
}: {
  inviteId: string;
  user: AuthUserSummary;
  onAccepted: (organizationId?: string) => Promise<void>;
  onRejected: () => void;
}) {
  const { t } = useTranslation(['auth', 'common']);
  const isShareLink = isInviteLinkToken(inviteId);
  const [inviteInfo, setInviteInfo] = useState<InvitePreviewData | null>(null);
  const [loading, setLoading] = useState(true);
  const [inviteBusy, setInviteBusy] = useState(false);
  const [inviteError, setInviteError] = useState<string | null>(null);
  const [quotaError, setQuotaError] = useState<QuotaErrorState | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setInviteError(null);
    setQuotaError(null);
    setInviteInfo(null);

    if (isShareLink) {
      previewWorkspaceInviteLink(
        inviteId,
        t('auth:invite.invalidOrExpired', 'Invitation is invalid or expired.'),
      )
        .then((res) => {
          if (cancelled) return;
          if (!res.ok) {
            setInviteError(res.message);
            setInviteInfo(null);
            return;
          }
          setInviteInfo({
            id: res.data.id,
            organizationId: res.data.organizationId,
            organizationName: res.data.organizationName,
            inviterName: res.data.inviterName,
            inviterEmail: res.data.inviterEmail,
            role: res.data.role,
            alreadyMember: res.data.alreadyMember,
          });
        })
        .catch(() => {
          if (!cancelled) {
            setInviteError(t('auth:invite.loadFailed', 'Unable to load invitation details.'));
          }
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    } else {
      authClient.organization
        .getInvitation({ query: { id: inviteId } })
        .then((res) => {
          if (cancelled) return;
          if (res.error || !res.data) {
            setInviteError(
              res.error?.message ||
                t('auth:invite.invalidOrExpired', 'Invitation is invalid or expired.'),
            );
            setInviteInfo(null);
            return;
          }
          setInviteInfo(res.data as InvitePreviewData);
        })
        .catch(() => {
          if (!cancelled) {
            setInviteError(t('auth:invite.loadFailed', 'Unable to load invitation details.'));
          }
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    }

    return () => {
      cancelled = true;
    };
  }, [inviteId, isShareLink, user.id, t]);

  const handleEnterExisting = async () => {
    if (!inviteInfo?.organizationId) return;
    setInviteBusy(true);
    setInviteError(null);
    try {
      await authClient.organization.setActive({ organizationId: inviteInfo.organizationId });
      await onAccepted(inviteInfo.organizationId);
    } catch (err) {
      setInviteError(
        err instanceof Error
          ? err.message
          : t('auth:invite.acceptFailed', 'Failed to accept invitation.'),
      );
    } finally {
      setInviteBusy(false);
    }
  };

  const handleAccept = async () => {
    setInviteBusy(true);
    setInviteError(null);
    setQuotaError(null);
    try {
      if (isShareLink) {
        const res = await acceptWorkspaceInviteLink(
          inviteId,
          t('auth:invite.acceptFailed', 'Failed to accept invitation.'),
        );
        if (!res.ok) {
          if (res.quota) {
            setQuotaError(res.quota);
          } else {
            setInviteError(res.message);
          }
          return;
        }
        await authClient.organization.setActive({ organizationId: res.data.organizationId });
        await onAccepted(res.data.organizationId);
        return;
      }

      const res = await authClient.organization.acceptInvitation({ invitationId: inviteId });
      if (res.error) {
        const quota = extractQuotaErrorFromUnknown(res.error);
        if (quota) {
          setQuotaError(quota);
        } else {
          setInviteError(
            res.error.message || t('auth:invite.acceptFailed', 'Failed to accept invitation.'),
          );
        }
        return;
      }
      await onAccepted(inviteInfo?.organizationId);
    } catch (err) {
      const quota = extractQuotaErrorFromUnknown(err);
      if (quota) {
        setQuotaError(quota);
      } else {
        setInviteError(
          err instanceof Error
            ? err.message
            : t('auth:invite.acceptFailed', 'Failed to accept invitation.'),
        );
      }
    } finally {
      setInviteBusy(false);
    }
  };

  const handleReject = async () => {
    if (isShareLink || !inviteInfo) {
      onRejected();
      return;
    }
    setInviteBusy(true);
    try {
      await authClient.organization.rejectInvitation({ invitationId: inviteId });
      onRejected();
    } finally {
      setInviteBusy(false);
    }
  };

  const formatRole = (role: string | undefined) => {
    switch ((role || 'member').toLowerCase()) {
      case 'owner':
        return t('common:labels.owner', 'Owner');
      case 'admin':
        return t('auth:members.roleAdmin', 'Admin');
      default:
        return t('auth:members.roleMember', 'Member');
    }
  };

  const subtitle = (() => {
    if (isShareLink && inviteInfo?.alreadyMember) {
      return t('auth:invite.alreadyMember', 'You are already a member of this workspace');
    }
    if (isShareLink && inviteInfo) {
      const roleLabel = formatRole(inviteInfo.role);
      const inviter = inviteInfo.inviterName || inviteInfo.inviterEmail;
      return inviter
        ? t('auth:invite.invitedByWithRole', 'Invited by {inviter} · {role}', {
            inviter,
            role: roleLabel,
          })
        : t('auth:invite.joiningAsRole', 'Joining as {role}', { role: roleLabel });
    }
    if (inviteInfo?.inviterEmail) {
      return t('auth:invite.invitedBy', 'Invited by {email}', {
        email: inviteInfo.inviterEmail,
      });
    }
    return t('auth:invite.clickToJoin', 'Click accept to join this workspace');
  })();

  const isUnavailable = !loading && !inviteInfo && Boolean(inviteError);
  const joinDisabled =
    inviteBusy || loading || !inviteInfo || (isShareLink && Boolean(inviteError));

  return (
    <OnboardingScreen
      screenId="invite"
      labelledBy="auth-invite-title"
      intro={
        <>
          <div className={styles.brandHeader}>
            <StudioBrandMark size="md" />
            <h1 id="auth-invite-title" className="text-heading text-standard">
              {t('auth:invite.title', 'Workspace invitation')}
            </h1>
          </div>
          <p className="text-body text-subtle">
            {t('auth:signedInAs', 'Signed in as {email}', { email: user.email })}
          </p>
        </>
      }
    >
      <div className={styles.form}>
        {isUnavailable ? (
          <div className={styles.inviteBox} data-invite-unavailable="">
            <span className={styles.inviteUnavailableIcon} aria-hidden="true">
              <LinkBreakIcon size={18} />
            </span>
            <div style={{ minWidth: 0, flex: 1, display: 'flex', flexDirection: 'column', gap: 4 }}>
              <div className="text-label text-standard">
                {t('auth:invite.unavailableTitle', 'Invitation unavailable')}
              </div>
              <p className={styles.errorText} role="alert" data-auth-error="">
                {inviteError}
              </p>
              <div className="text-caption text-subtle">
                {t('auth:invite.contactAdminForNewLink', 'Ask a workspace admin for a new invite link.')}
              </div>
            </div>
          </div>
        ) : (
          <div className={styles.inviteBox}>
            <StudioBrandMark size="md" />
            <div style={{ minWidth: 0, flex: 1 }}>
              <div className="text-label text-standard">
                {loading
                  ? t('auth:invite.loading', 'Loading invitation...')
                  : inviteInfo?.organizationName || t('auth:workspace.defaultName', 'BubAI Workspace')}
              </div>
              {!loading && <div className="text-caption text-subtle">{subtitle}</div>}
            </div>
          </div>
        )}

        {quotaError && (
          <QuotaErrorBanner
            message={quotaError.message}
            resource={quotaError.resource}
            onDismiss={() => setQuotaError(null)}
          />
        )}

        {!isUnavailable && inviteError && (
          <p className={styles.errorText} role="alert" data-auth-error="">
            {inviteError}
          </p>
        )}

        {isUnavailable ? (
          <Button
            variant="outline"
            disabled={inviteBusy}
            data-auth-action="reject-invite"
            onClick={() => void handleReject()}
          >
            {t('auth:invite.backToWorkspace', 'Back to workspace')}
          </Button>
        ) : (
          <>
            {isShareLink && inviteInfo?.alreadyMember ? (
              <Button
                variant="primary"
                loading={inviteBusy}
                data-auth-action="enter-existing-workspace"
                onClick={() => void handleEnterExisting()}
              >
                {inviteBusy
                  ? t('auth:invite.joining', 'Joining...')
                  : t('auth:invite.enterExistingWorkspace', 'Open workspace')}
              </Button>
            ) : (
              <Button
                variant="primary"
                disabled={joinDisabled}
                loading={inviteBusy}
                data-auth-action="accept-invite"
                onClick={() => void handleAccept()}
              >
                {inviteBusy
                  ? t('auth:invite.joining', 'Joining...')
                  : t('auth:invite.acceptAndEnter', 'Accept and open workspace')}
              </Button>
            )}

            <Button
              variant="outline"
              disabled={inviteBusy}
              data-auth-action="reject-invite"
              onClick={() => void handleReject()}
            >
              {t('auth:invite.decline', 'Not now')}
            </Button>
          </>
        )}
      </div>
    </OnboardingScreen>
  );
}
