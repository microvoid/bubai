import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowRightIcon,
  MagnifyingGlassIcon,
  PlusIcon,
  SparklesIcon,
} from '../../design-system/icons';
import { Badge } from '../../design-system/ui/Badge';
import { Button } from '../../design-system/ui/Button';
import { EmptyState } from '../../design-system/ui/EmptyState';
import { PanelHeader } from '../../design-system/ui/PanelHeader';
import type { Participant } from '../messages/types';
import { ImportWorkshopDialog } from './ImportWorkshopDialog';
import {
  renderPluginIconText,
  type WorkshopInstallation,
  type WorkshopPluginKind,
  type WorkshopPluginManifest,
} from './types';
import { fetchWorkshopCatalog, fetchWorkshopInstallations } from './workshop-api';
import { WorkshopConfigPanel } from './WorkshopConfigPanel';
import styles from './WorkshopPage.module.css';

type WorkshopTab = 'discover' | 'installed';
type KindFilter = 'all' | WorkshopPluginKind;

export function WorkshopPage({
  serverHttp,
  agents,
}: {
  serverHttp: string;
  agents: readonly Participant[];
}) {
  const [tab, setTab] = useState<WorkshopTab>('discover');
  const [kindFilter, setKindFilter] = useState<KindFilter>('all');
  const [query, setQuery] = useState('');
  const [catalog, setCatalog] = useState<WorkshopPluginManifest[]>([]);
  const [installations, setInstallations] = useState<WorkshopInstallation[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedPluginId, setSelectedPluginId] = useState<string | null>(null);
  const [selectedInstallationId, setSelectedInstallationId] = useState<string | null>(null);
  const [importOpen, setImportOpen] = useState(false);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [plugins, insts] = await Promise.all([
        fetchWorkshopCatalog(serverHttp),
        fetchWorkshopInstallations(serverHttp),
      ]);
      setCatalog(plugins);
      setInstallations(insts);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load Workshop');
    } finally {
      setLoading(false);
    }
  }, [serverHttp]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !importOpen && (selectedPluginId || selectedInstallationId)) {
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

  const installedCountByPlugin = useMemo(() => {
    const counts = new Map<string, number>();
    for (const inst of installations) {
      counts.set(inst.pluginId, (counts.get(inst.pluginId) ?? 0) + 1);
    }
    return counts;
  }, [installations]);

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

  const cliTemplates = useMemo(
    () => filteredCatalog.filter((p) => p.kind === 'bot-template'),
    [filteredCatalog],
  );

  const remoteBots = useMemo(
    () => filteredCatalog.filter((p) => p.kind === 'remote-bot'),
    [filteredCatalog],
  );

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

  const renderPluginCard = (plugin: WorkshopPluginManifest) => {
    const installedCount = installedCountByPlugin.get(plugin.id) ?? 0;
    const isSelected = !selectedInstallationId && selectedPluginId === plugin.id;
    return (
      <button
        key={plugin.id}
        type="button"
        className={styles.card}
        data-selected={isSelected ? 'true' : undefined}
        data-workshop-plugin={plugin.id}
        onClick={() => {
          setSelectedInstallationId(null);
          setSelectedPluginId((prev) => (prev === plugin.id ? null : plugin.id));
        }}
      >
        <span
          className={styles.cardIcon}
          style={plugin.icon?.background ? { background: plugin.icon.background } : undefined}
          aria-hidden="true"
        >
          {renderPluginIconText(plugin.icon)}
        </span>
        <div className={styles.cardBody}>
          <div className={styles.cardTitleRow}>
            <h3 className={styles.cardTitle}>{plugin.name}</h3>
            <span className={styles.cardChevron} aria-hidden="true">
              <ArrowRightIcon size={14} />
            </span>
          </div>
          <p className={styles.cardTagline}>{plugin.tagline}</p>
          <div className={styles.cardMetaRow}>
            <span className={styles.cardMetaLeft}>
              <span>{plugin.category ?? (plugin.kind === 'bot-template' ? 'cli' : 'remote')}</span>
              <span>·</span>
              <span>v{plugin.version}</span>
            </span>
            {installedCount > 0 && (
              <span className={styles.statusDot}>Installed ({installedCount})</span>
            )}
          </div>
        </div>
      </button>
    );
  };

  return (
    <div className={styles.shell}>
      <main className={styles.page} data-workshop-page="true">
        <PanelHeader
          title={
            <span className={styles.headerTitle}>
              <span>Workshop</span>
              <Badge tone="neutral">Beta</Badge>
            </span>
          }
          actions={
            <div className={styles.headerActions}>
              <Button size="sm" onClick={() => setImportOpen(true)}>
                <PlusIcon size={14} />
                Import JSON
              </Button>
            </div>
          }
        />

        <div className={styles.commandBar}>
          <div className={styles.commandLeft}>
            <div className={styles.segmented} role="tablist" aria-label="Workshop sections">
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'discover'}
                className={styles.segmentBtn}
                data-active={tab === 'discover' ? 'true' : undefined}
                onClick={() => setTab('discover')}
              >
                <span>Discover</span>
                <span className={styles.segmentCount}>{catalog.length}</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'installed'}
                className={styles.segmentBtn}
                data-active={tab === 'installed' ? 'true' : undefined}
                onClick={() => setTab('installed')}
              >
                <span>Installed</span>
                <span className={styles.segmentCount}>{installations.length}</span>
              </button>
            </div>

            <div className={styles.segmented} role="group" aria-label="Filter by plugin type">
              {(
                [
                  ['all', 'All'],
                  ['bot-template', 'CLI Templates'],
                  ['remote-bot', 'Remote & Bridges'],
                ] as const
              ).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  className={styles.segmentBtn}
                  data-active={kindFilter === value ? 'true' : undefined}
                  onClick={() => setKindFilter(value)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div className={styles.commandRight}>
            <label className={styles.searchWrap}>
              <span className={styles.searchIcon} aria-hidden="true">
                <MagnifyingGlassIcon size={14} />
              </span>
              <input
                type="search"
                className={styles.searchInput}
                aria-label="Search Workshop plugins"
                placeholder="Search templates & bridges…"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </label>
          </div>
        </div>

        <div className={styles.content}>
          <div className={styles.canvas}>
            {error && (
              <div className={styles.statusBanner} data-tone="error">
                {error}
              </div>
            )}

            {loading ? (
              <div className={styles.emptyWrap}>
                <EmptyState
                  icon={<SparklesIcon size={24} />}
                  title="Loading Workshop…"
                  description="Fetching official templates and workspace installations."
                />
              </div>
            ) : tab === 'discover' ? (
              <>
                <div className={styles.intro}>
                  <h2 className={styles.introTitle}>Extend your BubAI workspace</h2>
                  <p className={styles.introSub}>
                    Hydrate local CLI tool agents or connect stateless remote bots &amp; IM bridges via signed HTTPS webhooks.
                  </p>
                </div>

                {filteredCatalog.length === 0 ? (
                  <div className={styles.emptyWrap}>
                    <EmptyState
                      icon={<SparklesIcon size={24} />}
                      title="No matching plugins"
                      description="Clear your search filter or import a custom declarative workshop.json manifest."
                      action={
                        query ? (
                          <Button onClick={() => setQuery('')}>Clear search</Button>
                        ) : undefined
                      }
                    />
                  </div>
                ) : (
                  <>
                    {cliTemplates.length > 0 && (
                      <section className={styles.group} aria-label="CLI Bot Templates">
                        <div className={styles.groupHeader}>
                          <div className={styles.groupTitleWrap}>
                            <h3 className={styles.groupTitle}>CLI Bot Templates</h3>
                            <span className={styles.groupSub}>
                              Local CLI tools hydrated via Driver × Spec
                            </span>
                          </div>
                          <span className={styles.groupCount}>{cliTemplates.length}</span>
                        </div>
                        <div className={styles.grid}>
                          {cliTemplates.map(renderPluginCard)}
                        </div>
                      </section>
                    )}

                    {remoteBots.length > 0 && (
                      <section className={styles.group} aria-label="Remote Bots and IM Bridges">
                        <div className={styles.groupHeader}>
                          <div className={styles.groupTitleWrap}>
                            <h3 className={styles.groupTitle}>Remote Bots &amp; IM Bridges</h3>
                            <span className={styles.groupSub}>
                              Stateless HTTPS webhooks for Workers, VPS, Feishu, Slack &amp; Telegram
                            </span>
                          </div>
                          <span className={styles.groupCount}>{remoteBots.length}</span>
                        </div>
                        <div className={styles.grid}>
                          {remoteBots.map(renderPluginCard)}
                        </div>
                      </section>
                    )}
                  </>
                )}
              </>
            ) : filteredInstallations.length === 0 ? (
              <div className={styles.emptyWrap}>
                <EmptyState
                  icon={<SparklesIcon size={24} />}
                  title="No installed plugins yet"
                  description="Install a CLI Bot Template or connect a Remote Bot / IM Bridge from Discover."
                  action={
                    <Button variant="primary" onClick={() => setTab('discover')}>
                      Browse Discover
                    </Button>
                  }
                />
              </div>
            ) : (
              <section className={styles.group} aria-label="Installed plugins">
                <div className={styles.groupHeader}>
                  <div className={styles.groupTitleWrap}>
                    <h3 className={styles.groupTitle}>Installed in Workspace</h3>
                    <span className={styles.groupSub}>
                      Click any installation to edit credentials, test connectivity, or inspect deliveries
                    </span>
                  </div>
                  <span className={styles.groupCount}>{filteredInstallations.length}</span>
                </div>
                <div className={styles.grid}>
                  {filteredInstallations.map((inst) => {
                    const plugin = pluginById.get(inst.pluginId);
                    const isSelected = selectedInstallationId === inst.id;
                    return (
                      <button
                        key={inst.id}
                        type="button"
                        className={styles.card}
                        data-selected={isSelected ? 'true' : undefined}
                        data-workshop-installation={inst.id}
                        onClick={() => {
                          setSelectedPluginId(inst.pluginId);
                          setSelectedInstallationId((prev) => (prev === inst.id ? null : inst.id));
                        }}
                      >
                        <span
                          className={styles.cardIcon}
                          style={
                            plugin?.icon?.background
                              ? { background: plugin.icon.background }
                              : undefined
                          }
                          aria-hidden="true"
                        >
                          {renderPluginIconText(plugin?.icon)}
                        </span>
                        <div className={styles.cardBody}>
                          <div className={styles.cardTitleRow}>
                            <h3 className={styles.cardTitle}>{inst.name}</h3>
                            <span className={styles.cardChevron} aria-hidden="true">
                              <ArrowRightIcon size={14} />
                            </span>
                          </div>
                          <p className={styles.cardTagline}>
                            {inst.endpointUrl || plugin?.tagline || inst.pluginId}
                          </p>
                          <div className={styles.cardMetaRow}>
                            <span className={styles.cardMetaLeft}>
                              <span>{inst.transportMode || inst.kind}</span>
                              <span>·</span>
                              <span>{inst.pluginId}</span>
                            </span>
                            <span
                              className={styles.statusDot}
                              data-state={inst.status === 'active' ? 'active' : 'degraded'}
                            >
                              {inst.status}
                            </span>
                          </div>
                        </div>
                      </button>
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
          agents={agents}
          onClose={() => {
            setSelectedPluginId(null);
            setSelectedInstallationId(null);
          }}
          onChanged={(nextInst) => {
            if (nextInst) {
              setInstallations((prev) => {
                const idx = prev.findIndex((i) => i.id === nextInst.id);
                if (idx >= 0) {
                  const copy = [...prev];
                  copy[idx] = nextInst;
                  return copy;
                }
                return [nextInst, ...prev];
              });
              setSelectedInstallationId(nextInst.id);
              setSelectedPluginId(nextInst.pluginId);
            } else {
              setSelectedInstallationId(null);
            }
            void loadAll();
          }}
        />
      )}

      <ImportWorkshopDialog
        open={importOpen}
        serverHttp={serverHttp}
        onOpenChange={setImportOpen}
        onImported={(plugin) => {
          void loadAll();
          setTab('discover');
          setSelectedInstallationId(null);
          setSelectedPluginId(plugin.id);
        }}
      />
    </div>
  );
}
