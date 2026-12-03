import { useCallback, useEffect, useMemo, useState } from 'react';
import { PlusIcon, SparklesIcon } from '../../design-system/icons';
import { Badge } from '../../design-system/ui/Badge';
import { Button } from '../../design-system/ui/Button';
import { EmptyState } from '../../design-system/ui/EmptyState';
import { PanelHeader } from '../../design-system/ui/PanelHeader';
import { Tabs, type TabItem } from '../../design-system/ui/Tabs';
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
  const [catalog, setCatalog] = useState<WorkshopPluginManifest[]>([]);
  const [installations, setInstallations] = useState<WorkshopInstallation[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedPluginId, setSelectedPluginId] = useState<string | null>(null);
  const [selectedInstallationId, setSelectedInstallationId] = useState<string | null>(null);
  const [importOpen, setImportOpen] = useState(false);

  const loadAll = useCallback(async (options?: { silent?: boolean }) => {
    if (!options?.silent) setLoading(true);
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
      if (!options?.silent) setLoading(false);
    }
  }, [serverHttp]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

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

  const filteredCatalog = useMemo(
    () =>
      kindFilter === 'all'
        ? catalog
        : catalog.filter((p) => p.kind === kindFilter),
    [catalog, kindFilter],
  );

  const filteredInstallations = useMemo(
    () =>
      kindFilter === 'all'
        ? installations
        : installations.filter((i) => i.kind === kindFilter),
    [installations, kindFilter],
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

  const tabItems: TabItem<WorkshopTab>[] = [
    { value: 'discover', label: `Discover (${catalog.length})` },
    { value: 'installed', label: `Installed (${installations.length})` },
  ];

  return (
    <div className={styles.shell}>
      <main className={styles.page} data-workshop-page="true">
        <PanelHeader
          title={
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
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

        <div className={styles.toolbar}>
          <Tabs
            label="Workshop sections"
            variant="panel"
            value={tab}
            onValueChange={(value) => setTab(value as WorkshopTab)}
            items={tabItems}
          />
          <div className={styles.filterPills} role="group" aria-label="Filter by plugin type">
            {(
              [
                ['all', 'All'],
                ['bot-template', 'CLI Bot Templates'],
                ['remote-bot', 'Remote Bots & Bridges'],
              ] as const
            ).map(([value, label]) => (
              <button
                key={value}
                type="button"
                className={styles.filterPill}
                data-active={kindFilter === value ? 'true' : undefined}
                onClick={() => setKindFilter(value)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className={styles.content}>
          {error && (
            <div className={styles.statusBanner} data-tone="error" style={{ marginBottom: 16 }}>
              {error}
            </div>
          )}

          {loading ? (
            <div className={styles.emptyWrap}>
              <EmptyState
                icon={<SparklesIcon size={24} />}
                title="Loading Workshop…"
                description="Fetching official templates and installed plugins."
              />
            </div>
          ) : tab === 'discover' ? (
            filteredCatalog.length === 0 ? (
              <div className={styles.emptyWrap}>
                <EmptyState
                  icon={<SparklesIcon size={24} />}
                  title="No plugins found"
                  description="Try switching the filter or import a custom workshop.json manifest."
                />
              </div>
            ) : (
              <div className={styles.grid}>
                {filteredCatalog.map((plugin) => {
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
                      <div className={styles.cardTop}>
                        <span
                          className={styles.cardIcon}
                          style={
                            plugin.icon?.background
                              ? { background: plugin.icon.background }
                              : undefined
                          }
                          aria-hidden="true"
                        >
                          {renderPluginIconText(plugin.icon)}
                        </span>
                        <div className={styles.cardBadges}>
                          <Badge tone="neutral">
                            {plugin.kind === 'bot-template' ? 'CLI Template' : 'Remote Bot'}
                          </Badge>
                          {installedCount > 0 && (
                            <Badge tone="success">Installed ({installedCount})</Badge>
                          )}
                        </div>
                      </div>
                      <div>
                        <h3 className={styles.cardTitle}>{plugin.name}</h3>
                        <p className={styles.cardTagline}>{plugin.tagline}</p>
                      </div>
                      <div className={styles.cardFooter}>
                        <span className={styles.tagList}>
                          {plugin.category && <span className={styles.tag}>{plugin.category}</span>}
                          <span className={styles.tag}>{plugin.author?.name || 'BubAI'}</span>
                        </span>
                        <span>v{plugin.version}</span>
                      </div>
                    </button>
                  );
                })}
              </div>
            )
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
                    <div className={styles.cardTop}>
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
                      <div className={styles.cardBadges}>
                        <Badge tone={inst.status === 'active' ? 'success' : 'neutral'}>
                          {inst.status}
                        </Badge>
                      </div>
                    </div>
                    <div>
                      <h3 className={styles.cardTitle}>{inst.name}</h3>
                      <p className={styles.cardTagline}>
                        {inst.endpointUrl || plugin?.tagline || inst.pluginId}
                      </p>
                    </div>
                    <div className={styles.cardFooter}>
                      <span>{inst.pluginId}</span>
                      <span>{inst.transportMode || inst.kind}</span>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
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
                const idx = prev.findIndex((item) => item.id === nextInst.id);
                if (idx >= 0) {
                  const next = [...prev];
                  next[idx] = nextInst;
                  return next;
                }
                return [nextInst, ...prev];
              });
              setSelectedInstallationId(nextInst.id);
              setSelectedPluginId(nextInst.pluginId);
            } else {
              const removedId = selectedInstallationId;
              if (removedId) {
                setInstallations((prev) => prev.filter((item) => item.id !== removedId));
              }
              setSelectedInstallationId(null);
            }
            void loadAll({ silent: true });
          }}
        />
      )}

      <ImportWorkshopDialog
        open={importOpen}
        serverHttp={serverHttp}
        onOpenChange={setImportOpen}
        onImported={(plugin) => {
          void loadAll({ silent: true });
          setTab('discover');
          setSelectedInstallationId(null);
          setSelectedPluginId(plugin.id);
        }}
      />
    </div>
  );
}
