import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ArrowsClockwiseIcon,
  CheckIcon,
  CloudUploadIcon,
  DownloadIcon,
  PencilSimpleIcon,
  PlayIcon,
  PlusIcon,
  TableIcon,
  TrashIcon,
  XIcon,
} from '../../../design-system/icons';
import { AlertDialog } from '../../../design-system/ui/AlertDialog';
import { Button } from '../../../design-system/ui/Button';
import { EmptyState } from '../../../design-system/ui/EmptyState';
import { IconButton } from '../../../design-system/ui/IconButton';
import { Input } from '../../../design-system/ui/Input';
import { SearchField } from '../../../design-system/ui/SearchField';
import { Select } from '../../../design-system/ui/Select';
import { Tabs } from '../../../design-system/ui/Tabs';
import { Textarea } from '../../../design-system/ui/Textarea';
import {
  createSiteDbSnapshot,
  deleteSiteDbRow,
  downloadSiteDbExport,
  fetchSiteDbRows,
  fetchSiteDbTables,
  formatBytesCompact,
  insertSiteDbRow,
  isDestructiveClientSql,
  runSiteDbSql,
  updateSiteDbRow,
  type SiteItem,
  type SiteRowsPage,
  type SiteSqlResponse,
  type SiteTableSummary,
} from './site-api';
import styles from './SiteWorkspace.module.css';

type DbPaneTab = 'browse' | 'sql';

const PAGE_SIZE = 50;

