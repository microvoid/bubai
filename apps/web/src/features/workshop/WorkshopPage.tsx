import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ArrowRightIcon,
  CaretDownIcon,
  CaretRightIcon,
  PlusIcon,
  SparklesIcon,
} from '../../design-system/icons';
import { DotPattern, MagicCard } from '../../design-system/magic';
import { Button } from '../../design-system/ui/Button';
import { EmptyState } from '../../design-system/ui/EmptyState';
import { LoadingRegion } from '../../design-system/ui/LoadingRegion';
import { SearchField } from '../../design-system/ui/SearchField';
import { Tabs } from '../../design-system/ui/Tabs';
import type { Participant } from '../messages/types';
import type { UploadedAttachment } from '../messages/ProseMirrorComposer';
import {
  getWorkshopKindAdapter,
  listWorkshopKindAdapters,
  resolveWorkshopAdapterLabels,
  type WorkshopResolvedStatus,
} from './adapters';
import { isImBridgeWorkspaceTarget } from './bridge-workspace-helpers';
import { ImBridgeWorkspace } from './ImBridgeWorkspace';
import { SiteWorkspace } from './sites/SiteWorkspace';
import { ImportWorkshopDialog } from './ImportWorkshopDialog';
import type {
  WorkshopInstallation,
  WorkshopPluginManifest,
} from './types';
import { fetchWorkshopInstallations } from './workshop-api';
import {
  getCachedWorkshopSnapshot,
  prefetchWorkshopSnapshot,
  updateCachedWorkshopInstallations,
  upsertCachedWorkshopPlugin,
  workshopCacheKey,
} from './workshop-cache';
import { WorkshopConfigPanel } from './WorkshopConfigPanel';
import { WorkshopPluginGlyph } from './WorkshopPluginGlyph';
import {
  partitionWorkshopPluginsByTier,
  shouldAutoExpandCommunityTier,
} from './workshop-tiers';
import styles from './WorkshopPage.module.css';

type WorkshopTab = 'discover' | 'installed';
type KindFilter = 'all' | string;

function statusPriority(state: WorkshopResolvedStatus['state']): number {
  switch (state) {
    case 'degraded':
      return 3;
    case 'pending':
      return 2;
    case 'offline':
      return 1;
    case 'active':
      return 0;
  }
}

