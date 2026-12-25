import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  CheckIcon,
  CopyIcon,
  LinkIcon,
  PlusIcon,
  SlidersHorizontalIcon,
} from '../../design-system/icons';
import { Button } from '../../design-system/ui/Button';
import { Select } from '../../design-system/ui/Select';
import { writeClipboardText } from '../../shared/clipboard';
import styles from './IdentitySetup.module.css';
import {
  buildInviteLinkUrl,
  createWorkspaceInviteLink,
  listWorkspaceInviteLinks,
  revokeWorkspaceInviteLink,
  type WorkspaceInviteLinkItem,
} from './invite-links-api';
import { QuotaErrorBanner, type QuotaErrorState } from './QuotaErrorBanner';

type ExpiryChoice = '24' | '168' | '720' | 'never';
type MaxUsesChoice = 'unlimited' | '1' | '5' | '10' | '25';

function expiryChoiceToHours(choice: ExpiryChoice): number | null {
  if (choice === 'never') return null;
  return Number(choice);
}

function maxUsesChoiceToNumber(choice: MaxUsesChoice): number | null {
  if (choice === 'unlimited') return null;
  return Number(choice);
}

export function WorkspaceInviteLinksSection({
  open,
  organizationId,
  visible,
}: {
  open: boolean;
  organizationId: string | null;
  visible: boolean;
}) {
  const { t } = useTranslation(['auth', 'common']);
  const [links, setLinks] = useState<WorkspaceInviteLinkItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [creating, setCreating] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [showOptions, setShowOptions] = useState(false);
  const [role, setRole] = useState<'member' | 'admin'>('member');
  const [expiry, setExpiry] = useState<ExpiryChoice>('168');
  const [maxUses, setMaxUses] = useState<MaxUsesChoice>('unlimited');
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [quotaError, setQuotaError] = useState<QuotaErrorState | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const loadSeqRef = useRef(0);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const loadLinks = useCallback(async (orgId: string) => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      const result = await listWorkspaceInviteLinks(
        orgId,
        t('auth:inviteLinks.loadFailed', 'Failed to load invite links.'),
      );
      if (seq !== loadSeqRef.current) return;
      if (!result.ok) {
        setError(result.message);
        return;
      }
      setLinks(result.data);
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      setError(
        err instanceof Error
          ? err.message
          : t('auth:inviteLinks.loadFailed', 'Failed to load invite links.'),
      );
    } finally {
      if (seq === loadSeqRef.current) {
        setLoading(false);
      }
    }
  }, [t]);

  useEffect(() => {
    if (!open || !visible || !organizationId) {
      loadSeqRef.current += 1;
      setLinks([]);
      setLoading(false);
      if (!open) {
        setShowOptions(false);
        setError(null);
        setQuotaError(null);
        setCopiedId(null);
      }
      return;
    }
    setLinks([]);
    void loadLinks(organizationId);
  }, [open, visible, organizationId, loadLinks]);

  if (!visible || !organizationId) {
    return null;
  }

  const markCopied = (id: string) => {
    setCopiedId(id);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedId((current) => (current === id ? null : current));
      copyTimerRef.current = null;
    }, 2200);
  };

  const handleCopy = async (link: WorkspaceInviteLinkItem) => {
    const url = buildInviteLinkUrl(link.token);
    await writeClipboardText(url).catch(() => undefined);
    markCopied(link.id);
  };

  const handleCreate = async (useCustomOptions: boolean) => {
    if (creating) return;
    setCreating(true);
    setError(null);
    setQuotaError(null);
    try {
      const result = await createWorkspaceInviteLink(
        {
          organizationId,
          role: useCustomOptions ? role : 'member',
          expiresInHours: useCustomOptions ? expiryChoiceToHours(expiry) : 168,
          maxUses: useCustomOptions ? maxUsesChoiceToNumber(maxUses) : null,
        },
        t('auth:inviteLinks.createFailed', 'Failed to create invite link.'),
      );
      if (!result.ok) {
        if (result.quota) {
          setQuotaError(result.quota);
        } else {
          setError(result.message);
        }
        return;
      }
      const created = result.data;
      setLinks((prev) => [created, ...prev.filter((item) => item.id !== created.id)]);
      setShowOptions(false);
      const url = buildInviteLinkUrl(created.token);
      await writeClipboardText(url).catch(() => undefined);
      markCopied(created.id);
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : t('auth:inviteLinks.createFailed', 'Failed to create invite link.'),
      );
    } finally {
      setCreating(false);
    }
  };

  const handleRevoke = async (id: string) => {
    if (revokingId) return;
    setRevokingId(id);
    setError(null);
    try {
      const result = await revokeWorkspaceInviteLink(
        id,
        organizationId,
        t('auth:inviteLinks.revokeFailed', 'Failed to revoke invite link.'),
      );
      if (!result.ok) {
        setError(result.message);
        return;
      }
      setLinks((prev) => prev.filter((item) => item.id !== id));
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : t('auth:inviteLinks.revokeFailed', 'Failed to revoke invite link.'),
      );
    } finally {
      setRevokingId(null);
    }
  };

  const formatMeta = (link: WorkspaceInviteLinkItem) => {
    const roleLabel =
      link.role === 'admin'
        ? t('auth:members.roleAdmin', 'Admin')
        : t('auth:members.roleMember', 'Member');
    const usageLabel =
      link.maxUses !== null
        ? t('auth:inviteLinks.usedLimited', 'Used {used}/{max}', {
            used: link.useCount,
            max: link.maxUses,
          })
        : t('auth:inviteLinks.usedUnlimited', 'Used {count} times', {
            count: link.useCount,
          });
    let expiryLabel: string;
    if (!link.expiresAt) {
      expiryLabel = t('auth:inviteLinks.neverExpiresMeta', 'Never expires');
    } else {
      const remainingMs = new Date(link.expiresAt).getTime() - Date.now();
      const remainingHours = Math.ceil(remainingMs / 3_600_000);
      if (remainingHours <= 1) {
        expiryLabel = t('auth:inviteLinks.expiresSoon', 'Expires soon');
      } else if (remainingHours < 48) {
        expiryLabel = t('auth:inviteLinks.expiresInHours', 'Expires in {hours} hours', {
          hours: remainingHours,
        });
      } else {
        const remainingDays = Math.ceil(remainingMs / 86_400_000);
        expiryLabel = t('auth:inviteLinks.expiresInDays', 'Expires in {days} days', {
          days: remainingDays,
        });
      }
    }
    return t('auth:inviteLinks.metaPattern', '{role} · {usage} · {expiry}', {
      role: roleLabel,
      usage: usageLabel,
      expiry: expiryLabel,
    });
  };

  const hasLinks = links.length > 0;

  return (
    <section
      className={styles.inviteLinksSection}
      data-invite-links-section=""
      aria-label={t('auth:inviteLinks.title', 'Invite links')}
    >
      <div className={styles.inviteLinksHeader}>
        <div className={styles.inviteLinksHeading}>
          <span className={styles.inviteLinksTitleRow}>
            <LinkIcon size={15} className={styles.inviteLinksTitleIcon} aria-hidden="true" />
            <span className="text-label text-standard">
              {t('auth:inviteLinks.title', 'Invite links')}
            </span>
          </span>
          {!hasLinks && !showOptions && (
            <span className="text-caption text-subtle">
              {t(
                'auth:inviteLinks.description',
                'Share a link so teammates can join directly.',
              )}
            </span>
          )}
        </div>

        <div className={styles.inviteLinksHeaderActions}>
          {hasLinks ? (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={creating}
              aria-expanded={showOptions}
              data-auth-action="toggle-invite-link-options"
              onClick={() => setShowOptions((prev) => !prev)}
            >
              <span className={styles.inviteLinkActionLabel}>
                {!showOptions && <PlusIcon size={13} aria-hidden="true" />}
                <span>
                  {showOptions
                    ? t('auth:inviteLinks.hideOptions', 'Hide options')
                    : t('auth:inviteLinks.newLink', 'New link')}
                </span>
              </span>
            </Button>
          ) : (
            <>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={creating}
                aria-expanded={showOptions}
                data-auth-action="toggle-invite-link-options"
                onClick={() => setShowOptions((prev) => !prev)}
              >
                <span className={styles.inviteLinkActionLabel}>
                  {!showOptions && <SlidersHorizontalIcon size={13} aria-hidden="true" />}
                  <span>
                    {showOptions
                      ? t('auth:inviteLinks.hideOptions', 'Hide options')
                      : t('auth:inviteLinks.customize', 'Customize')}
                  </span>
                </span>
              </Button>
              {!showOptions && (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  loading={creating}
                  data-auth-action="create-invite-link"
                  onClick={() => void handleCreate(false)}
                >
                  <span className={styles.inviteLinkActionLabel}>
                    {!creating && <LinkIcon size={13} aria-hidden="true" />}
                    <span>
                      {creating
                        ? t('auth:inviteLinks.creating', 'Creating...')
                        : t('auth:inviteLinks.createDefault', 'Create invite link')}
                    </span>
                  </span>
                </Button>
              )}
            </>
          )}
        </div>
      </div>

      {showOptions && (
        <div
          className={styles.inviteLinksComposer}
          data-invite-link-options=""
        >
          <div className={styles.inviteLinksOptionsGrid}>
            <Select
              variant="field"
              label={t('auth:inviteLinks.roleLabel', 'Role')}
              value={role}
              disabled={creating}
              triggerAttributes={{ 'data-auth-input': 'invite-link-role' }}
              groups={[
                {
                  label: '',
                  options: [
                    { value: 'member', label: t('auth:members.roleMember', 'Member') },
                    { value: 'admin', label: t('auth:members.roleAdmin', 'Admin') },
                  ],
                },
              ]}
              onValueChange={(next) => setRole(next as 'member' | 'admin')}
            />
            <Select
              variant="field"
              label={t('auth:inviteLinks.expiryLabel', 'Expires')}
              value={expiry}
              disabled={creating}
              triggerAttributes={{ 'data-auth-input': 'invite-link-expiry' }}
              groups={[
                {
                  label: '',
                  options: [
                    { value: '24', label: t('auth:inviteLinks.expiry24h', '24 hours') },
                    { value: '168', label: t('auth:inviteLinks.expiry7d', '7 days') },
                    { value: '720', label: t('auth:inviteLinks.expiry30d', '30 days') },
                    { value: 'never', label: t('auth:inviteLinks.expiryNever', 'Never expires') },
                  ],
                },
              ]}
              onValueChange={(next) => setExpiry(next as ExpiryChoice)}
            />
            <Select
              variant="field"
              label={t('auth:inviteLinks.maxUsesLabel', 'Max uses')}
              value={maxUses}
              disabled={creating}
              triggerAttributes={{ 'data-auth-input': 'invite-link-max-uses' }}
              groups={[
                {
                  label: '',
                  options: [
                    {
                      value: 'unlimited',
                      label: t('auth:inviteLinks.maxUsesUnlimited', 'Unlimited'),
                    },
                    {
                      value: '1',
                      label: t('auth:inviteLinks.maxUsesCount', '1 use', { count: 1 }),
                    },
                    {
                      value: '5',
                      label: t('auth:inviteLinks.maxUsesCount', '5 uses', { count: 5 }),
                    },
                    {
                      value: '10',
                      label: t('auth:inviteLinks.maxUsesCount', '10 uses', { count: 10 }),
                    },
                    {
                      value: '25',
                      label: t('auth:inviteLinks.maxUsesCount', '25 uses', { count: 25 }),
                    },
                  ],
                },
              ]}
              onValueChange={(next) => setMaxUses(next as MaxUsesChoice)}
            />
          </div>
          <div className={styles.inviteLinksComposerActions}>
            <Button
              type="button"
              size="xs"
              variant="outline"
              loading={creating}
              data-auth-action="create-invite-link"
              onClick={() => void handleCreate(true)}
            >
              <span className={styles.inviteLinkActionLabel}>
                {!creating && <LinkIcon size={13} aria-hidden="true" />}
                <span>
                  {creating
                    ? t('auth:inviteLinks.creating', 'Creating...')
                    : t('auth:inviteLinks.generateLink', 'Generate & copy')}
                </span>
              </span>
            </Button>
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

      {error && (
        <p className={styles.errorText} role="alert">
          {error}
        </p>
      )}

      <span className="sr-only" aria-live="polite">
        {copiedId ? t('auth:inviteLinks.copiedAnnouncement', 'Invite link copied to clipboard') : ''}
      </span>

      {loading && !hasLinks ? (
        <div className={styles.inviteLinksSkeleton} aria-busy="true" aria-label={t('common:status.loading', 'Loading...')}>
          <div className={styles.inviteLinksSkeletonBar} />
        </div>
      ) : hasLinks ? (
        <div
          className={styles.inviteLinksList}
          role="list"
          aria-label={t('auth:inviteLinks.listLabel', 'Active invite links')}
        >
          {links.map((link) => {
            const url = buildInviteLinkUrl(link.token);
            const isCopied = copiedId === link.id;
            const isRevoking = revokingId === link.id;
            return (
              <div
                key={link.id}
                role="listitem"
                className={styles.inviteLinkRow}
                data-invite-link-row={link.id}
              >
                <div className={styles.inviteLinkBar}>
                  <span
                    className={styles.inviteLinkUrl}
                    title={url}
                    data-invite-link-url={url}
                  >
                    {url}
                  </span>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={isRevoking}
                    data-auth-action="copy-invite-link"
                    data-copied={isCopied ? 'true' : undefined}
                    onClick={() => void handleCopy(link)}
                  >
                    <span className={isCopied ? styles.inviteLinkCopiedLabel : styles.inviteLinkActionLabel}>
                      {isCopied ? (
                        <CheckIcon size={13} aria-hidden="true" />
                      ) : (
                        <CopyIcon size={13} aria-hidden="true" />
                      )}
                      <span>
                        {isCopied
                          ? t('auth:inviteLinks.copied', 'Copied')
                          : t('auth:inviteLinks.copy', 'Copy')}
                      </span>
                    </span>
                  </Button>
                </div>
                <div className={styles.inviteLinkFooter}>
                  <span className={styles.inviteLinkMeta}>{formatMeta(link)}</span>
                  <button
                    type="button"
                    className={styles.inviteLinkRevokeBtn}
                    disabled={isRevoking || Boolean(revokingId && !isRevoking)}
                    data-auth-action="revoke-invite-link"
                    onClick={() => void handleRevoke(link.id)}
                  >
                    {isRevoking
                      ? t('auth:inviteLinks.revoking', 'Revoking...')
                      : t('auth:inviteLinks.revoke', 'Revoke')}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      ) : null}
    </section>
  );
}