export function SiteDatabaseStudio({
  serverHttp,
  sites,
  selectedSiteId,
  onSelectSiteId,
  onReloadSites,
}: {
  serverHttp: string;
  sites: readonly SiteItem[];
  selectedSiteId: string | null;
  onSelectSiteId: (siteId: string) => void;
  onReloadSites: () => Promise<void>;
}) {
  const { t } = useTranslation(['agents', 'common']);
  const activeSite = useMemo(
    () => sites.find((s) => s.id === selectedSiteId) ?? sites[0] ?? null,
    [sites, selectedSiteId],
  );

  const [paneTab, setPaneTab] = useState<DbPaneTab>('browse');
  const [tables, setTables] = useState<SiteTableSummary[]>([]);
  const [dbSizeBytes, setDbSizeBytes] = useState(0);
  const [selectedTable, setSelectedTable] = useState<string | null>(null);
  const [rowsPage, setRowsPage] = useState<SiteRowsPage | null>(null);
  const [offset, setOffset] = useState(0);
  const [search, setSearch] = useState('');
  const [loadingTables, setLoadingTables] = useState(false);
  const [loadingRows, setLoadingRows] = useState(false);
  const [addingRow, setAddingRow] = useState(false);
  const [newRowValues, setNewRowValues] = useState<Record<string, string>>({});
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [editValues, setEditValues] = useState<Record<string, string>>({});
  const [sqlInput, setSqlInput] = useState('SELECT name, type FROM sqlite_master WHERE type = \'table\';');
  const [sqlResult, setSqlResult] = useState<SiteSqlResponse | null>(null);
  const [runningSql, setRunningSql] = useState(false);
  const [confirmDestructiveOpen, setConfirmDestructiveOpen] = useState(false);
  const [snapshotting, setSnapshotting] = useState(false);
  const [banner, setBanner] = useState<{ tone: 'info' | 'error'; text: string } | null>(null);

  const loadTables = useCallback(
    async (siteId: string) => {
      setLoadingTables(true);
      setBanner(null);
      try {
        const res = await fetchSiteDbTables(serverHttp, siteId);
        setTables(res.tables);
        setDbSizeBytes(res.dbSizeBytes);
        setSelectedTable((prev) =>
          prev && res.tables.some((tbl) => tbl.name === prev)
            ? prev
            : (res.tables[0]?.name ?? null),
        );
      } catch (err) {
        setBanner({ tone: 'error', text: err instanceof Error ? err.message : 'Failed to load schema' });
      } finally {
        setLoadingTables(false);
      }
    },
    [serverHttp],
  );

  const loadRows = useCallback(
    async (siteId: string, table: string, nextOffset: number, nextSearch: string) => {
      setLoadingRows(true);
      try {
        const page = await fetchSiteDbRows(serverHttp, siteId, table, {
          limit: PAGE_SIZE,
          offset: nextOffset,
          search: nextSearch,
        });
        setRowsPage(page);
      } catch (err) {
        setBanner({ tone: 'error', text: err instanceof Error ? err.message : 'Failed to load rows' });
      } finally {
        setLoadingRows(false);
      }
    },
    [serverHttp],
  );

  useEffect(() => {
    if (!activeSite) return;
    setOffset(0);
    setRowsPage(null);
    setSqlResult(null);
    void loadTables(activeSite.id);
  }, [activeSite?.id, loadTables]);

  useEffect(() => {
    if (!activeSite || !selectedTable || paneTab !== 'browse') return;
    void loadRows(activeSite.id, selectedTable, offset, search);
  }, [activeSite?.id, selectedTable, offset, search, paneTab, loadRows]);

  const activeTableMeta = useMemo(
    () => tables.find((tbl) => tbl.name === selectedTable) ?? null,
    [tables, selectedTable],
  );

  const resolveRowKey = (row: Record<string, unknown>, pkCol: string | null): string => {
    if (pkCol && row[pkCol] !== undefined && row[pkCol] !== null) return String(row[pkCol]);
    return String(row._rowid_ ?? '');
  };

  const handleInsertRow = async () => {
    if (!activeSite || !selectedTable) return;
    setBanner(null);
    try {
      const payload: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(newRowValues)) {
        if (v !== '') payload[k] = v;
      }
      const res = await insertSiteDbRow(serverHttp, activeSite.id, selectedTable, payload);
      setDbSizeBytes(res.dbSizeBytes);
      setAddingRow(false);
      setNewRowValues({});
      await Promise.all([loadTables(activeSite.id), loadRows(activeSite.id, selectedTable, 0, search)]);
    } catch (err) {
      setBanner({ tone: 'error', text: err instanceof Error ? err.message : 'Insert failed' });
    }
  };

  const handleSaveEdit = async () => {
    if (!activeSite || !selectedTable || !editingKey) return;
    setBanner(null);
    try {
      const res = await updateSiteDbRow(serverHttp, activeSite.id, selectedTable, editingKey, editValues);
      setDbSizeBytes(res.dbSizeBytes);
      setEditingKey(null);
      setEditValues({});
      await loadRows(activeSite.id, selectedTable, offset, search);
    } catch (err) {
      setBanner({ tone: 'error', text: err instanceof Error ? err.message : 'Update failed' });
    }
  };

  const handleDeleteRow = async (rowKey: string) => {
    if (!activeSite || !selectedTable) return;
    setBanner(null);
    try {
      const res = await deleteSiteDbRow(serverHttp, activeSite.id, selectedTable, rowKey);
      setDbSizeBytes(res.dbSizeBytes);
      await Promise.all([loadTables(activeSite.id), loadRows(activeSite.id, selectedTable, offset, search)]);
    } catch (err) {
      setBanner({ tone: 'error', text: err instanceof Error ? err.message : 'Delete failed' });
    }
  };

  const executeSqlNow = async () => {
    if (!activeSite || !sqlInput.trim()) return;
    setRunningSql(true);
    setBanner(null);
    try {
      const res = await runSiteDbSql(serverHttp, activeSite.id, sqlInput);
      setSqlResult(res);
      setDbSizeBytes(res.dbSizeBytes);
      await loadTables(activeSite.id);
    } catch (err) {
      setBanner({ tone: 'error', text: err instanceof Error ? err.message : 'SQL execution failed' });
    } finally {
      setRunningSql(false);
    }
  };

  const handleRunSqlClick = () => {
    if (!sqlInput.trim()) return;
    if (isDestructiveClientSql(sqlInput)) {
      setConfirmDestructiveOpen(true);
      return;
    }
    void executeSqlNow();
  };

  const handleSnapshot = async () => {
    if (!activeSite) return;
    setSnapshotting(true);
    setBanner(null);
    try {
      const snap = await createSiteDbSnapshot(serverHttp, activeSite.id);
      setDbSizeBytes(snap.sizeBytes);
      await onReloadSites();
      setBanner({
        tone: 'info',
        text: t('agents:workshop.site.db.snapshotSaved', 'SQLite snapshot backed up ({size}).', {
          size: formatBytesCompact(snap.sizeBytes),
        }),
      });
    } catch (err) {
      setBanner({ tone: 'error', text: err instanceof Error ? err.message : 'Snapshot failed' });
    } finally {
      setSnapshotting(false);
    }
  };

  if (!activeSite) {
    return (
      <div className={styles.sitesScroll}>
        <EmptyState
          icon={<TableIcon size={24} />}
          title={t('agents:workshop.site.db.noSiteTitle', 'Create a site first')}
          description={t(
            'agents:workshop.site.db.noSiteDescription',
            'Each published site automatically gets its own isolated SQLite database.',
          )}
        />
      </div>
    );
  }

  return (
    <div className={styles.dbShell} data-testid="site-database-studio">
      <div className={styles.dbTopBar}>
        <div className={styles.dbTopLeft}>
          <div className={styles.dbSiteSelectWrap}>
            <Select
              variant="inline"
              size="sm"
              label={t('agents:workshop.site.db.selectSiteAria', 'Select site database')}
              value={activeSite.id}
              groups={[
                {
                  label: '',
                  options: sites.map((s) => ({ value: s.id, label: `${s.name} (${s.slug})` })),
                },
              ]}
              onValueChange={(id) => onSelectSiteId(id)}
            />
          </div>
          <span className={styles.dbStatsText}>
            {tables.length} {t('agents:workshop.site.db.tablesUnit', 'tables')} · {formatBytesCompact(dbSizeBytes)}
          </span>
        </div>

        <div className={styles.dbTopActions}>
          <Button
            size="sm"
            variant="subtle"
            disabled={snapshotting}
            data-testid="site-db-snapshot"
            onClick={() => void handleSnapshot()}
          >
            <CloudUploadIcon size={14} aria-hidden="true" />
            <span>
              {snapshotting
                ? t('agents:workshop.site.db.backingUp', 'Backing up…')
                : t('agents:workshop.site.db.backupR2', 'Backup snapshot')}
            </span>
          </Button>
          <Button
            size="sm"
            variant="subtle"
            onClick={() =>
              void downloadSiteDbExport(
                serverHttp,
                activeSite.id,
                'sqlite',
                `${activeSite.slug}.sqlite`,
              ).catch((err) =>
                setBanner({ tone: 'error', text: err instanceof Error ? err.message : 'Export failed' }),
              )
            }
          >
            <DownloadIcon size={14} aria-hidden="true" />
            <span>.sqlite</span>
          </Button>
          <IconButton
            aria-label={t('common:actions.refresh', 'Refresh')}
            disabled={loadingTables}
            icon={<ArrowsClockwiseIcon size={14} />}
            onClick={() => void loadTables(activeSite.id)}
          />
        </div>
      </div>

      {banner && (
        <div style={{ padding: '10px 18px 0' }}>
          <div className={styles.statusBanner} data-tone={banner.tone} role="status">
            <span>{banner.text}</span>
            <Button size="sm" variant="subtle" onClick={() => setBanner(null)}>
              {t('common:actions.dismiss', 'Dismiss')}
            </Button>
          </div>
        </div>
      )}

      <div className={styles.dbSplit}>
        <aside className={styles.schemaRail} aria-label={t('agents:workshop.site.db.schemaAria', 'Tables')}>
          <div className={styles.schemaRailHeader}>
            <span className={styles.schemaRailTitle}>
              {t('agents:workshop.site.db.tablesHeading', 'Tables')}
            </span>
            <Button
              size="sm"
              variant="subtle"
              onClick={() => {
                setSqlInput(
                  'CREATE TABLE new_table (\n  id INTEGER PRIMARY KEY AUTOINCREMENT,\n  name TEXT NOT NULL,\n  created_at TEXT DEFAULT (datetime(\'now\'))\n);',
                );
                setPaneTab('sql');
              }}
            >
              <PlusIcon size={13} aria-hidden="true" />
              <span>{t('agents:workshop.site.db.newTable', 'New')}</span>
            </Button>
          </div>

          <div className={styles.schemaList}>
            {tables.length === 0 ? (
              <div style={{ padding: '12px 10px' }}>
                <span className={styles.fieldHint}>
                  {loadingTables
                    ? t('common:status.loading', 'Loading…')
                    : t('agents:workshop.site.db.noTables', 'No tables yet. Create one in SQL Console.')}
                </span>
              </div>
            ) : (
              tables.map((tbl) => {
                const isSelected = tbl.name === selectedTable;
                return (
                  <div key={tbl.name}>
                    <button
                      type="button"
                      className={styles.schemaTableBtn}
                      data-active={String(isSelected)}
                      data-testid={`site-db-table-${tbl.name}`}
                      onClick={() => {
                        setSelectedTable(tbl.name);
                        setOffset(0);
                        setAddingRow(false);
                        setEditingKey(null);
                      }}
                    >
                      <span className={styles.schemaTableName}>
                        <TableIcon size={13} aria-hidden="true" />
                        <span>{tbl.name}</span>
                      </span>
                      <span className={styles.schemaRowCount}>{tbl.rowCount}</span>
                    </button>
                    {isSelected && (
                      <div className={styles.schemaColumns}>
                        {tbl.columns.map((col) => (
                          <div key={col.name} className={styles.schemaColRow}>
                            <span className={col.primaryKey ? styles.schemaColPk : undefined}>
                              {col.name}
                              {col.primaryKey ? ' PK' : ''}
                            </span>
                            <span>{col.type}</span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </aside>

        <section className={styles.dbMain}>
          <div className={styles.dbMainHeader}>
            <Tabs
              variant="segmented"
              size="sm"
              fitContent
              label={t('agents:workshop.site.db.modeAria', 'Database workbench view')}
              value={paneTab}
              onValueChange={(v) => setPaneTab(v as DbPaneTab)}
              items={[
                { value: 'browse', label: t('agents:workshop.site.db.tabs.browse', 'Browse data') },
                { value: 'sql', label: t('agents:workshop.site.db.tabs.sql', 'SQL console') },
              ]}
            />
            {paneTab === 'browse' && selectedTable && (
              <div className={styles.dbTopActions}>
                <Button
                  size="sm"
                  variant="subtle"
                  onClick={() =>
                    void downloadSiteDbExport(
                      serverHttp,
                      activeSite.id,
                      'csv',
                      `${selectedTable}.csv`,
                      selectedTable,
                    ).catch((err) =>
                      setBanner({ tone: 'error', text: err instanceof Error ? err.message : 'Export failed' }),
                    )
                  }
                >
                  CSV
                </Button>
                <Button
                  size="sm"
                  variant="subtle"
                  onClick={() =>
                    void downloadSiteDbExport(
                      serverHttp,
                      activeSite.id,
                      'json',
                      `${selectedTable}.json`,
                      selectedTable,
                    ).catch((err) =>
                      setBanner({ tone: 'error', text: err instanceof Error ? err.message : 'Export failed' }),
                    )
                  }
                >
                  JSON
                </Button>
                <Button
                  size="sm"
                  variant="primary"
                  data-testid="site-db-add-row"
                  onClick={() => setAddingRow((prev) => !prev)}
                >
                  <PlusIcon size={13} aria-hidden="true" />
                  <span>{t('agents:workshop.site.db.addRow', 'Add row')}</span>
                </Button>
              </div>
            )}
          </div>

          {paneTab === 'browse' ? (
            <div className={styles.dbContent}>
              {!selectedTable || !activeTableMeta ? (
                <div className={styles.sitesScroll}>
                  <EmptyState
                    icon={<TableIcon size={22} />}
                    title={t('agents:workshop.site.db.selectTableTitle', 'Select or create a table')}
                    description={t(
                      'agents:workshop.site.db.selectTableDescription',
                      'Pick a table from the schema tree or run CREATE TABLE in the SQL console.',
                    )}
                    action={
                      <Button size="sm" variant="primary" onClick={() => setPaneTab('sql')}>
                        {t('agents:workshop.site.db.openSql', 'Open SQL console')}
                      </Button>
                    }
                  />
                </div>
              ) : (
                <>
                  <div className={styles.tableToolbar}>
                    <div className={styles.searchWrap}>
                      <SearchField
                        value={search}
                        onValueChange={(val) => {
                          setSearch(val);
                          setOffset(0);
                        }}
                        placeholder={t('agents:workshop.site.db.searchRowsPlaceholder', 'Search rows…')}
                      />
                    </div>
                    <span className={styles.countMuted}>
                      {rowsPage ? `${rowsPage.total} ${t('agents:workshop.site.db.rowsUnit', 'rows')}` : '—'}
                    </span>
                  </div>

                  {addingRow && (
                    <div className={styles.inlineAddForm} data-testid="site-db-add-row-form">
                      <div className={styles.inlineAddGrid}>
                        {activeTableMeta.columns.map((col) => (
                          <div key={col.name} className={styles.field}>
                            <label className={styles.fieldLabel} htmlFor={`add-col-${col.name}`}>
                              {col.name} <span className={styles.countMuted}>({col.type})</span>
                            </label>
                            <Input
                              id={`add-col-${col.name}`}
                              controlSize="sm"
                              placeholder={col.primaryKey ? 'auto' : col.defaultValue ?? ''}
                              value={newRowValues[col.name] ?? ''}
                              onChange={(e) =>
                                setNewRowValues((prev) => ({ ...prev, [col.name]: e.target.value }))
                              }
                            />
                          </div>
                        ))}
                      </div>
                      <div className={styles.dialogFooter}>
                        <Button size="sm" variant="subtle" onClick={() => setAddingRow(false)}>
                          {t('common:actions.cancel', 'Cancel')}
                        </Button>
                        <Button
                          size="sm"
                          variant="primary"
                          data-testid="site-db-add-row-submit"
                          onClick={() => void handleInsertRow()}
                        >
                          {t('agents:workshop.site.db.insertRowSubmit', 'Insert row')}
                        </Button>
                      </div>
                    </div>
                  )}

                  <div className={styles.dataGridWrap}>
                    <table className={styles.dataTable}>
                      <thead>
                        <tr>
                          {activeTableMeta.columns.map((col) => (
                            <th key={col.name}>{col.name}</th>
                          ))}
                          <th style={{ width: 90 }}>{t('agents:workshop.site.db.actionsCol', 'Actions')}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {!rowsPage || rowsPage.rows.length === 0 ? (
                          <tr>
                            <td colSpan={activeTableMeta.columns.length + 1} style={{ padding: '24px 16px' }}>
                              <span className={styles.fieldHint}>
                                {loadingRows
                                  ? t('common:status.loading', 'Loading…')
                                  : t('agents:workshop.site.db.emptyRows', 'No rows in this table yet.')}
                              </span>
                            </td>
                          </tr>
                        ) : (
                          rowsPage.rows.map((row, idx) => {
                            const rk = resolveRowKey(row, rowsPage.primaryKeyColumn);
                            const isEditing = editingKey === rk && rk !== '';
                            return (
                              <tr key={rk || String(idx)}>
                                {activeTableMeta.columns.map((col) => {
                                  const rawVal = row[col.name];
                                  if (isEditing && !col.primaryKey) {
                                    return (
                                      <td key={col.name}>
                                        <Input
                                          controlSize="sm"
                                          value={editValues[col.name] ?? ''}
                                          onChange={(e) =>
                                            setEditValues((prev) => ({ ...prev, [col.name]: e.target.value }))
                                          }
                                        />
                                      </td>
                                    );
                                  }
                                  return (
                                    <td key={col.name} title={rawVal === null ? 'NULL' : String(rawVal ?? '')}>
                                      {rawVal === null || rawVal === undefined ? (
                                        <span className={styles.nullVal}>NULL</span>
                                      ) : (
                                        String(rawVal)
                                      )}
                                    </td>
                                  );
                                })}
                                <td>
                                  {isEditing ? (
                                    <div className={styles.rowActions}>
                                      <IconButton
                                        aria-label={t('common:actions.save', 'Save')}
                                        icon={<CheckIcon size={14} />}
                                        onClick={() => void handleSaveEdit()}
                                      />
                                      <IconButton
                                        aria-label={t('common:actions.cancel', 'Cancel')}
                                        icon={<XIcon size={14} />}
                                        onClick={() => setEditingKey(null)}
                                      />
                                    </div>
                                  ) : (
                                    <div className={styles.rowActions}>
                                      <IconButton
                                        aria-label={t('common:actions.edit', 'Edit')}
                                        icon={<PencilSimpleIcon size={14} />}
                                        onClick={() => {
                                          const init: Record<string, string> = {};
                                          for (const col of activeTableMeta.columns) {
                                            if (!col.primaryKey) {
                                              init[col.name] = row[col.name] === null || row[col.name] === undefined
                                                ? ''
                                                : String(row[col.name]);
                                            }
                                          }
                                          setEditingKey(rk);
                                          setEditValues(init);
                                        }}
                                      />
                                      <IconButton
                                        aria-label={t('common:actions.delete', 'Delete')}
                                        icon={<TrashIcon size={14} />}
                                        onClick={() => void handleDeleteRow(rk)}
                                      />
                                    </div>
                                  )}
                                </td>
                              </tr>
                            );
                          })
                        )}
                      </tbody>
                    </table>
                  </div>

                  {rowsPage && rowsPage.total > PAGE_SIZE && (
                    <div className={styles.paginationBar}>
                      <span>
                        {offset + 1}–{Math.min(offset + PAGE_SIZE, rowsPage.total)} / {rowsPage.total}
                      </span>
                      <div className={styles.rowActions}>
                        <Button
                          size="sm"
                          variant="subtle"
                          disabled={offset <= 0}
                          onClick={() => setOffset((prev) => Math.max(0, prev - PAGE_SIZE))}
                        >
                          {t('agents:workshop.site.db.previousPage', 'Previous')}
                        </Button>
                        <Button
                          size="sm"
                          variant="subtle"
                          disabled={offset + PAGE_SIZE >= rowsPage.total}
                          onClick={() => setOffset((prev) => prev + PAGE_SIZE)}
                        >
                          {t('agents:workshop.site.db.nextPage', 'Next')}
                        </Button>
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>
          ) : (
            <div className={styles.sqlConsole}>
              <div className={styles.sqlEditorPane}>
                <Textarea
                  variant="code"
                  rows={6}
                  data-testid="site-db-sql-input"
                  value={sqlInput}
                  onChange={(e) => setSqlInput(e.target.value)}
                  onKeyDown={(e) => {
                    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                      e.preventDefault();
                      handleRunSqlClick();
                    }
                  }}
                  placeholder="SELECT * FROM items LIMIT 50;"
                />
                <div className={styles.sqlActionsBar}>
                  <div className={styles.sqlSnippetRow}>
                    {selectedTable && (
                      <Button
                        size="sm"
                        variant="subtle"
                        onClick={() => setSqlInput(`SELECT * FROM "${selectedTable}" LIMIT 50;`)}
                      >
                        SELECT {selectedTable}
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="subtle"
                      onClick={() =>
                        setSqlInput("SELECT name, sql FROM sqlite_master WHERE type = 'table';")
                      }
                    >
                      Schema
                    </Button>
                  </div>
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={runningSql || !sqlInput.trim()}
                    data-testid="site-db-sql-run"
                    onClick={handleRunSqlClick}
                  >
                    <PlayIcon size={13} aria-hidden="true" />
                    <span>
                      {runningSql
                        ? t('agents:workshop.site.db.runningSql', 'Running…')
                        : t('agents:workshop.site.db.runSql', 'Run SQL (⌘↵)')}
                    </span>
                  </Button>
                </div>
              </div>

              {sqlResult && (
                <>
                  <div className={styles.sqlMetaBar} data-testid="site-db-sql-meta">
                    <span>
                      {sqlResult.rowCount} {t('agents:workshop.site.db.rowsUnit', 'rows')}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span>
                      {sqlResult.changes} {t('agents:workshop.site.db.changesUnit', 'changes')}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span>{sqlResult.durationMs} ms</span>
                  </div>
                  <div className={styles.dataGridWrap}>
                    {sqlResult.columns.length > 0 ? (
                      <table className={styles.dataTable} data-testid="site-db-sql-results">
                        <thead>
                          <tr>
                            {sqlResult.columns.map((col) => (
                              <th key={col}>{col}</th>
                            ))}
                          </tr>
                        </thead>
                        <tbody>
                          {sqlResult.rows.map((row, i) => (
                            <tr key={i}>
                              {sqlResult.columns.map((col) => (
                                <td key={col}>
                                  {row[col] === null || row[col] === undefined ? (
                                    <span className={styles.nullVal}>NULL</span>
                                  ) : (
                                    String(row[col])
                                  )}
                                </td>
                              ))}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    ) : (
                      <div style={{ padding: '16px 18px' }}>
                        <span className={styles.fieldHint}>
                          {t('agents:workshop.site.db.statementComplete', 'Statement executed successfully.')}
                        </span>
                      </div>
                    )}
                  </div>
                </>
              )}
            </div>
          )}
        </section>
      </div>

      {confirmDestructiveOpen && (
        <AlertDialog
          title={t('agents:workshop.site.db.confirmDestructiveTitle', 'Run destructive SQL?')}
          description={t(
            'agents:workshop.site.db.confirmDestructiveDescription',
            'This statement drops schema objects or modifies rows without a WHERE clause. Consider creating an R2 snapshot first.',
          )}
          onClose={() => setConfirmDestructiveOpen(false)}
          actions={
            <>
              <Button variant="subtle" onClick={() => setConfirmDestructiveOpen(false)}>
                {t('common:actions.cancel', 'Cancel')}
              </Button>
              <Button
                variant="destructive"
                onClick={() => {
                  setConfirmDestructiveOpen(false);
                  void executeSqlNow();
                }}
              >
                {t('agents:workshop.site.db.confirmRun', 'Execute anyway')}
              </Button>
            </>
          }
        />
      )}
    </div>
  );
}
