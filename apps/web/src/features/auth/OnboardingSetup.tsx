import { useEffect, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../design-system/ui/Button';
import { Input } from '../../design-system/ui/Input';
import { Tabs } from '../../design-system/ui/Tabs';
import type { AuthUserSummary } from './AuthContext';
import { authClient, resolveDisplayName } from './auth-client';
import {
  acceptWorkspaceInviteLink,
  extractInviteCodeFromInput,
  isInviteLinkToken,
} from './invite-links-api';
import {
  QuotaErrorBanner,
  extractQuotaErrorFromUnknown,
  type QuotaErrorState,
} from './QuotaErrorBanner';
import styles from './IdentitySetup.module.css';
import { OnboardingScreen, StudioBrandMark } from './OnboardingScreen';

function slugifyOrgName(name: string): string {
  const base = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const suffix = Math.random().toString(36).slice(2, 6);
  return base ? `${base}-${suffix}` : `community-${suffix}`;
}

interface PendingInvitationItem {
  id: string;
  organizationId: string;
  organizationName?: string;
  inviterEmail?: string;
  role?: string | null;
  status: string;
}

export function OnboardingSetup({
  user,
  onCompleted,
  onSignOut,
}: {
  user: AuthUserSummary;
  onCompleted: (organizationId?: string) => Promise<void>;
  onSignOut: () => Promise<void>;
}) {
  const { t } = useTranslation(['auth', 'common']);
  const [onboardingTab, setOnboardingTab] = useState<'create' | 'join'>('create');
  const [onboardingQuotaError, setOnboardingQuotaError] = useState<QuotaErrorState | null>(null);
  const [orgNameInput, setOrgNameInput] = useState('');
  const [inviteCodeInput, setInviteCodeInput] = useState('');
  const [onboardingBusy, setOnboardingBusy] = useState(false);
  const [onboardingError, setOnboardingError] = useState<string | null>(null);
  const [pendingInvitations, setPendingInvitations] = useState<PendingInvitationItem[]>([]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await authClient.organization.listUserInvitations();
        if (cancelled) return;
        const rawList = Array.isArray(res.data) ? (res.data as PendingInvitationItem[]) : [];
        const pending = rawList.filter((inv) => inv.status === 'pending');
        const enriched = await Promise.all(
          pending.map(async (inv) => {
            if (inv.organizationName) return inv;
            try {
              const detail = await authClient.organization.getInvitation({
                query: { id: inv.id },
              });
              const data = detail.data as
                | { organizationName?: string; inviterEmail?: string }
                | undefined;
              return {
                ...inv,
                organizationName: data?.organizationName || inv.organizationName,
                inviterEmail: data?.inviterEmail || inv.inviterEmail,
              };
            } catch {
              return inv;
            }
          }),
        );
        if (!cancelled) setPendingInvitations(enriched);
      } catch {
        if (!cancelled) setPendingInvitations([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [user.id]);

  const handleCreateOrg = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = orgNameInput.trim();
    if (!trimmed) {
      setOnboardingError(t('auth:workspace.nameRequired', 'Please enter a workspace name'));
      return;
    }
    setOnboardingBusy(true);
    setOnboardingError(null);
    setOnboardingQuotaError(null);
    try {
      const created = await authClient.organization.create({
        name: trimmed,
        slug: slugifyOrgName(trimmed),
      });
      if (created.error || !created.data) {
        const quota = extractQuotaErrorFromUnknown(created.error);
        if (quota) {
          setOnboardingQuotaError(quota);
        } else {
          setOnboardingError(created.error?.message || t('auth:workspace.createFailed', 'Failed to create workspace'));
        }
        return;
      }
      const orgId = (created.data as { id: string }).id;
      await authClient.organization.setActive({ organizationId: orgId });
      await onCompleted(orgId);
    } catch (err) {
      const quota = extractQuotaErrorFromUnknown(err);
      if (quota) {
        setOnboardingQuotaError(quota);
      } else {
        setOnboardingError(err instanceof Error ? err.message : t('auth:workspace.createFailed', 'Failed to create workspace'));
      }
    } finally {
      setOnboardingBusy(false);
    }
  };

  const acceptInvitationById = async (invitationId: string) => {
    setOnboardingBusy(true);
    setOnboardingError(null);
    setOnboardingQuotaError(null);
    try {
      const res = await authClient.organization.acceptInvitation({ invitationId });
      if (res.error) {
        const quota = extractQuotaErrorFromUnknown(res.error);
        if (quota) {
          setOnboardingQuotaError(quota);
        } else {
          setOnboardingError(res.error.message || t('auth:onboarding.acceptInviteFailed', 'Failed to accept invitation'));
        }
        return;
      }
      await onCompleted();
    } catch (err) {
      const quota = extractQuotaErrorFromUnknown(err);
      if (quota) {
        setOnboardingQuotaError(quota);
      } else {
        setOnboardingError(err instanceof Error ? err.message : t('auth:onboarding.acceptInviteFailed', 'Failed to accept invitation'));
      }
    } finally {
      setOnboardingBusy(false);
    }
  };

  const acceptInviteLinkByToken = async (token: string) => {
    setOnboardingBusy(true);
    setOnboardingError(null);
    setOnboardingQuotaError(null);
    try {
      const res = await acceptWorkspaceInviteLink(
        token,
        t('auth:onboarding.acceptInviteFailed', 'Failed to accept invitation'),
      );
      if (!res.ok) {
        if (res.quota) {
          setOnboardingQuotaError(res.quota);
        } else {
          setOnboardingError(res.message);
        }
        return;
      }
      await authClient.organization.setActive({ organizationId: res.data.organizationId });
      await onCompleted(res.data.organizationId);
    } catch (err) {
      const quota = extractQuotaErrorFromUnknown(err);
      if (quota) {
        setOnboardingQuotaError(quota);
      } else {
        setOnboardingError(
          err instanceof Error
            ? err.message
            : t('auth:onboarding.acceptInviteFailed', 'Failed to accept invitation'),
        );
      }
    } finally {
      setOnboardingBusy(false);
    }
  };

  const handleJoinByInviteCode = async (e: FormEvent) => {
    e.preventDefault();
    const extracted = extractInviteCodeFromInput(inviteCodeInput);
    if (!extracted) {
      setOnboardingError(t('auth:onboarding.inviteCodeRequired', 'Please enter an invitation link or code'));
      return;
    }
    if (isInviteLinkToken(extracted)) {
      await acceptInviteLinkByToken(extracted);
      return;
    }
    await acceptInvitationById(extracted);
  };

  const formatInviteRole = (role: string | null | undefined) => {
    switch ((role || 'member').toLowerCase()) {
      case 'owner':
        return t('common:labels.owner', 'Owner');
      case 'admin':
        return t('auth:members.roleAdmin', 'Admin');
      case 'member':
        return t('auth:members.roleMember', 'Member');
      default:
        return role || t('auth:members.roleMember', 'Member');
    }
  };

  return (
    <OnboardingScreen
      screenId="onboarding"
      labelledBy="auth-onboarding-title"
      intro={
        <>
          <div className={styles.brandHeader}>
            <StudioBrandMark size="md" />
            <h1 id="auth-onboarding-title" className="text-heading text-standard">
              {t('auth:onboarding.welcome', 'Welcome, {name}', {
                name: resolveDisplayName(user.name, user.email),
              })}
            </h1>
          </div>
          <p className="text-body text-subtle">
            {t('auth:onboarding.subtitle', 'Create a workspace, or accept an invitation to join an existing one')}
          </p>
        </>
      }
    >
      <div className={styles.form}>
        <Tabs
          variant="segmented"
          size="sm"
          label={t('auth:onboarding.modeLabel', 'Onboarding mode')}
          value={onboardingTab}
          onValueChange={(next) => {
            setOnboardingTab(next);
            setOnboardingError(null);
          }}
          items={[
            {
              value: 'create',
              label: t('auth:workspace.createTitle'),
              tabAttributes: { 'data-auth-action': 'onboarding-tab-create' },
            },
            {
              value: 'join',
              label: t('auth:onboarding.joinExisting', 'Join existing'),
              tabAttributes: { 'data-auth-action': 'onboarding-tab-join' },
            },
          ]}
        />

        {onboardingTab === 'create' ? (
          <form className={styles.form} onSubmit={(e) => void handleCreateOrg(e)}>
            <label className={styles.field}>
              <span className={styles.fieldLabel}>{t('auth:workspace.nameLabel')}</span>
              <Input
                type="text"
                value={orgNameInput}
                onChange={(e) => setOrgNameInput(e.target.value)}
                placeholder={t('auth:onboarding.orgNamePlaceholder', 'e.g. BubAI Team')}
                autoFocus
                data-auth-input="org-name"
              />
            </label>

            {onboardingQuotaError && (
              <QuotaErrorBanner
                message={onboardingQuotaError.message}
                resource={onboardingQuotaError.resource}
                onDismiss={() => setOnboardingQuotaError(null)}
              />
            )}
            {onboardingError && (
              <p className={styles.errorText} role="alert" data-auth-error="">
                {onboardingError}
              </p>
            )}

            <Button
              type="submit"
              variant="primary"
              loading={onboardingBusy}
              data-auth-action="create-org"
            >
              {onboardingBusy
                ? t('common:status.creating', 'Creating...')
                : t('auth:onboarding.createAndEnter', 'Create & open workspace')}
            </Button>
          </form>
        ) : (
          <div className={styles.form}>
            {pendingInvitations.length > 0 && (
              <div className={styles.form} data-pending-invitations-list="">
                <span className={styles.fieldLabel}>
                  {t('auth:onboarding.pendingInvitesFor', 'Pending invitations for {email}', { email: user.email })}
                </span>
                {pendingInvitations.map((inv) => (
                  <div
                    key={inv.id}
                    className={styles.inviteBox}
                    style={{ justifyContent: 'space-between' }}
                  >
                    <div style={{ minWidth: 0 }}>
                      <div className="text-label text-standard">
                        {inv.organizationName || t('auth:onboarding.defaultWorkspaceName', 'BubAI Workspace')}
                      </div>
                      <div className="text-caption text-subtle">
                        {inv.inviterEmail
                          ? t('auth:onboarding.invitedBy', 'From {email} · {role}', {
                              email: inv.inviterEmail,
                              role: formatInviteRole(inv.role),
                            })
                          : t('auth:onboarding.inviteRole', 'Role: {role}', {
                              role: formatInviteRole(inv.role),
                            })}
                      </div>
                    </div>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={onboardingBusy}
                      data-auth-action="accept-pending-invite"
                      data-invitation-id={inv.id}
                      onClick={() => void acceptInvitationById(inv.id)}
                    >
                      {t('auth:onboarding.acceptAndJoin', 'Accept & join')}
                    </Button>
                  </div>
                ))}
                <div className={styles.divider}>{t('auth:onboarding.orUseInviteLink', 'Or use an invitation link')}</div>
              </div>
            )}
            <form className={styles.form} onSubmit={(e) => void handleJoinByInviteCode(e)}>
              <label className={styles.field}>
                <span className={styles.fieldLabel}>{t('auth:onboarding.inviteCodeLabel', 'Invitation link or code')}</span>
                <Input
                  type="text"
                  value={inviteCodeInput}
                  onChange={(e) => setInviteCodeInput(e.target.value)}
                  placeholder={t('auth:onboarding.inviteCodePlaceholder', 'Paste /invite/... link or invitation ID')}
                  autoFocus={pendingInvitations.length === 0}
                  data-auth-input="invite-code"
                />
              </label>

              {onboardingQuotaError && (
                <QuotaErrorBanner
                  message={onboardingQuotaError.message}
                  resource={onboardingQuotaError.resource}
                  onDismiss={() => setOnboardingQuotaError(null)}
                />
              )}
              {onboardingError && (
                <p className={styles.errorText} role="alert" data-auth-error="">
                  {onboardingError}
                </p>
              )}

              <Button
                type="submit"
                variant="primary"
                loading={onboardingBusy}
                data-auth-action="join-org"
              >
                {onboardingBusy
                  ? t('auth:onboarding.joining', 'Joining...')
                  : t('auth:onboarding.acceptAndJoin', 'Accept & join')}
              </Button>
            </form>
          </div>
        )}

        <div className={styles.rowActions}>
          <button
            type="button"
            className={styles.linkButton}
            data-auth-action="onboarding-sign-out"
            onClick={() => void onSignOut()}
          >
            {t('auth:onboarding.signOutWithEmail', 'Sign out ({email})', { email: user.email })}
          </button>
        </div>
      </div>
    </OnboardingScreen>
  );
}
