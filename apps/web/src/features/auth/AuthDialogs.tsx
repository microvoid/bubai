import { useEffect, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Avatar } from '../../design-system/ui/Avatar';
import { Badge } from '../../design-system/ui/Badge';
import { Button } from '../../design-system/ui/Button';
import { Dialog } from '../../design-system/ui/Dialog';
import { Input } from '../../design-system/ui/Input';
import { Select } from '../../design-system/ui/Select';
import { Tabs } from '../../design-system/ui/Tabs';
import { writeClipboardText } from '../../shared/clipboard';
import type { AuthOrgSummary, AuthUserSummary } from './AuthContext';
import { AUTH_SERVER_HTTP, apiFetch, authClient, resolveDisplayName } from './auth-client';
import {
  QuotaErrorBanner,
  extractQuotaErrorFromUnknown,
  parseQuotaErrorResponse,
  type QuotaErrorState,
} from './QuotaErrorBanner';
import { WorkspaceInviteLinksSection } from './WorkspaceInviteLinksSection';
import styles from './IdentitySetup.module.css';

export function ProfileSettingsDialog({
  open,
  user,
  onOpenChange,
  onSaved,
}: {
  open: boolean;
  user: AuthUserSummary | null;
  onOpenChange: (open: boolean) => void;
  onSaved: () => Promise<void>;
}) {
  const { t } = useTranslation(['auth', 'common', 'chat']);
  const [name, setName] = useState(user?.name || '');
  const [image, setImage] = useState(user?.image || '');
  const [uploadingAvatar, setUploadingAvatar] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [quotaError, setQuotaError] = useState<QuotaErrorState | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const editingUserId = useRef<string | null>(null);
  useEffect(() => {
    if (!open || !user) {
      editingUserId.current = null;
      return;
    }
    if (editingUserId.current === user.id) return;
    editingUserId.current = user.id;
    setName(resolveDisplayName(user.name, user.email, ''));
    setImage(user.image || '');
    setError(null);
    setQuotaError(null);
  }, [open, user]);

  const handleAvatarFileChange = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setUploadingAvatar(true);
    setError(null);
    setQuotaError(null);
    try {
      const form = new FormData();
      form.append('scope', 'avatar');
      form.append('file', file);
      const res = await apiFetch(`${AUTH_SERVER_HTTP}/api/uploads`, {
        method: 'POST',
        body: form,
      });
      if (!res.ok) {
        const parsedErr = await parseQuotaErrorResponse(
          res,
          t('auth:profile.avatarUploadFailed', 'Failed to upload avatar'),
        );
        if (parsedErr.isQuota) {
          setQuotaError({ message: parsedErr.message, resource: parsedErr.resource });
        } else {
          setError(parsedErr.message);
        }
        return;
      }
      const data = (await res.json()) as { attachment?: { url?: string } };
      const rawUrl = data.attachment?.url?.trim();
      if (!rawUrl) {
        setError(t('auth:profile.avatarUrlMissing', 'Avatar URL was not returned after upload'));
        return;
      }
      const resolvedUrl = rawUrl.startsWith('http')
        ? rawUrl
        : `${AUTH_SERVER_HTTP.replace(/\/+$/, '')}${rawUrl.startsWith('/') ? '' : '/'}${rawUrl}`;
      setImage(resolvedUrl);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('auth:profile.avatarUploadFailed', 'Failed to upload avatar'));
    } finally {
      setUploadingAvatar(false);
    }
  };

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) {
      setError(t('auth:profile.displayNameRequired', 'Display name cannot be empty'));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await authClient.updateUser({
        name: trimmed,
        image: image.trim() || '',
      });
      if (res.error) {
        setError(res.error.message || t('common:feedback.saveFailed'));
        return;
      }
      await onSaved();
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('common:feedback.saveFailed'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={t('auth:profile.title', 'Profile Settings')}
      size="default"
    >
      <form
        className={styles.form}
        data-profile-settings-dialog=""
        onSubmit={(e) => void handleSave(e)}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
          <Avatar
            src={image.trim() || undefined}
            alt={name || user?.name || ''}
            fallback={name || user?.name || '?'}
            size="large"
          />
          <div style={{ flex: 1, minWidth: 0 }}>
            <div className="text-label text-standard">{name || user?.name}</div>
            <div className="text-caption text-subtle">{user?.email}</div>
            <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
              <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                style={{ display: 'none' }}
                data-auth-input="profile-avatar-file"
                onChange={(e) => void handleAvatarFileChange(e)}
              />
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={uploadingAvatar || busy}
                data-auth-action="upload-avatar"
                onClick={() => fileInputRef.current?.click()}
              >
                {uploadingAvatar ? t('auth:profile.uploading', 'Uploading...') : t('auth:profile.uploadAvatar', 'Upload avatar')}
              </Button>
              {image.trim() && (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  disabled={uploadingAvatar || busy}
                  data-auth-action="remove-avatar"
                  onClick={() => setImage('')}
                >
                  {t('common:actions.remove')}
                </Button>
              )}
            </div>
          </div>
        </div>

        <label className={styles.field}>
          <span className={styles.fieldLabel}>{t('auth:profile.displayNameLabel', 'Display name')}</span>
          <Input
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={t('auth:profile.displayNamePlaceholder', 'Your name')}
            data-auth-input="profile-name"
          />
        </label>

        <label className={styles.field}>
          <span className={styles.fieldLabel}>{t('auth:profile.avatarUrlLabel', 'Avatar URL (optional)')}</span>
          <Input
            type="url"
            value={image}
            onChange={(e) => setImage(e.target.value)}
            placeholder={t('auth:profile.avatarUrlPlaceholder', 'https://... or upload an image above')}
            data-auth-input="profile-avatar"
          />
        </label>

        <label className={styles.field}>
          <span className={styles.fieldLabel}>{t('auth:profile.emailReadOnlyLabel', 'Email (read-only)')}</span>
          <Input type="email" value={user?.email || ''} disabled />
        </label>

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

        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
            {t('common:actions.cancel')}
          </Button>
          <Button
            type="submit"
            variant="primary"
            loading={busy}
            data-auth-action="save-profile"
          >
            {busy ? t('common:status.saving', 'Saving...') : t('common:actions.save')}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

interface OrgMemberRow {
  id: string;
  role: string;
  userId: string;
  user?: {
    id: string;
    name: string;
    email: string;
    image?: string | null;
    kind?: 'HUMAN' | 'BOT' | string;
  };
}

interface OrgInvitationRow {
  id: string;
  email: string;
  role?: string | null;
  status: string;
}

export function CommunityMembersDialog({
  open,
  activeOrg,
  currentUserId,
  onOpenChange,
}: {
  open: boolean;
  activeOrg: AuthOrgSummary | null;
  currentUserId?: string | null;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranslation(['auth', 'common', 'chat']);
  const [tab, setTab] = useState<'members' | 'invites'>('members');
  const [members, setMembers] = useState<OrgMemberRow[]>([]);
  const [invitations, setInvitations] = useState<OrgInvitationRow[]>([]);
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteRole, setInviteRole] = useState<'member' | 'admin'>('member');
  const [lastInviteLink, setLastInviteLink] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [copiedLastInvite, setCopiedLastInvite] = useState(false);
  const [rosterLoading, setRosterLoading] = useState(false);
  const [rosterError, setRosterError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [quotaError, setQuotaError] = useState<QuotaErrorState | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const lastInviteCopyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      if (lastInviteCopyTimerRef.current !== null) {
        window.clearTimeout(lastInviteCopyTimerRef.current);
      }
    };
  }, []);

  const formatMemberRole = (role: string | null | undefined) => {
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

  const loadRoster = async () => {
    if (!activeOrg) return;
    setRosterLoading(true);
    setRosterError(null);
    try {
      const res = await authClient.organization.getFullOrganization({
        query: { organizationId: activeOrg.id },
      });
      if (res.error) {
        setRosterError(
          res.error.message ||
            t('auth:members.loadFailed', 'Failed to load members and invitations.'),
        );
        return;
      }
      if (res.data) {
        const full = res.data as {
          members?: OrgMemberRow[];
          invitations?: OrgInvitationRow[];
        };
        setMembers(full.members || []);
        setInvitations((full.invitations || []).filter((i) => i.status === 'pending'));
      }
    } catch (err) {
      setRosterError(
        err instanceof Error
          ? err.message
          : t('auth:members.loadFailed', 'Failed to load members and invitations.'),
      );
    } finally {
      setRosterLoading(false);
    }
  };

  useEffect(() => {
    if (open && activeOrg) {
      setError(null);
      setQuotaError(null);
      setLastInviteLink(null);
      setCopiedLastInvite(false);
      void loadRoster();
    }
  }, [open, activeOrg?.id]);

  const currentMember = members.find((m) => m.userId === currentUserId);
  const canManageMembers =
    currentMember?.role === 'owner' || currentMember?.role === 'admin';
  const isBotMember = (m: OrgMemberRow) =>
    m.user?.kind === 'BOT' || Boolean(m.user?.email?.endsWith('@bot.bubai.local'));
  const humanMembers = members.filter((m) => !isBotMember(m));
  const botMembers = members.filter((m) => isBotMember(m));

  const handleInvite = async (e: FormEvent) => {
    e.preventDefault();
    const email = inviteEmail.trim().toLowerCase();
    if (!activeOrg || !email || !email.includes('@')) {
      setError(t('auth:members.invalidInviteEmail', 'Please enter a valid email address to invite'));
      return;
    }
    setBusy(true);
    setError(null);
    setQuotaError(null);
    try {
      const res = await authClient.organization.inviteMember({
        organizationId: activeOrg.id,
        email,
        role: inviteRole,
      });
      if (res.error || !res.data) {
        const quota = extractQuotaErrorFromUnknown(res.error);
        if (quota) {
          setQuotaError(quota);
        } else {
          setError(res.error?.message || t('auth:members.inviteFailed', 'Failed to send invitation'));
        }
        return;
      }
      const id = (res.data as { id: string }).id;
      const link = `${window.location.origin}/invite/${encodeURIComponent(id)}`;
      setLastInviteLink(link);
      setInviteEmail('');
      await loadRoster();
    } catch (err) {
      const quota = extractQuotaErrorFromUnknown(err);
      if (quota) {
        setQuotaError(quota);
      } else {
        setError(err instanceof Error ? err.message : t('auth:members.inviteFailed', 'Failed to send invitation'));
      }
    } finally {
      setBusy(false);
    }
  };

  const handleUpdateMemberRole = async (memberId: string, role: 'member' | 'admin') => {
    if (!activeOrg) return;
    setBusy(true);
    setError(null);
    try {
      const res = await authClient.organization.updateMemberRole({
        organizationId: activeOrg.id,
        memberId,
        role,
      });
      if (res.error) {
        setError(res.error.message || t('auth:members.updateRoleFailed', 'Failed to update role'));
        return;
      }
      await loadRoster();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('auth:members.updateRoleFailed', 'Failed to update role'));
    } finally {
      setBusy(false);
    }
  };

  const handleRemoveMember = async (memberId: string) => {
    if (!activeOrg) return;
    setBusy(true);
    setError(null);
    try {
      const res = await authClient.organization.removeMember({
        organizationId: activeOrg.id,
        memberIdOrEmail: memberId,
      });
      if (res.error) {
        setError(res.error.message || t('auth:members.removeFailed', 'Failed to remove member'));
        return;
      }
      await loadRoster();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('auth:members.removeFailed', 'Failed to remove member'));
    } finally {
      setBusy(false);
    }
  };

  const handleCancelInvite = async (invitationId: string) => {
    setBusy(true);
    try {
      await authClient.organization.cancelInvitation({ invitationId });
      await loadRoster();
    } finally {
      setBusy(false);
    }
  };

  const copyLink = async (id: string) => {
    const link = `${window.location.origin}/invite/${encodeURIComponent(id)}`;
    await writeClipboardText(link).catch(() => undefined);
    setCopiedId(id);
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedId((cur) => (cur === id ? null : cur));
      copyTimerRef.current = null;
    }, 2000);
  };

  const copyLastInviteLink = async (link: string) => {
    await writeClipboardText(link).catch(() => undefined);
    setCopiedLastInvite(true);
    if (lastInviteCopyTimerRef.current !== null) {
      window.clearTimeout(lastInviteCopyTimerRef.current);
    }
    lastInviteCopyTimerRef.current = window.setTimeout(() => {
      setCopiedLastInvite(false);
      lastInviteCopyTimerRef.current = null;
    }, 2000);
  };

  const renderMemberRow = (m: OrgMemberRow) => {
    const isBot = isBotMember(m);
    const isSelf = currentUserId != null && m.userId === currentUserId;
    const canEditRow = canManageMembers && !isSelf && m.role !== 'owner';
    return (
      <div
        key={m.id}
        data-member-row={m.user?.email || m.userId}
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 10,
          padding: '6px 8px',
          borderRadius: 8,
        }}
      >
        <Avatar
          src={m.user?.image || undefined}
          alt={m.user?.name || m.userId}
          fallback={m.user?.name || m.userId}
          size="small"
        />
        <div style={{ flex: 1, minWidth: 0 }}>
          <div className="text-body text-standard" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <span>{m.user?.name || m.user?.email?.split('@')[0] || m.userId}</span>
            {isBot && <Badge tone="neutral">BOT</Badge>}
          </div>
          {m.user?.email && (
            <div className="text-caption text-subtle">{m.user.email}</div>
          )}
        </div>
        {canEditRow ? (
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <Select
              variant="compact"
              size="xs"
              label={t('auth:members.memberRoleLabel', 'Member role')}
              value={m.role === 'admin' ? 'admin' : 'member'}
              disabled={busy}
              triggerAttributes={{ 'data-member-role-select': '' }}
              groups={[
                {
                  label: '',
                  options: [
                    { value: 'member', label: t('auth:members.roleMember', 'Member') },
                    { value: 'admin', label: t('auth:members.roleAdmin', 'Admin') },
                  ],
                },
              ]}
              onValueChange={(next) =>
                void handleUpdateMemberRole(m.id, next as 'member' | 'admin')
              }
            />
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={busy}
              data-member-remove=""
              onClick={() => void handleRemoveMember(m.id)}
            >
              {t('common:actions.remove')}
            </Button>
          </div>
        ) : (
          <Badge tone="neutral">{formatMemberRole(m.role)}</Badge>
        )}
      </div>
    );
  };

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={t('auth:members.dialogTitle', '{name} · Members & Invites', {
        name: activeOrg?.name || t('common:nav.workspace'),
      })}
      size="default"
    >
      <div className={styles.form} data-community-members-dialog="">
        <form onSubmit={(e) => void handleInvite(e)} className={styles.inviteForm}>
          <div className={styles.inviteEmailWrap}>
            <Input
              type="email"
              aria-label={t('common:a11y.inviteEmail', 'Email address to invite')}
              value={inviteEmail}
              onChange={(e) => setInviteEmail(e.target.value)}
              placeholder={t('auth:members.inviteEmailPlaceholder', 'Enter email to invite...')}
              data-auth-input="invite-email"
            />
          </div>
          <Select
            variant="compact"
            size="md"
            label={t('auth:members.inviteRoleLabel', 'Invite role')}
            value={inviteRole}
            triggerAttributes={{ 'data-auth-input': 'invite-role' }}
            groups={[
              {
                label: '',
                options: [
                  { value: 'member', label: t('auth:members.roleMember', 'Member') },
                  { value: 'admin', label: t('auth:members.roleAdmin', 'Admin') },
                ],
              },
            ]}
            onValueChange={(next) => setInviteRole(next as 'member' | 'admin')}
          />
          <Button
            type="submit"
            variant="primary"
            loading={busy}
            data-auth-action="send-invite"
          >
            {busy ? t('auth:members.sending', 'Sending...') : t('auth:members.invite', 'Invite')}
          </Button>
        </form>

        {lastInviteLink && (
          <div
            className={styles.inviteBox}
            data-invite-link={lastInviteLink}
            style={{ justifyContent: 'space-between' }}
          >
            <span
              className="text-caption text-standard"
              style={{
                flex: '1 1 180px',
                minWidth: 0,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {t('auth:members.inviteCreated', 'Invitation created: {link}', { link: lastInviteLink })}
            </span>
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={() => void copyLastInviteLink(lastInviteLink)}
            >
              {copiedLastInvite ? t('common:actions.copied') : t('chat:message.copyLink')}
            </Button>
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

        <Tabs
          variant="segmented"
          size="sm"
          label={t('auth:members.sectionsLabel', 'Community sections')}
          value={tab}
          onValueChange={setTab}
          items={[
            {
              value: 'members',
              label: t('auth:members.membersTab', 'Members ({count})', { count: members.length }),
              tabAttributes: { 'data-community-tab': 'members' },
            },
            {
              value: 'invites',
              label: t('auth:members.pendingInvitesTab', 'Pending invites ({count})', { count: invitations.length }),
              tabAttributes: { 'data-community-tab': 'invites' },
            },
          ]}
        />

        {rosterError ? (
          <div className={styles.rosterErrorRow} role="alert">
            <span className={styles.errorText}>{rosterError}</span>
            <Button
              type="button"
              size="xs"
              variant="outline"
              loading={rosterLoading}
              onClick={() => void loadRoster()}
            >
              {t('common:actions.retry', 'Retry')}
            </Button>
          </div>
        ) : rosterLoading && members.length === 0 && invitations.length === 0 ? (
          <p className="text-caption text-subtle" style={{ textAlign: 'center', padding: 16, margin: 0 }}>
            {t('common:status.loading', 'Loading...')}
          </p>
        ) : tab === 'members' ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12, maxHeight: 280, overflowY: 'auto' }}>
            <div data-members-group="humans" style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <div className="text-caption text-subtle" style={{ padding: '0 8px' }}>
                {t('auth:members.humanMembers', 'Human members ({count})', { count: humanMembers.length })}
              </div>
              {humanMembers.map(renderMemberRow)}
            </div>
            {botMembers.length > 0 && (
              <div data-members-group="bots" style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                <div className="text-caption text-subtle" style={{ padding: '0 8px' }}>
                  {t('auth:members.botMembers', 'Bots ({count})', { count: botMembers.length })}
                </div>
                {botMembers.map(renderMemberRow)}
              </div>
            )}
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8, maxHeight: 280, overflowY: 'auto' }}>
            {invitations.length === 0 ? (
              <p className="text-caption text-subtle" style={{ textAlign: 'center', padding: 16 }}>
                {t('auth:members.noPendingInvites', 'No pending invitations')}
              </p>
            ) : (
              invitations.map((inv) => (
                <div
                  key={inv.id}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    flexWrap: 'wrap',
                    gap: 8,
                    padding: '6px 8px',
                    borderRadius: 8,
                  }}
                >
                  <div style={{ flex: '1 1 160px', minWidth: 0 }}>
                    <div className="text-body text-standard" style={{ overflowWrap: 'anywhere' }}>{inv.email}</div>
                    <div className="text-caption text-subtle">{formatMemberRole(inv.role)}</div>
                  </div>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    onClick={() => void copyLink(inv.id)}
                  >
                    {copiedId === inv.id ? t('common:actions.copied') : t('chat:message.copyLink')}
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    onClick={() => void handleCancelInvite(inv.id)}
                  >
                    {t('auth:members.revokeInvite', 'Revoke')}
                  </Button>
                </div>
              ))
            )}
          </div>
        )}

        <WorkspaceInviteLinksSection
          open={open}
          organizationId={activeOrg?.id ?? null}
          visible={canManageMembers}
        />

        <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
          <Button
            type="button"
            variant="outline"
            data-auth-action="close-community-members"
            onClick={() => onOpenChange(false)}
          >
            {t('common:actions.close')}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

