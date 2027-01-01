import { useCallback, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  evaluateSiteSecurityWarnings,
  type SiteSecurityWarning,
  type SiteVisibility,
} from '@bubx/bot-adapters/workshop';
import {
  ArrowCounterClockwiseIcon,
  ArrowsClockwiseIcon,
  ArrowUpRightIcon,
  CheckIcon,
  CopyIcon,
  DatabaseIcon,
  GlobeIcon,
  PlusIcon,
  TrashIcon,
  WarningCircleIcon,
} from '../../../design-system/icons';
import { AlertDialog } from '../../../design-system/ui/AlertDialog';
import { Button } from '../../../design-system/ui/Button';
import { Dialog } from '../../../design-system/ui/Dialog';
import { EmptyState } from '../../../design-system/ui/EmptyState';
import { IconButton } from '../../../design-system/ui/IconButton';
import { Input } from '../../../design-system/ui/Input';
import { SearchField } from '../../../design-system/ui/SearchField';
import { Select } from '../../../design-system/ui/Select';
import { Textarea } from '../../../design-system/ui/Textarea';
import { writeClipboardText } from '../../../shared/clipboard';
import {
  deleteSite,
  fetchSiteDeployments,
  formatBytesCompact,
  publishStarterSite,
  rollbackSite,
  updateSite,
  type SiteDeploymentItem,
  type SiteItem,
} from './site-api';
import styles from './SiteWorkspace.module.css';

const DEFAULT_STARTER_SCHEMA = `CREATE TABLE IF NOT EXISTS items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);`;

