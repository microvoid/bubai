import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { normalizeSitePluginConfig } from '@bubx/bot-adapters/workshop';
import { ArrowLeftIcon } from '../../../design-system/icons';
import { Tabs } from '../../../design-system/ui/Tabs';
import type { Participant } from '../../messages/types';
import type { WorkshopInstallation, WorkshopPluginManifest } from '../types';
import { WorkshopConfigPanel } from '../WorkshopConfigPanel';
import { WorkshopPluginGlyph } from '../WorkshopPluginGlyph';
import { fetchSites, type SiteItem } from './site-api';
import { SiteDatabaseStudio } from './SiteDatabaseStudio';
import { SiteListTab } from './SiteListTab';
import styles from './SiteWorkspace.module.css';

type SiteWorkspaceTab = 'sites' | 'database' | 'settings';

export function SiteWorkspace({
  serverHttp,
  plugin,
  installation,
  pluginInstallations,
  agents,
  onBack,
  onChanged,
}: {
  serverHttp: string;
  plugin: WorkshopPluginManifest;
  installation: WorkshopInstallation;
  pluginInstallations: readonly WorkshopInstallation[];
  agents: readonly Participant[];
  onBack: () => void;
  onChanged: (nextInstallation: WorkshopInstallation | null) => void;
}) {
  const { t } = useTranslation(['agents', 'common']);
  const [tab, setTab] = useState<SiteWorkspaceTab>('sites');
  const [sites, setSites] = useState<SiteItem[]>([]);
  const [publicBaseUrl, setPublicBaseUrl] = useState<string>('');
  const [loading, setLoading] = useState(true);
  const [selectedSiteId, setSelectedSiteId] = useState<string | null>(null);

  const pluginCfg = normalizeSitePluginConfig(installation.config);

  const loadSites = useCallback(async () => {
    try {
      const res = await fetchSites(serverHttp);
      setSites(res.sites);
      setPublicBaseUrl(res.siteOrigin ?? res.publicBaseUrl);
      setSelectedSiteId((prev) =>
        prev && res.sites.some((s) => s.id === prev) ? prev : (res.sites[0]?.id ?? null),
      );
    } finally {
      setLoading(false);
    }
  }, [serverHttp]);

  useEffect(() => {
    void loadSites();
  }, [loadSites]);

  return (
    <div className={styles.workspace} data-testid="site-workspace">
      <header className={styles.topBar}>
        <div className={styles.topBarLeft}>
          <button type="button" className={styles.backButton} onClick={onBack}>
            <ArrowLeftIcon size={15} aria-hidden="true" />
            <span>{t('common:nav.workshop', 'Workshop')}</span>
          </button>
          <span className={styles.topDivider} aria-hidden="true" />
          <div className={styles.identityGroup}>
            <WorkshopPluginGlyph icon={plugin.icon} kind={plugin.kind} category={plugin.category} size="sm" />
            <h1 className={styles.title}>{t('agents:workshop.site.title', 'Site Hosting')}</h1>
            {publicBaseUrl && (
              <span className={styles.originTag} title={publicBaseUrl}>
                {publicBaseUrl.replace(/^https?:\/\//, '')}
              </span>
            )}
          </div>
        </div>

        <Tabs
          variant="segmented"
          size="sm"
          fitContent
          label={t('agents:workshop.site.tabsAria', 'Site Hosting sections')}
          value={tab}
          onValueChange={(v) => setTab(v as SiteWorkspaceTab)}
          items={[
            {
              value: 'sites',
              label: t('agents:workshop.site.tabs.sites', 'Sites'),
            },
            {
              value: 'database',
              label: t('agents:workshop.site.tabs.database', 'Database'),
            },
            {
              value: 'settings',
              label: t('agents:workshop.site.tabs.settings', 'Settings'),
            },
          ]}
        />
      </header>

      <div className={styles.body}>
        {tab === 'sites' && (
          <SiteListTab
            serverHttp={serverHttp}
            sites={sites}
            loading={loading}
            defaultVisibility={pluginCfg.defaultVisibility}
            onReload={loadSites}
            onOpenDatabase={(siteId) => {
              setSelectedSiteId(siteId);
              setTab('database');
            }}
          />
        )}

        {tab === 'database' && (
          <SiteDatabaseStudio
            serverHttp={serverHttp}
            sites={sites}
            selectedSiteId={selectedSiteId}
            onSelectSiteId={setSelectedSiteId}
            onReloadSites={loadSites}
          />
        )}

        {tab === 'settings' && (
          <div className={styles.settingsWrap}>
            <div className={styles.settingsInner}>
              <WorkshopConfigPanel
                serverHttp={serverHttp}
                plugin={plugin}
                installation={installation}
                pluginInstallations={pluginInstallations}
                agents={agents}
                embeddedTab="config"
                onClose={onBack}
                onChanged={onChanged}
              />
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