export function CreateCommunityDialog({
  open,
  onOpenChange,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: (orgId: string) => Promise<void>;
}) {
  const { t } = useTranslation(['auth', 'common']);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [quotaError, setQuotaError] = useState<QuotaErrorState | null>(null);

  useEffect(() => {
    if (open) {
      setName('');
      setError(null);
      setQuotaError(null);
    }
  }, [open]);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) {
      setError(t('auth:workspace.nameRequired', 'Please enter a workspace name'));
      return;
    }
    setBusy(true);
    setError(null);
    setQuotaError(null);
    try {
      const slugBase = trimmed
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '');
      const slug = `${slugBase || 'community'}-${Math.random().toString(36).slice(2, 6)}`;
      const res = await authClient.organization.create({ name: trimmed, slug });
      if (res.error || !res.data) {
        const quota = extractQuotaErrorFromUnknown(res.error);
        if (quota) {
          setQuotaError(quota);
        } else {
          setError(res.error?.message || t('auth:workspace.createFailed', 'Failed to create workspace'));
        }
        return;
      }
      await onCreated((res.data as { id: string }).id);
      onOpenChange(false);
    } catch (err) {
      const quota = extractQuotaErrorFromUnknown(err);
      if (quota) {
        setQuotaError(quota);
      } else {
        setError(err instanceof Error ? err.message : t('auth:workspace.createFailed', 'Failed to create workspace'));
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange} title={t('auth:workspace.createTitle')} size="compact">
      <form className={styles.form} onSubmit={(e) => void handleSubmit(e)}>
        <label className={styles.field}>
          <span className={styles.fieldLabel}>{t('auth:workspace.nameLabel')}</span>
          <Input
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={t('auth:workspace.createPlaceholder', 'e.g. Personal Lab')}
            autoFocus
            data-auth-input="new-org-name"
          />
        </label>
        {quotaError && (
          <QuotaErrorBanner
            message={quotaError.message}
            resource={quotaError.resource}
            onDismiss={() => setQuotaError(null)}
          />
        )}
        {error && <p className={styles.errorText} role="alert">{error}</p>}
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
            {t('common:actions.cancel')}
          </Button>
          <Button type="submit" variant="primary" loading={busy} data-auth-action="submit-create-org">
            {busy ? t('common:status.creating', 'Creating...') : t('common:actions.create')}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