function buildStarterHtml(name: string): string {
  const safeName = name.replace(/[<>&"]/g, '');
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${safeName}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, sans-serif; max-width: 720px; margin: 48px auto; padding: 0 20px; color: #18181b; }
    h1 { font-size: 22px; margin: 0 0 8px; }
    p { color: #52525b; font-size: 14px; }
    ul { list-style: none; padding: 0; margin-top: 20px; border-top: 1px solid #e4e4e7; }
    li { padding: 10px 0; border-bottom: 1px solid #e4e4e7; display: flex; justify-content: space-between; font-size: 14px; }
    .badge { font-family: ui-monospace, monospace; font-size: 12px; color: #0f766e; }
  </style>
</head>
<body>
  <h1>${safeName}</h1>
  <p>Published via BubAI Site Hosting with isolated SQLite.</p>
  <ul id="list"><li>Loading…</li></ul>
  <script src="./_bub/sdk.js"></script>
  <script>
    bubSite.table('items').list({ limit: 50 }).then(function (res) {
      var el = document.getElementById('list');
      el.textContent = '';
      if (!res.rows || !res.rows.length) {
        var empty = document.createElement('li');
        empty.textContent = 'No rows yet. Add data in Workshop Database Studio or via bub site db.';
        el.appendChild(empty);
        return;
      }
      res.rows.forEach(function (r) {
        var li = document.createElement('li');
        var titleSpan = document.createElement('span');
        titleSpan.textContent = String(r.title || '');
        var statusSpan = document.createElement('span');
        statusSpan.className = 'badge';
        statusSpan.textContent = String(r.status || '');
        li.appendChild(titleSpan);
        li.appendChild(statusSpan);
        el.appendChild(li);
      });
    }).catch(function (err) {
      var el = document.getElementById('list');
      el.textContent = '';
      var li = document.createElement('li');
      li.textContent = err && err.message ? err.message : 'Failed to load rows';
      el.appendChild(li);
    });
  </script>
</body>
</html>`;
}

export function SiteListTab({
  serverHttp,
  sites,
  loading,
  defaultVisibility,
  onReload,
  onOpenDatabase,
}: {
  serverHttp: string;
  sites: readonly SiteItem[];
  loading: boolean;
  defaultVisibility: SiteVisibility;
  onReload: () => Promise<void>;
  onOpenDatabase: (siteId: string) => void;
}) {
  const { t } = useTranslation(['agents', 'common']);
  const [search, setSearch] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [banner, setBanner] = useState<{ tone: 'info' | 'warning' | 'error'; text: string } | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [newSlug, setNewSlug] = useState('');
  const [newName, setNewName] = useState('');
  const [newVis, setNewVis] = useState<SiteVisibility>(defaultVisibility);
  const [newSchema, setNewSchema] = useState(DEFAULT_STARTER_SCHEMA);
  const [creating, setCreating] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<SiteItem | null>(null);
  const [historySiteId, setHistorySiteId] = useState<string | null>(null);
  const [deployments, setDeployments] = useState<SiteDeploymentItem[]>([]);
  const [loadingHistory, setLoadingHistory] = useState(false);

  const openCreateDialog = useCallback(() => {
    setNewVis(defaultVisibility);
    setCreateOpen(true);
  }, [defaultVisibility]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return sites;
    return sites.filter(
      (s) =>
        s.name.toLowerCase().includes(q) ||
        s.slug.toLowerCase().includes(q) ||
        s.visibility.toLowerCase().includes(q),
    );
  }, [sites, search]);

  const handleCopy = useCallback(async (key: string, text: string) => {
    await writeClipboardText(text);
    setCopiedId(key);
    window.setTimeout(() => setCopiedId((prev) => (prev === key ? null : prev)), 1800);
  }, []);

  const formatRiskText = useCallback(
    (warning: SiteSecurityWarning): string => {
      const tables = warning.targets.join(', ');
      switch (warning.code) {
        case 'EXTERNAL_DEFAULT_READ':
          return t(
            'agents:workshop.site.security.externalDefaultRead',
            'All tables readable by anyone (defaultRead: true)',
          );
        case 'EXTERNAL_PUBLIC_FORM_READ':
          return t(
            'agents:workshop.site.security.externalPublicFormRead',
            'Form data publicly readable: {tables}',
            { tables },
          );
        case 'EXTERNAL_ANON_MUTATION':
          return t(
            'agents:workshop.site.security.externalAnonMutation',
            'Anyone can edit/delete rows: {tables}',
            { tables },
          );
        case 'EXTERNAL_PUBLIC_TABLE_READ':
          return t(
            'agents:workshop.site.security.externalPublicTableRead',
            'Publicly readable tables: {tables}',
            { tables },
          );
        case 'EXTERNAL_ANON_UNRESTRICTED_INSERT':
          return t(
            'agents:workshop.site.security.externalAnonUnrestrictedInsert',
            'Unrestricted anonymous insert: {tables}',
            { tables },
          );
      }
    },
    [t],
  );

  const handleVisibilityChange = async (site: SiteItem, next: SiteVisibility) => {
    setBusyId(site.id);
    setBanner(null);
    try {
      const updated = await updateSite(serverHttp, site.id, { visibility: next });
      await onReload();
      const warnings = updated.securityWarnings ?? evaluateSiteSecurityWarnings(updated.visibility, updated.dbPolicy);
      const topHigh = warnings.find((w) => w.severity === 'high');
      if (topHigh) {
        setBanner({
          tone: 'error',
          text: t(
            'agents:workshop.site.security.visibilityRiskBanner',
            '"{name}" is now externally accessible with open database permissions: {detail}',
            { name: updated.name, detail: formatRiskText(topHigh) },
          ),
        });
      }
    } catch (err) {
      setBanner({ tone: 'error', text: err instanceof Error ? err.message : 'Failed to update visibility' });
    } finally {
      setBusyId(null);
    }
  };

  const handleRotateLink = async (site: SiteItem) => {
    setBusyId(site.id);
    setBanner(null);
    try {
      const updated = await updateSite(serverHttp, site.id, { visibility: 'link', rotateLink: true });
      await onReload();
      if (updated.shareUrl) {
        await handleCopy(`share:${site.id}`, updated.shareUrl);
      }
      setBanner({
        tone: 'info',
        text: t('agents:workshop.site.list.linkRotated', 'Share link reset and copied. Previous visitor sessions were revoked.'),
      });
    } catch (err) {
      setBanner({ tone: 'error', text: err instanceof Error ? err.message : 'Failed to reset share link' });
    } finally {
      setBusyId(null);
    }
  };

  const handleToggleHistory = async (siteId: string) => {
    if (historySiteId === siteId) {
      setHistorySiteId(null);
      return;
    }
    setHistorySiteId(siteId);
    setLoadingHistory(true);
    try {
      const res = await fetchSiteDeployments(serverHttp, siteId);
      setDeployments(res.deployments);
    } catch (err) {
      setBanner({ tone: 'error', text: err instanceof Error ? err.message : 'Failed to load versions' });
    } finally {
      setLoadingHistory(false);
    }
  };

  const handleRollback = async (siteId: string, version: number) => {
    setBusyId(siteId);
    setBanner(null);
    try {
      await rollbackSite(serverHttp, siteId, version);
      await onReload();
      const res = await fetchSiteDeployments(serverHttp, siteId);
      setDeployments(res.deployments);
      setBanner({
        tone: 'info',
        text: t('agents:workshop.site.list.rolledBack', 'Rolled back static files to v{version}. SQLite data is untouched.', { version }),
      });
    } catch (err) {
      setBanner({ tone: 'error', text: err instanceof Error ? err.message : 'Rollback failed' });
    } finally {
      setBusyId(null);
    }
  };

  const handleCreate = async () => {
    const slug = newSlug.trim().toLowerCase();
    if (!slug) return;
    setCreating(true);
    setBanner(null);
    try {
      const displayName = newName.trim() || slug;
      const readLevel = newVis === 'public' || newVis === 'link' ? 'all' : 'member';
      await publishStarterSite(serverHttp, {
        slug,
        name: displayName,
        visibility: newVis,
        html: buildStarterHtml(displayName),
        schemaSql: newSchema.trim() || undefined,
        configJson: JSON.stringify({ db: { defaultRead: false, tables: { items: { read: readLevel } } } }),
      });
      setCreateOpen(false);
      setNewSlug('');
      setNewName('');
      setNewVis(defaultVisibility);
      setNewSchema(DEFAULT_STARTER_SCHEMA);
      await onReload();
    } catch (err) {
      setBanner({ tone: 'error', text: err instanceof Error ? err.message : 'Failed to create site' });
    } finally {
      setCreating(false);
    }
  };

  const handleDelete = async () => {
    if (!deleteTarget) return;
    setBusyId(deleteTarget.id);
    setBanner(null);
    try {
      await deleteSite(serverHttp, deleteTarget.id);
      setDeleteTarget(null);
      await onReload();
    } catch (err) {
      setBanner({ tone: 'error', text: err instanceof Error ? err.message : 'Failed to delete site' });
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className={styles.sitesScroll}>
      <div className={styles.sitesContainer}>
        <div className={styles.toolbar}>
          <div className={styles.toolbarLeft}>
            <h2 className={styles.sectionHeading}>
              {t('agents:workshop.site.list.heading', 'Published sites')}
            </h2>
            <span className={styles.countMuted}>{sites.length}</span>
            {sites.length > 0 && (
              <div className={styles.searchWrap}>
                <SearchField
                  value={search}
                  onValueChange={setSearch}
                  placeholder={t('agents:workshop.site.list.searchPlaceholder', 'Filter by name or slug')}
                />
              </div>
            )}
          </div>
          {sites.length > 0 && (
            <Button
              variant="primary"
              size="sm"
              onClick={openCreateDialog}
              data-testid="site-new-button"
            >
              <PlusIcon size={14} aria-hidden="true" />
              <span>{t('agents:workshop.site.list.newSite', 'New site')}</span>
            </Button>
          )}
        </div>

        {banner && (
          <div className={styles.statusBanner} data-tone={banner.tone} role="status">
            <span>{banner.text}</span>
            <Button size="sm" variant="subtle" onClick={() => setBanner(null)}>
              {t('common:actions.dismiss', 'Dismiss')}
            </Button>
          </div>
        )}

        {!loading && filtered.length === 0 ? (
          <EmptyState
            icon={<GlobeIcon size={24} />}
            title={
              sites.length === 0
                ? t('agents:workshop.site.empty.title', 'No sites published yet')
                : t('agents:workshop.site.empty.noMatchTitle', 'No matching sites')
            }
            description={
              sites.length === 0
                ? t(
                    'agents:workshop.site.empty.description',
                    'Create a starter site with SQLite here, or publish from any bot using the CLI.',
                  )
                : t('agents:workshop.site.empty.noMatchDescription', 'Try a different slug or clear the search filter.')
            }
            action={
              sites.length === 0 ? (
                <div>
                  <Button variant="primary" size="sm" data-testid="site-new-button" onClick={openCreateDialog}>
                    <PlusIcon size={14} aria-hidden="true" />
                    <span>{t('agents:workshop.site.list.newSite', 'New site')}</span>
                  </Button>
                  <div className={styles.cliHintBox}>
                    <code>bub site publish ./dist --slug my-app --visibility workspace</code>
                    <IconButton
                      aria-label={t('common:actions.copy', 'Copy')}
                      icon={copiedId === 'cli-hint' ? <CheckIcon size={14} /> : <CopyIcon size={14} />}
                      onClick={() =>
                        void handleCopy(
                          'cli-hint',
                          'bub site publish ./dist --slug my-app --visibility workspace',
                        )
                      }
                    />
                  </div>
                </div>
              ) : (
                <Button size="sm" onClick={() => setSearch('')}>
                  {t('agents:workshop.empty.clearSearch', 'Clear search')}
                </Button>
              )
            }
          />
        ) : (
          <div className={styles.siteList}>
            {filtered.map((site) => {
              const isBusy = busyId === site.id;
              const openHref = site.shareUrl ?? site.url;
              const warnings =
                site.securityWarnings ?? evaluateSiteSecurityWarnings(site.visibility, site.dbPolicy);
              const primaryWarning =
                warnings.find((w) => w.severity === 'high') ?? warnings[0] ?? null;
              const allWarningTooltip = warnings.map(formatRiskText).join(' · ');
              return (
                <div
                  key={site.id}
                  className={styles.siteRow}
                  data-testid={`site-row-${site.slug}`}
                >
                  <div className={styles.siteIdentity}>
                    <div className={styles.siteNameRow}>
                      <span className={styles.siteDot} data-enabled={String(site.enabled)} aria-hidden="true" />
                      <span className={styles.siteName}>{site.name}</span>
                    </div>
                    <a
                      href={openHref}
                      target="_blank"
                      rel="noreferrer"
                      className={styles.siteUrlLink}
                    >
                      <span>{site.url}</span>
                      <ArrowUpRightIcon size={12} aria-hidden="true" />
                    </a>
                    <div className={styles.siteMetaLine}>
                      <span>v{site.activeVersion}</span>
                      <span aria-hidden="true">·</span>
                      <span>
                        {t('agents:workshop.site.list.dbMeta', 'SQLite {size}', {
                          size: formatBytesCompact(site.dbSizeBytes),
                        })}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span>
                        {t('agents:workshop.site.list.staticMeta', 'Static {size}', {
                          size: formatBytesCompact(site.staticSizeBytes),
                        })}
                      </span>
                    </div>
                    {primaryWarning && (
                      <div
                        className={styles.siteRiskCue}
                        data-severity={primaryWarning.severity}
                        data-testid={`site-risk-badge-${site.slug}`}
                        title={allWarningTooltip}
                      >
                        <WarningCircleIcon size={13} aria-hidden="true" />
                        <span className={styles.siteRiskText}>{formatRiskText(primaryWarning)}</span>
                        {warnings.length > 1 && (
                          <span className={styles.siteRiskExtra}>
                            {t('agents:workshop.site.security.moreCount', '+{count}', {
                              count: warnings.length - 1,
                            })}
                          </span>
                        )}
                      </div>
                    )}
                  </div>

                  <div className={styles.accessCell}>
                    <div className={styles.visibilitySelectWrap} data-testid={`site-visibility-select-${site.slug}`}>
                      <Select
                        variant="compact"
                        size="sm"
                        label={t('agents:workshop.site.list.visibilityAria', 'Site visibility')}
                        value={site.visibility}
                        disabled={isBusy}
                        groups={[
                          {
                            label: '',
                            options: [
                              {
                                value: 'private',
                                label: t('agents:workshop.site.visibility.private', 'Only me'),
                              },
                              {
                                value: 'workspace',
                                label: t('agents:workshop.site.visibility.workspace', 'Workspace members'),
                              },
                              {
                                value: 'link',
                                label: t('agents:workshop.site.visibility.link', 'Anyone with link'),
                              },
                              {
                                value: 'public',
                                label: t('agents:workshop.site.visibility.public', 'Public'),
                              },
                            ],
                          },
                        ]}
                        onValueChange={(next) => void handleVisibilityChange(site, next as SiteVisibility)}
                      />
                    </div>
                    {((site.visibility === 'link' && site.shareUrl) || site.visibility === 'public') && (
                      <Button
                        size="sm"
                        variant="subtle"
                        data-testid={`site-copy-link-${site.slug}`}
                        onClick={() =>
                          void handleCopy(
                            `share:${site.id}`,
                            site.visibility === 'link' && site.shareUrl ? site.shareUrl : site.url,
                          )
                        }
                      >
                        {copiedId === `share:${site.id}` ? <CheckIcon size={13} /> : <CopyIcon size={13} />}
                        <span>
                          {copiedId === `share:${site.id}`
                            ? t('common:actions.copied', 'Copied')
                            : t('agents:workshop.site.list.copyLink', 'Copy link')}
                        </span>
                      </Button>
                    )}
                    {site.visibility === 'link' && site.shareUrl && (
                      <IconButton
                        aria-label={t('agents:workshop.site.list.rotateLink', 'Reset share link')}
                        title={t('agents:workshop.site.list.rotateLink', 'Reset share link')}
                        data-testid={`site-rotate-link-${site.slug}`}
                        disabled={isBusy}
                        icon={<ArrowsClockwiseIcon size={14} />}
                        onClick={() => void handleRotateLink(site)}
                      />
                    )}
                  </div>

                  <div className={styles.rowActions}>
                    <Button
                      size="sm"
                      variant="subtle"
                      data-testid={`site-open-db-${site.slug}`}
                      onClick={() => onOpenDatabase(site.id)}
                    >
                      <DatabaseIcon size={14} aria-hidden="true" />
                      <span>{t('agents:workshop.site.list.openDatabase', 'Database')}</span>
                    </Button>
                    <IconButton
                      aria-label={t('agents:workshop.site.list.versions', 'Versions & rollback')}
                      title={t('agents:workshop.site.list.versions', 'Versions & rollback')}
                      icon={<ArrowCounterClockwiseIcon size={14} />}
                      onClick={() => void handleToggleHistory(site.id)}
                    />
                    <IconButton
                      aria-label={t('common:actions.delete', 'Delete')}
                      title={t('common:actions.delete', 'Delete')}
                      disabled={isBusy}
                      icon={<TrashIcon size={14} />}
                      onClick={() => setDeleteTarget(site)}
                    />
                  </div>

                  {historySiteId === site.id && (
                    <div className={styles.deploymentsDrawer}>
                      {loadingHistory ? (
                        <span className={styles.fieldHint}>{t('common:status.loading', 'Loading…')}</span>
                      ) : deployments.length === 0 ? (
                        <span className={styles.fieldHint}>
                          {t('agents:workshop.site.list.noVersions', 'No static versions published yet.')}
                        </span>
                      ) : (
                        deployments.map((dep) => (
                          <div key={dep.id} className={styles.deploymentRow}>
                            <span>
                              <strong>v{dep.version}</strong> · {dep.fileCount}{' '}
                              {t('agents:workshop.site.list.filesUnit', 'files')} ·{' '}
                              {formatBytesCompact(dep.totalBytes)}
                              {dep.note ? ` · ${dep.note}` : ''}
                            </span>
                            {dep.active ? (
                              <span className={styles.countMuted}>
                                {t('agents:workshop.site.list.activeVersion', 'Active')}
                              </span>
                            ) : (
                              <Button
                                size="sm"
                                variant="subtle"
                                disabled={isBusy}
                                onClick={() => void handleRollback(site.id, dep.version)}
                              >
                                {t('agents:workshop.site.list.rollbackAction', 'Rollback')}
                              </Button>
                            )}
                          </div>
                        ))
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      <Dialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        title={t('agents:workshop.site.create.title', 'Create starter site')}
      >
        <div className={styles.dialogBody}>
          <div className={styles.field}>
            <label className={styles.fieldLabel} htmlFor="new-site-slug">
              {t('agents:workshop.site.create.slugLabel', 'URL slug')}
            </label>
            <Input
              id="new-site-slug"
              data-testid="site-create-slug"
              value={newSlug}
              onChange={(e) => setNewSlug(e.target.value)}
              placeholder="weekly-dashboard"
            />
            <span className={styles.fieldHint}>
              {t('agents:workshop.site.create.slugHint', 'Lowercase letters, digits, and hyphens (2–48 chars).')}
            </span>
          </div>
          <div className={styles.field}>
            <label className={styles.fieldLabel} htmlFor="new-site-name">
              {t('agents:workshop.site.create.nameLabel', 'Display name')}
            </label>
            <Input
              id="new-site-name"
              data-testid="site-create-name"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder={t('agents:workshop.site.create.namePlaceholder', 'Weekly Metrics')}
            />
          </div>
          <Select
            variant="field"
            id="new-site-vis"
            label={t('agents:workshop.site.create.visibilityLabel', 'Visibility')}
            value={newVis}
            groups={[
              {
                label: '',
                options: [
                  { value: 'private', label: t('agents:workshop.site.visibility.private', 'Only me') },
                  { value: 'workspace', label: t('agents:workshop.site.visibility.workspace', 'Workspace members') },
                  { value: 'link', label: t('agents:workshop.site.visibility.link', 'Anyone with link') },
                  { value: 'public', label: t('agents:workshop.site.visibility.public', 'Public') },
                ],
              },
            ]}
            onValueChange={(v) => setNewVis(v as SiteVisibility)}
          />
          <div className={styles.field}>
            <label className={styles.fieldLabel} htmlFor="new-site-schema">
              {t('agents:workshop.site.create.schemaLabel', 'Initial SQLite schema (optional)')}
            </label>
            <Textarea
              id="new-site-schema"
              variant="code"
              rows={6}
              value={newSchema}
              onChange={(e) => setNewSchema(e.target.value)}
            />
          </div>
          <div className={styles.dialogFooter}>
            <Button variant="subtle" onClick={() => setCreateOpen(false)}>
              {t('common:actions.cancel', 'Cancel')}
            </Button>
            <Button
              variant="primary"
              disabled={creating || !newSlug.trim()}
              data-testid="site-create-submit"
              onClick={() => void handleCreate()}
            >
              {creating
                ? t('agents:workshop.site.create.creating', 'Creating…')
                : t('agents:workshop.site.create.submit', 'Create & publish')}
            </Button>
          </div>
        </div>
      </Dialog>

      {deleteTarget && (
        <AlertDialog
          title={t('agents:workshop.site.delete.title', 'Delete site "{name}"?', {
            name: deleteTarget.name,
          })}
          description={t(
            'agents:workshop.site.delete.description',
            'This removes all static deployments and the site SQLite database permanently.',
          )}
          onClose={() => setDeleteTarget(null)}
          actions={
            <>
              <Button variant="subtle" onClick={() => setDeleteTarget(null)}>
                {t('common:actions.cancel', 'Cancel')}
              </Button>
              <Button variant="destructive" onClick={() => void handleDelete()}>
                {t('common:actions.delete', 'Delete')}
              </Button>
            </>
          }
        />
      )}
    </div>
  );
}