export function WorkshopPage({
  serverHttp,
  communityId,
  agents,
  participants,
  currentUserId,
  workingChannelIds,
  initialInstallationId,
  initialPluginId,
  initialBotId,
  onTryAgent,
  onOpenMedia,
  onOpenTerminal,
  onOpenAgentProfile,
}: {
  serverHttp: string;
  communityId?: string | null;
  agents: readonly Participant[];
  participants?: readonly Participant[];
  currentUserId?: string;
  workingChannelIds?: ReadonlySet<string>;
  initialInstallationId?: string | null;
  initialPluginId?: string | null;
  initialBotId?: string | null;
  onTryAgent?: (agent: Participant, draftPrompt?: string) => void;
  onOpenMedia?: (attachments: readonly UploadedAttachment[], selectedId: string) => void;
  onOpenTerminal?: (sessionId: string) => void;
  onOpenAgentProfile?: (agentId: string) => void;
}) {
  const { t, i18n } = useTranslation(['agents', 'common']);
  const cacheKey = workshopCacheKey(serverHttp, communityId);
  const activeCacheKeyRef = useRef(cacheKey);
  activeCacheKeyRef.current = cacheKey;
  const prevCacheKeyRef = useRef(cacheKey);
  const [tab, setTab] = useState<WorkshopTab>(() => (initialInstallationId ? 'installed' : 'discover'));
  const [kindFilter, setKindFilter] = useState<KindFilter>('all');
  const [query, setQuery] = useState('');
  const [snapshotState, setSnapshotState] = useState<{
    key: string;
    catalog: WorkshopPluginManifest[];
    installations: WorkshopInstallation[];
    loading: boolean;
    error: string | null;
  }>(() => {
    const cached = getCachedWorkshopSnapshot(serverHttp, communityId);
    return {
      key: cacheKey,
      catalog: cached?.catalog ?? [],
      installations: cached?.installations ?? [],
      loading: !cached,
      error: null,
    };
  });

  if (snapshotState.key !== cacheKey) {
    const cached = getCachedWorkshopSnapshot(serverHttp, communityId);
    setSnapshotState({
      key: cacheKey,
      catalog: cached?.catalog ?? [],
      installations: cached?.installations ?? [],
      loading: !cached,
      error: null,
    });
  }

  const currentSnapshot =
    snapshotState.key === cacheKey
      ? snapshotState
      : (() => {
          const cached = getCachedWorkshopSnapshot(serverHttp, communityId);
          return {
            key: cacheKey,
            catalog: cached?.catalog ?? [],
            installations: cached?.installations ?? [],
            loading: !cached,
            error: null,
          };
        })();
  const { catalog, installations, loading, error } = currentSnapshot;

  const [selectedPluginId, setSelectedPluginId] = useState<string | null>(initialPluginId ?? null);
  const [selectedInstallationId, setSelectedInstallationId] = useState<string | null>(
    initialInstallationId ?? null,
  );
  const [importOpen, setImportOpen] = useState(false);
  const [expandedCommunityByKind, setExpandedCommunityByKind] = useState<Record<string, boolean>>({});

  const registeredAdapters = useMemo(() => listWorkshopKindAdapters(), []);

  useEffect(() => {
    if (prevCacheKeyRef.current !== cacheKey) {
      prevCacheKeyRef.current = cacheKey;
      setSelectedPluginId(initialPluginId ?? null);
      setSelectedInstallationId(initialInstallationId ?? null);
    }
  }, [cacheKey, initialInstallationId, initialPluginId]);

  const reloadInstallations = useCallback(async () => {
    const requestKey = workshopCacheKey(serverHttp, communityId);
    try {
      const insts = await fetchWorkshopInstallations(serverHttp);
      if (activeCacheKeyRef.current !== requestKey) return;
      updateCachedWorkshopInstallations(serverHttp, communityId, insts);
      setSnapshotState((prev) =>
        prev.key === requestKey ? { ...prev, installations: insts } : prev,
      );
    } catch {
      // Keep current optimistic state if transient refresh fails
    }
  }, [serverHttp, communityId]);

  const loadAll = useCallback(
    async (options?: { background?: boolean }) => {
      const requestKey = workshopCacheKey(serverHttp, communityId);
      const hasCached = Boolean(getCachedWorkshopSnapshot(serverHttp, communityId));
      const isBackground = options?.background ?? hasCached;
      if (!isBackground) {
        setSnapshotState((prev) =>
          prev.key === requestKey
            ? { ...prev, loading: true, error: null }
            : {
                key: requestKey,
                catalog: [],
                installations: [],
                loading: true,
                error: null,
              },
        );
      }
      try {
        const snapshot = await prefetchWorkshopSnapshot(serverHttp, communityId);
        if (activeCacheKeyRef.current !== requestKey) return;
        setSnapshotState({
          key: requestKey,
          catalog: snapshot.catalog,
          installations: snapshot.installations,
          loading: false,
          error: null,
        });
      } catch (err) {
        if (activeCacheKeyRef.current !== requestKey) return;
        setSnapshotState((prev) => {
          const latestCached = getCachedWorkshopSnapshot(serverHttp, communityId);
          if (
            isBackground ||
            latestCached ||
            (prev.key === requestKey && (prev.catalog.length > 0 || prev.installations.length > 0))
          ) {
            return {
              key: requestKey,
              catalog: latestCached?.catalog ?? (prev.key === requestKey ? prev.catalog : []),
              installations:
                latestCached?.installations ?? (prev.key === requestKey ? prev.installations : []),
              loading: false,
              error: null,
            };
          }
          return {
            key: requestKey,
            catalog: [],
            installations: [],
            loading: false,
            error:
              err instanceof Error
                ? err.message
                : t('agents:workshop.drawer.loadFailed', 'Failed to load Workshop'),
          };
        });
      }
    },
    [serverHttp, communityId, t],
  );

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  useEffect(() => {
    if (initialInstallationId) {
      setSelectedInstallationId(initialInstallationId);
      setSelectedPluginId(initialPluginId ?? null);
      setTab('installed');
    } else if (initialPluginId) {
      setSelectedInstallationId(null);
      setSelectedPluginId(initialPluginId);
    }
  }, [initialInstallationId, initialPluginId]);

  useEffect(() => {
    if (typeof window === 'undefined' || window.location.pathname !== '/workshop') return;
    const params = new URLSearchParams(window.location.search);
    if (selectedInstallationId) {
      params.set('installation', selectedInstallationId);
      if (selectedPluginId) params.set('plugin', selectedPluginId);
      else params.delete('plugin');
    } else if (selectedPluginId) {
      params.delete('installation');
      params.set('plugin', selectedPluginId);
    } else {
      params.delete('installation');
      params.delete('plugin');
    }
    const nextSearch = params.toString();
    const nextUrl = `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ''}${window.location.hash}`;
    const currentUrl = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    if (nextUrl !== currentUrl) {
      window.history.replaceState(window.history.state, '', nextUrl);
    }
  }, [selectedInstallationId, selectedPluginId]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        !event.defaultPrevented &&
        event.key === 'Escape' &&
        !importOpen &&
        (selectedPluginId || selectedInstallationId)
      ) {
        setSelectedPluginId(null);
        setSelectedInstallationId(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [importOpen, selectedPluginId, selectedInstallationId]);

  const pluginById = useMemo(
    () => new Map(catalog.map((p) => [p.id, p])),
    [catalog],
  );

  const installationsByPlugin = useMemo(() => {
    const map = new Map<string, WorkshopInstallation[]>();
    for (const inst of installations) {
      const list = map.get(inst.pluginId);
      if (list) list.push(inst);
      else map.set(inst.pluginId, [inst]);
    }
    return map;
  }, [installations]);

  const resolvedStatusByInstId = useMemo(() => {
    const map = new Map<string, WorkshopResolvedStatus>();
    for (const inst of installations) {
      const plugin = pluginById.get(inst.pluginId);
      const adapter = getWorkshopKindAdapter(plugin?.kind ?? inst.kind);
      map.set(inst.id, adapter.resolveStatus(inst, plugin, agents));
    }
    return map;
  }, [installations, pluginById, agents, i18n.language]);

  const attentionItems = useMemo(() => {
    return installations
      .map((inst) => ({
        inst,
        status: resolvedStatusByInstId.get(inst.id),
      }))
      .filter(
        (item): item is { inst: WorkshopInstallation; status: WorkshopResolvedStatus } =>
          Boolean(item.status && (item.status.state === 'pending' || item.status.state === 'degraded')),
      )
      .sort((a, b) => statusPriority(b.status.state) - statusPriority(a.status.state));
  }, [installations, resolvedStatusByInstId]);

  const normalizedQuery = query.trim().toLowerCase();

  const filteredCatalog = useMemo(() => {
    return catalog.filter((p) => {
      if (kindFilter !== 'all' && p.kind !== kindFilter) return false;
      if (!normalizedQuery) return true;
      return (
        p.name.toLowerCase().includes(normalizedQuery) ||
        p.tagline.toLowerCase().includes(normalizedQuery) ||
        p.id.toLowerCase().includes(normalizedQuery) ||
        (p.category ?? '').toLowerCase().includes(normalizedQuery)
      );
    });
  }, [catalog, kindFilter, normalizedQuery]);

  const filteredInstallations = useMemo(() => {
    return installations.filter((i) => {
      if (kindFilter !== 'all' && i.kind !== kindFilter) return false;
      if (!normalizedQuery) return true;
      const plugin = pluginById.get(i.pluginId);
      return (
        i.name.toLowerCase().includes(normalizedQuery) ||
        i.pluginId.toLowerCase().includes(normalizedQuery) ||
        (i.endpointUrl ?? '').toLowerCase().includes(normalizedQuery) ||
        (plugin?.tagline ?? '').toLowerCase().includes(normalizedQuery)
      );
    });
  }, [installations, kindFilter, normalizedQuery, pluginById]);

  // Dynamically group catalog plugins by adapter registry (no hardcoded kind lists)
  const catalogSections = useMemo(() => {
    const grouped = new Map<string, WorkshopPluginManifest[]>();
    for (const plugin of filteredCatalog) {
      const adapter = getWorkshopKindAdapter(plugin.kind);
      const bucket = grouped.get(adapter.kind);
      if (bucket) bucket.push(plugin);
      else grouped.set(adapter.kind, [plugin]);
    }
    return Array.from(grouped.entries())
      .map(([kind, plugins]) => ({
        adapter: getWorkshopKindAdapter(kind),
        plugins,
      }))
      .sort((a, b) => a.adapter.order - b.adapter.order);
  }, [filteredCatalog]);

  const selectedInstallation = useMemo(
    () => installations.find((i) => i.id === selectedInstallationId) ?? null,
    [installations, selectedInstallationId],
  );

  const selectedPlugin = useMemo(() => {
    if (selectedInstallation) {
      return pluginById.get(selectedInstallation.pluginId) ?? null;
    }
    if (selectedPluginId) {
      return pluginById.get(selectedPluginId) ?? null;
    }
    return null;
  }, [pluginById, selectedInstallation, selectedPluginId]);

  const selectedPluginInstallations = useMemo(
    () => (selectedPlugin ? (installationsByPlugin.get(selectedPlugin.id) ?? []) : []),
    [selectedPlugin, installationsByPlugin],
  );

  const handleInstallationChanged = useCallback(
    (nextInst: WorkshopInstallation | null) => {
      const requestKey = workshopCacheKey(serverHttp, communityId);
      if (nextInst) {
        const upsert = (prev: readonly WorkshopInstallation[]) => {
          const idx = prev.findIndex((i) => i.id === nextInst.id);
          if (idx >= 0) {
            const copy = [...prev];
            copy[idx] = nextInst;
            return copy;
          }
          return [nextInst, ...prev];
        };
        updateCachedWorkshopInstallations(serverHttp, communityId, upsert);
        setSnapshotState((prev) =>
          prev.key === requestKey
            ? { ...prev, installations: upsert(prev.installations) }
            : prev,
        );
        setSelectedInstallationId(nextInst.id);
        setSelectedPluginId(nextInst.pluginId);
      } else {
        const removedId = selectedInstallationId;
        if (removedId) {
          const remove = (prev: readonly WorkshopInstallation[]) =>
            prev.filter((i) => i.id !== removedId);
          updateCachedWorkshopInstallations(serverHttp, communityId, remove);
          setSnapshotState((prev) =>
            prev.key === requestKey
              ? { ...prev, installations: remove(prev.installations) }
              : prev,
          );
        }
        setSelectedInstallationId(null);
      }
      void reloadInstallations();
    },
    [serverHttp, communityId, selectedInstallationId, reloadInstallations],
  );

  const handlePluginImported = useCallback(
    (plugin: WorkshopPluginManifest) => {
      const requestKey = workshopCacheKey(serverHttp, communityId);
      upsertCachedWorkshopPlugin(serverHttp, communityId, plugin);
      setSnapshotState((prev) => {
        if (prev.key !== requestKey) return prev;
        const idx = prev.catalog.findIndex((item) => item.id === plugin.id);
        const nextCatalog =
          idx >= 0
            ? prev.catalog.map((item, i) => (i === idx ? plugin : item))
            : [plugin, ...prev.catalog];
        return { ...prev, catalog: nextCatalog, loading: false, error: null };
      });
      void loadAll({ background: true });
      setTab('discover');
      setSelectedInstallationId(null);
      setSelectedPluginId(plugin.id);
    },
    [serverHttp, communityId, loadAll],
  );

  const showImBridgeWorkspace = isImBridgeWorkspaceTarget(
    selectedPlugin,
    selectedInstallation,
  );

  const resolveCategoryLabel = (category: string | undefined, kind: string): string => {
    switch (category) {
      case 'tools':
        return t('agents:workshop.categories.tools', 'Tools');
      case 'creative':
        return t('agents:workshop.categories.creative', 'Creative');
      case 'remote':
        return t('agents:workshop.categories.remote', 'Remote');
      case 'im-bridge':
        return t('agents:workshop.categories.im-bridge', 'IM Bridge');
      case 'coding':
        return t('agents:workshop.categories.coding', 'Coding');
      case 'productivity':
        return t('agents:workshop.categories.productivity', 'Productivity');
      case 'automation':
        return t('agents:workshop.categories.automation', 'Automation');
      default:
        return category || resolveWorkshopAdapterLabels(getWorkshopKindAdapter(kind)).kindLabel;
    }
  };

  const resolveTransportLabel = (transportMode: string | null | undefined, kind: string): string => {
    switch (transportMode) {
      case 'gateway_tunnel':
        return t('agents:workshop.transport.gateway_tunnel', 'Gateway Tunnel');
      case 'upstream_http':
        return t('agents:workshop.transport.upstream_http', 'Upstream HTTP');
      case 'feishu_ws':
        return t('agents:workshop.transport.feishu_ws', 'Feishu WS');
      case 'webhook':
        return t('agents:workshop.transport.webhook', 'Webhook');
      case 'gateway_ws':
        return t('agents:workshop.transport.gateway_ws', 'Gateway WS');
      case 'cli':
        return t('agents:workshop.transport.cli', 'Local CLI');
      case 'workspace_plugin':
        return t('agents:workshop.transport.workspace_plugin', 'Workspace plugin');
      default:
        return transportMode || resolveWorkshopAdapterLabels(getWorkshopKindAdapter(kind)).kindLabel;
    }
  };

  const resolvePluginTitle = (plugin: Pick<WorkshopPluginManifest, 'id' | 'name'>): string =>
    plugin.id === 'bub.turn-usage'
      ? t('agents:workshop.turnUsage.title', 'Turn Usage')
      : plugin.id === 'bub.site'
        ? t('agents:workshop.site.title', 'Site Hosting')
        : plugin.name;

  const resolvePluginTagline = (plugin: Pick<WorkshopPluginManifest, 'id' | 'tagline'>): string =>
    plugin.id === 'bub.turn-usage'
      ? t(
          'agents:workshop.turnUsage.tagline',
          'Show per-turn token usage, cache hit rate, latency, and model breakdown beneath bot replies',
        )
      : plugin.id === 'bub.site'
        ? t(
            'agents:workshop.site.tagline',
            'Publish persistent bot websites on site.bubai.app with isolated SQLite databases and 3-tier access controls',
          )
        : plugin.tagline;

  const resolveInstallationTitle = (inst: Pick<WorkshopInstallation, 'pluginId' | 'name'>): string => {
    if (
      inst.pluginId === 'bub.turn-usage' &&
      (inst.name === '对话用量 (Turn Usage)' || inst.name === 'Turn Usage' || inst.name === '对话用量')
    ) {
      return t('agents:workshop.turnUsage.title', 'Turn Usage');
    }
    if (
      inst.pluginId === 'bub.site' &&
      (inst.name === '站点托管 (Site Hosting)' || inst.name === 'Site Hosting' || inst.name === '站点托管')
    ) {
      return t('agents:workshop.site.title', 'Site Hosting');
    }
    return inst.name;
  };

  const renderPluginCard = (plugin: WorkshopPluginManifest) => {
    const pluginInsts = installationsByPlugin.get(plugin.id) ?? [];
    const primaryInst =
      pluginInsts.length > 0
        ? [...pluginInsts].sort((a, b) => {
            const sa = resolvedStatusByInstId.get(a.id)?.state ?? 'active';
            const sb = resolvedStatusByInstId.get(b.id)?.state ?? 'active';
            return statusPriority(sb) - statusPriority(sa);
          })[0]
        : null;
    const primaryStatus = primaryInst ? resolvedStatusByInstId.get(primaryInst.id) ?? null : null;
    const isSelected =
      (selectedInstallationId !== null && pluginInsts.some((i) => i.id === selectedInstallationId)) ||
      (!selectedInstallationId && selectedPluginId === plugin.id);

    return (
      <MagicCard
        key={plugin.id}
        radius={280}
        className={styles.cardShell}
        bodyClassName={styles.cardShellBody}
        data-selected={isSelected ? 'true' : undefined}
      >
        <button
          type="button"
          className={styles.card}
          data-selected={isSelected ? 'true' : undefined}
          data-workshop-plugin={plugin.id}
          onClick={() => {
            if (primaryInst) {
              setSelectedPluginId(plugin.id);
              setSelectedInstallationId((prev) => (prev === primaryInst.id ? null : primaryInst.id));
              return;
            }
            setSelectedInstallationId(null);
            setSelectedPluginId((prev) => (prev === plugin.id ? null : plugin.id));
          }}
        >
          <WorkshopPluginGlyph
            icon={plugin.icon}
            kind={plugin.kind}
            category={plugin.category}
          />
          <div className={styles.cardBody}>
            <div className={styles.cardTitleRow}>
              <h3 className={styles.cardTitle}>{resolvePluginTitle(plugin)}</h3>
              <span className={styles.cardChevron} aria-hidden="true">
                <ArrowRightIcon size={15} />
              </span>
            </div>
            <p className={styles.cardTagline}>{resolvePluginTagline(plugin)}</p>
            <div className={styles.cardMetaRow}>
              <span className={styles.cardMetaLeft}>
                <span>{resolveCategoryLabel(plugin.category, plugin.kind)}</span>
                <span className={styles.metaSep} aria-hidden="true">·</span>
                <span className={styles.metaVersion}>v{plugin.version}</span>
              </span>
              {primaryStatus && (
                <span className={styles.statusPill} data-state={primaryStatus.state}>
                  <span className={styles.statusPillDot} aria-hidden="true" />
                  <span>
                    {pluginInsts.length > 1
                      ? `${primaryStatus.label} (${pluginInsts.length})`
                      : primaryStatus.label}
                  </span>
                </span>
              )}
            </div>
          </div>
        </button>
      </MagicCard>
    );
  };

  const firstAttention = attentionItems[0] ?? null;

  const showSiteWorkspace = selectedPlugin?.id === 'bub.site' && Boolean(selectedInstallation);

  if (showSiteWorkspace && selectedPlugin && selectedInstallation) {
    return (
      <div className={styles.shell}>
        <SiteWorkspace
          serverHttp={serverHttp}
          plugin={selectedPlugin}
          installation={selectedInstallation}
          pluginInstallations={selectedPluginInstallations}
          agents={agents}
          onBack={() => {
            setSelectedPluginId(null);
            setSelectedInstallationId(null);
          }}
          onChanged={(nextInst) => {
            if (!nextInst) {
              setSelectedPluginId(null);
            }
            handleInstallationChanged(nextInst);
          }}
        />
      </div>
    );
  }

  if (showImBridgeWorkspace && selectedPlugin && selectedInstallation) {
    return (
      <div className={styles.shell}>
        <ImBridgeWorkspace
          serverHttp={serverHttp}
          plugin={selectedPlugin}
          installation={selectedInstallation}
          pluginInstallations={selectedPluginInstallations}
          agents={agents}
          participants={participants}
          currentUserId={currentUserId}
          workingChannelIds={workingChannelIds}
          onTryAgent={onTryAgent}
          onOpenMedia={onOpenMedia}
          onOpenTerminal={onOpenTerminal}
          onOpenAgentProfile={onOpenAgentProfile}
          onSelectInstallation={(id) => setSelectedInstallationId(id)}
          onInstallAnother={() => setSelectedInstallationId(null)}
          onBack={() => {
            setSelectedPluginId(null);
            setSelectedInstallationId(null);
          }}
          onChanged={(nextInst) => {
            if (!nextInst) {
              setSelectedPluginId(null);
            }
            handleInstallationChanged(nextInst);
          }}
        />

        <ImportWorkshopDialog
          open={importOpen}
          serverHttp={serverHttp}
          onOpenChange={setImportOpen}
          onImported={handlePluginImported}
        />
      </div>
    );
  }

  return (
    <div className={styles.shell}>
      <main id="main-content" tabIndex={-1} className={styles.page} data-workshop-page="true">
        <div className={styles.content}>
          <header className={styles.heroBanner}>
            <DotPattern size={20} dotRadius={0.95} topWash={false} className={styles.heroDots} />
            <div className={styles.heroInner}>
              <div className={styles.heroCopy}>
                <div className={styles.heroTitleRow}>
                  <span className={styles.heroEmblem} aria-hidden="true">
                    <SparklesIcon size={18} />
                  </span>
                  <h1 className={styles.heroTitle}>{t('common:nav.workshop', 'Workshop')}</h1>
                </div>
                <p className={styles.heroSubtitle}>
                  {t(
                    'agents:workshop.pageSubtitle',
                    'Extend your workspace with desktop bot templates, bot capabilities, cloud remote bots, and IM bridges.',
                  )}
                </p>
              </div>
              <div className={styles.heroActions}>
                <Button
                  size="sm"
                  variant="subtle"
                  aria-label={t('agents:workshop.import.buttonAria', 'Import JSON')}
                  title={t('agents:workshop.import.buttonTitle', 'Import workshop.json')}
                  onClick={() => setImportOpen(true)}
                >
                  <PlusIcon size={14} aria-hidden="true" />
                  <span>{t('agents:workshop.import.buttonAria', 'Import JSON')}</span>
                </Button>
              </div>
            </div>
          </header>

          <div className={styles.canvas}>
            <div className={styles.commandBar}>
              <div className={styles.commandLeft}>
                <Tabs
                  variant="segmented"
                  size="sm"
                  fitContent
                  label={t('agents:workshop.tabs.sectionsAria', 'Workshop sections')}
                  value={tab}
                  onValueChange={setTab}
                  items={[
                    {
                      value: 'discover',
                      label: t('agents:workshop.tabs.discover', 'Discover'),
                      trailing: loading ? (
                        <span className={styles.segmentCountSkeleton} aria-hidden="true" />
                      ) : (
                        <span className={styles.segmentCount}>{catalog.length}</span>
                      ),
                    },
                    {
                      value: 'installed',
                      label: t('agents:workshop.tabs.installed', 'Installed'),
                      trailing: loading ? (
                        <span className={styles.segmentCountSkeleton} aria-hidden="true" />
                      ) : (
                        <span className={styles.segmentCount}>{installations.length}</span>
                      ),
                    },
                  ]}
                />

                <span className={styles.commandDivider} aria-hidden="true" />

                <div
                  className={styles.filterPills}
                  role="group"
                  aria-label={t('agents:workshop.tabs.filterAria', 'Filter by plugin type')}
                >
                  {[
                    { value: 'all', label: t('agents:workshop.tabs.all', 'All') },
                    ...registeredAdapters.map((adapter) => ({
                      value: adapter.kind,
                      label: resolveWorkshopAdapterLabels(adapter).filterLabel,
                    })),
                  ].map((item) => {
                    const active = kindFilter === item.value;
                    return (
                      <button
                        key={item.value}
                        type="button"
                        className={styles.filterPill}
                        aria-pressed={active}
                        data-active={active ? 'true' : undefined}
                        onClick={() => setKindFilter(item.value)}
                      >
                        {item.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className={styles.commandRight}>
                <div className={styles.searchWrap}>
                  <SearchField
                    variant="default"
                    label={t('agents:workshop.search.label', 'Search Workshop plugins')}
                    placeholder={t('agents:workshop.search.placeholder', 'Search templates & bridges…')}
                    value={query}
                    onValueChange={setQuery}
                  />
                </div>
              </div>
            </div>

            {firstAttention && !loading && (
              <button
                type="button"
                className={styles.actionStrip}
                onClick={() => {
                  setSelectedPluginId(firstAttention.inst.pluginId);
                  setSelectedInstallationId(firstAttention.inst.id);
                }}
              >
                <span className={styles.actionStripMain}>
                  <span
                    className={styles.statusDot}
                    data-state={firstAttention.status.state}
                  >
                    {attentionItems.length > 1
                      ? t('agents:workshop.attention.needAttention', '{count} need attention', {
                          count: attentionItems.length,
                        })
                      : firstAttention.status.label}
                  </span>
                  <span className={styles.metaSep} aria-hidden="true">·</span>
                  <span className={styles.actionStripName}>{firstAttention.inst.name}</span>
                  {firstAttention.status.detail && (
                    <span className={styles.actionStripDetail}>
                      {firstAttention.status.detail}
                    </span>
                  )}
                </span>
                <span className={styles.actionStripCta}>
                  <span>{t('agents:workshop.attention.finishSetup', 'Finish setup')}</span>
                  <ArrowRightIcon size={14} />
                </span>
              </button>
            )}

            {error && (
              <div className={styles.statusBanner} data-tone="error" role="alert">
                {error}
              </div>
            )}

            {loading ? (
              <LoadingRegion
                pending={loading}
                label={t('common:status.loading', 'Loading...')}
                statusVisibility="screen-reader"
              >
                <div
                  className={styles.skeletonSections}
                  data-workshop-skeleton="true"
                  aria-hidden="true"
                >
                  {[0, 1].map((sectionIndex) => (
                    <div key={sectionIndex} className={styles.group}>
                      <div className={styles.groupHeader}>
                        <div className={styles.groupTitleWrap}>
                          <span
                            className={styles.skeletonBar}
                            data-kind="heading"
                            data-width={sectionIndex === 0 ? 'md' : 'sm'}
                          />
                          <span
                            className={styles.skeletonBar}
                            data-kind="subtitle"
                            data-width={sectionIndex === 0 ? 'lg' : 'md'}
                          />
                        </div>
                        <span className={styles.skeletonBar} data-kind="count" />
                      </div>
                      <div className={styles.grid}>
                        {[0, 1].map((cardIndex) => (
                          <div key={cardIndex} className={styles.skeletonCard}>
                            <span className={styles.skeletonGlyph} />
                            <div className={styles.cardBody}>
                              <span
                                className={styles.skeletonBar}
                                data-kind="title"
                                data-width={(sectionIndex + cardIndex) % 2 === 0 ? 'md' : 'sm'}
                              />
                              <span
                                className={styles.skeletonBar}
                                data-kind="line"
                                data-width="full"
                              />
                              <span
                                className={styles.skeletonBar}
                                data-kind="line"
                                data-width={(sectionIndex + cardIndex) % 2 === 0 ? 'lg' : 'md'}
                              />
                              <div className={styles.cardMetaRow}>
                                <span
                                  className={styles.skeletonBar}
                                  data-kind="meta"
                                  data-width="sm"
                                />
                              </div>
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              </LoadingRegion>
            ) : tab === 'discover' ? (
              catalogSections.length === 0 ? (
                <div className={styles.emptyWrap}>
                  <EmptyState
                    icon={<SparklesIcon size={24} />}
                    title={t('agents:workshop.empty.noMatchingTitle', 'No matching plugins')}
                    description={t(
                      'agents:workshop.empty.noMatchingDescription',
                      'Clear your search filter or import a custom declarative workshop.json manifest.',
                    )}
                    action={
                      query ? (
                        <Button onClick={() => setQuery('')}>
                          {t('agents:workshop.empty.clearSearch', 'Clear search')}
                        </Button>
                      ) : undefined
                    }
                  />
                </div>
              ) : (
                <>
                  {catalogSections.map(({ adapter, plugins }) => {
                    const adapterLabels = resolveWorkshopAdapterLabels(adapter);
                    const { primary, community } = partitionWorkshopPluginsByTier(plugins);
                    const autoExpand = shouldAutoExpandCommunityTier(
                      normalizedQuery,
                      community,
                      selectedPlugin?.id ?? null,
                    );
                    const communityOpen = autoExpand || Boolean(expandedCommunityByKind[adapter.kind]);
                    const communityPanelId = `workshop-community-${adapter.kind}`;
                    return (
                      <section
                        key={adapter.kind}
                        className={styles.group}
                        aria-label={adapterLabels.sectionTitle}
                      >
                        <div className={styles.groupHeader}>
                          <div className={styles.groupTitleWrap}>
                            <h2 className={styles.groupTitle}>{adapterLabels.sectionTitle}</h2>
                            <span className={styles.groupSub}>{adapterLabels.sectionSubtitle}</span>
                          </div>
                          <span className={styles.groupCount}>{plugins.length}</span>
                        </div>
                        {primary.length > 0 && (
                          <div className={styles.grid}>
                            {primary.map(renderPluginCard)}
                          </div>
                        )}
                        {community.length > 0 && (
                          <div
                            className={styles.communitySection}
                            data-workshop-community-tier={adapter.kind}
                          >
                            <button
                              type="button"
                              className={styles.communityToggle}
                              aria-expanded={communityOpen}
                              aria-controls={communityOpen ? communityPanelId : undefined}
                              onClick={() =>
                                setExpandedCommunityByKind((prev) => ({
                                  ...prev,
                                  [adapter.kind]: !communityOpen,
                                }))
                              }
                            >
                              <span className={styles.communityToggleMain}>
                                <span className={styles.communityChevron} aria-hidden="true">
                                  {communityOpen ? (
                                    <CaretDownIcon size={14} />
                                  ) : (
                                    <CaretRightIcon size={14} />
                                  )}
                                </span>
                                <span>
                                  {t(
                                    'agents:workshop.community.toggleTitle',
                                    'Community & Experimental ({count})',
                                    { count: community.length },
                                  )}
                                </span>
                                <span className={styles.communityToggleHint}>
                                  {t(
                                    'agents:workshop.community.toggleHint',
                                    'Best-effort examples · Tier-1 support focuses on Feishu Bridge',
                                  )}
                                </span>
                              </span>
                            </button>
                            {communityOpen && (
                              <div id={communityPanelId} className={styles.grid}>
                                {community.map(renderPluginCard)}
                              </div>
                            )}
                          </div>
                        )}
                      </section>
                    );
                  })}
                </>
              )
            ) : filteredInstallations.length === 0 ? (
              <div className={styles.emptyWrap}>
                <EmptyState
                  icon={<SparklesIcon size={24} />}
                  title={t('agents:workshop.empty.noInstalledTitle', 'No installed plugins yet')}
                  description={t(
                    'agents:workshop.empty.noInstalledDescription',
                    'Install a Desktop Bot Template, Bot Capability, or Remote Bot / IM Bridge from Discover.',
                  )}
                  action={
                    <Button variant="primary" onClick={() => setTab('discover')}>
                      {t('agents:workshop.empty.browseDiscover', 'Browse Discover')}
                    </Button>
                  }
                />
              </div>
            ) : (
              <section
                className={styles.group}
                aria-label={t('agents:workshop.installedSection.aria', 'Installed plugins')}
              >
                <div className={styles.groupHeader}>
                  <div className={styles.groupTitleWrap}>
                    <h2 className={styles.groupTitle}>
                      {t('agents:workshop.installedSection.title', 'Installed in Workspace')}
                    </h2>
                    <span className={styles.groupSub}>
                      {t(
                        'agents:workshop.installedSection.subtitle',
                        'Inspect status, activate, edit credentials, or run diagnostics',
                      )}
                    </span>
                  </div>
                  <span className={styles.groupCount}>{filteredInstallations.length}</span>
                </div>
                <div className={styles.grid}>
                  {filteredInstallations.map((inst) => {
                    const plugin = pluginById.get(inst.pluginId);
                    const isSelected = selectedInstallationId === inst.id;
                    const connStatus =
                      resolvedStatusByInstId.get(inst.id) ??
                      getWorkshopKindAdapter(plugin?.kind ?? inst.kind).resolveStatus(inst, plugin, agents);
                    return (
                      <MagicCard
                        key={inst.id}
                        radius={280}
                        className={styles.cardShell}
                        bodyClassName={styles.cardShellBody}
                        data-selected={isSelected ? 'true' : undefined}
                      >
                        <button
                          type="button"
                          className={styles.card}
                          data-selected={isSelected ? 'true' : undefined}
                          data-workshop-installation={inst.id}
                          onClick={() => {
                            setSelectedPluginId(inst.pluginId);
                            setSelectedInstallationId((prev) => (prev === inst.id ? null : inst.id));
                          }}
                        >
                          <WorkshopPluginGlyph
                            icon={plugin?.icon}
                            kind={inst.kind}
                            category={plugin?.category}
                          />
                          <div className={styles.cardBody}>
                            <div className={styles.cardTitleRow}>
                              <h3 className={styles.cardTitle}>{resolveInstallationTitle(inst)}</h3>
                              <span className={styles.cardChevron} aria-hidden="true">
                                <ArrowRightIcon size={15} />
                              </span>
                            </div>
                            <p className={styles.cardTagline}>
                              {connStatus.detail ||
                                inst.endpointUrl ||
                                (plugin ? resolvePluginTagline(plugin) : undefined) ||
                                inst.pluginId}
                            </p>
                            <div className={styles.cardMetaRow}>
                              <span className={styles.cardMetaLeft}>
                                <span>{resolveTransportLabel(inst.transportMode, inst.kind)}</span>
                                <span className={styles.metaSep} aria-hidden="true">·</span>
                                <span className={styles.metaVersion}>{inst.pluginId}</span>
                              </span>
                              <span
                                className={styles.statusPill}
                                data-state={connStatus.state}
                              >
                                <span className={styles.statusPillDot} aria-hidden="true" />
                                <span>{connStatus.label}</span>
                              </span>
                            </div>
                          </div>
                        </button>
                      </MagicCard>
                    );
                  })}
                </div>
              </section>
            )}
          </div>
        </div>
      </main>

      {selectedPlugin && (
        <WorkshopConfigPanel
          serverHttp={serverHttp}
          plugin={selectedPlugin}
          installation={selectedInstallation}
          pluginInstallations={selectedPluginInstallations}
          agents={agents}
          initialBotId={initialBotId}
          onTryAgent={onTryAgent}
          onSelectInstallation={(id) => setSelectedInstallationId(id)}
          onInstallAnother={() => setSelectedInstallationId(null)}
          onClose={() => {
            setSelectedPluginId(null);
            setSelectedInstallationId(null);
          }}
          onChanged={handleInstallationChanged}
        />
      )}

      <ImportWorkshopDialog
        open={importOpen}
        serverHttp={serverHttp}
        onOpenChange={setImportOpen}
        onImported={handlePluginImported}
      />
    </div>
  );
}
