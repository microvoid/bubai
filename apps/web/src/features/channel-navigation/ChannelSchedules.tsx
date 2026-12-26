import * as React from 'react';
import { useTranslation } from 'react-i18next';
import type { AgentProgressSnapshot, AgentSchedule } from '@bubai/chat-client';
import { CaretDownIcon, CaretRightIcon, ClockIcon, PlusIcon, XIcon } from '../../design-system/icons';
import { DotPattern } from '../../design-system/magic';
import { IconButton } from '../../design-system/ui/IconButton';
import { PanelHeader } from '../../design-system/ui/PanelHeader';
import {
  QuotaErrorBanner,
  extractQuotaErrorFromUnknown,
  type QuotaErrorState,
} from '../auth/QuotaErrorBanner';
import { ScheduleEditorDialog } from '../schedules/ScheduleEditorDialog';
import { ScheduleRow } from '../schedules/ScheduleRow';
import { useSchedules } from '../schedules/useSchedules';
import styles from '../schedules/Schedules.module.css';

export interface ChannelSchedulesPanelProps {
  channelId: string;
  channelName: string;
  channelHasHashPrefix?: boolean;
  bots: Array<{ id: string; name: string }>;
  apiBaseUrl: string;
  apiFetch: typeof fetch;
  refreshSignal?: number;
  scheduleProgressById?: Record<string, AgentProgressSnapshot>;
  onActiveCountChange?: (count: number) => void;
  onRunningSchedulesChange?: (running: AgentSchedule[]) => void;
  onOpenMessage?: (channelId: string, messageId: string) => void;
  onClose: () => void;
}

export function ChannelSchedulesPanel({
  channelId,
  channelName,
  channelHasHashPrefix = true,
  bots,
  apiBaseUrl,
  apiFetch,
  refreshSignal = 0,
  scheduleProgressById,
  onActiveCountChange,
  onRunningSchedulesChange,
  onOpenMessage,
  onClose,
}: ChannelSchedulesPanelProps) {
  const { t } = useTranslation(['agents', 'common']);
  const [editorOpen, setEditorOpen] = React.useState(false);
  const [editing, setEditing] = React.useState<AgentSchedule | null>(null);
  const [pausedExpanded, setPausedExpanded] = React.useState(false);
  const [quotaError, setQuotaError] = React.useState<QuotaErrorState | null>(null);

  const botNameById = React.useMemo(
    () => new Map(bots.map((b) => [b.id, b.name])),
    [bots],
  );

  const handleSchedulesChange = React.useCallback(
    (rows: AgentSchedule[]) => {
      onActiveCountChange?.(rows.filter((s) => s.enabled || s.lastRunStatus === 'running').length);
      onRunningSchedulesChange?.(rows.filter((s) => s.lastRunStatus === 'running'));
    },
    [onActiveCountChange, onRunningSchedulesChange],
  );

  const {
    schedules,
    loading,
    error,
    toggleSchedule,
    runScheduleNow,
    deleteSchedule,
    loadRuns,
    saveSchedule,
  } = useSchedules({
    listUrl: `${apiBaseUrl}/api/channels/${encodeURIComponent(channelId)}/schedules`,
    apiBaseUrl,
    apiFetch,
    refreshSignal,
    onSchedulesChange: handleSchedulesChange,
  });

  const handleToggleSchedule = React.useCallback(
    async (schedule: AgentSchedule, enabled: boolean) => {
      setQuotaError(null);
      try {
        await toggleSchedule(schedule, enabled);
      } catch (err) {
        const quota = extractQuotaErrorFromUnknown(err);
        if (quota) {
          setQuotaError(quota);
          return;
        }
        throw err;
      }
    },
    [toggleSchedule],
  );

  const activeSchedules = React.useMemo(
    () =>
      schedules
        .filter((s) => s.enabled || s.lastRunStatus === 'running')
        .sort((a, b) => Number(b.lastRunStatus === 'running') - Number(a.lastRunStatus === 'running')),
    [schedules],
  );
  const pausedSchedules = React.useMemo(
    () => schedules.filter((s) => !s.enabled && s.lastRunStatus !== 'running'),
    [schedules],
  );
  const showPausedList = pausedExpanded || activeSchedules.length === 0;

  React.useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || editorOpen) return;
      if (document.querySelector('[role="dialog"], [role="alertdialog"], [role="menu"]')) return;
      event.preventDefault();
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [editorOpen, onClose]);

  const panelTitle = channelHasHashPrefix
    ? t('agents:schedule.channelPanel.title', '#{channel} Schedules', {
        channel: channelName,
      })
    : t('agents:schedule.channelPanel.titlePlain', '{channel} Schedules', {
        channel: channelName,
      });

  return (
    <aside
      aria-label={panelTitle}
      style={{ display: 'flex', flexDirection: 'column', flex: 1, minWidth: 0, minHeight: 0, height: '100%' }}
    >
      <PanelHeader
        title={panelTitle}
        actions={
          <IconButton
            type="button"
            aria-label={t('agents:schedule.channelPanel.closeAria', 'Close schedules panel')}
            icon={<XIcon size={15} aria-hidden="true" />}
            onClick={onClose}
          />
        }
      />

      <div className={styles.panelBody}>
        <button
          type="button"
          className={styles.createActionRow}
          disabled={!bots.length}
          onClick={() => {
            setEditing(null);
            setEditorOpen(true);
          }}
        >
          <PlusIcon size={15} aria-hidden="true" />
          <span>{t('agents:schedule.channelPanel.newTask', 'New schedule')}</span>
        </button>

        {quotaError && (
          <div style={{ padding: '0 10px' }}>
            <QuotaErrorBanner
              message={quotaError.message}
              resource={quotaError.resource}
              onDismiss={() => setQuotaError(null)}
            />
          </div>
        )}
        {error && <div className={styles.errorText} role="alert" style={{ padding: '0 10px' }}>{error}</div>}
        {loading && !schedules.length ? (
          <div className={styles.emptyBox}>{t('common:status.loading', 'Loading...')}</div>
        ) : !schedules.length ? (
          <div className={styles.emptyBox}>
            <DotPattern size={18} dotRadius={0.85} topWash={false} className={styles.emptyDots} />
            <div className={styles.emptyInner}>
              <span className={styles.emptyEmblem} aria-hidden="true">
                <ClockIcon size={18} />
              </span>
              <div className={styles.emptyTitle}>
                {t('agents:schedule.channelPanel.emptyTitle', 'No schedules in this channel yet')}
              </div>
              <div className={styles.emptyHint}>
                {t(
                  'agents:schedule.channelPanel.emptyHint',
                  'Click "New schedule" above, or @mention a Bot in the channel to set up a recurring task.',
                )}
              </div>
            </div>
          </div>
        ) : (
          <div className={styles.groupsStack}>
            {activeSchedules.length > 0 && (
              <div className={styles.groupBlock}>
                <div className={styles.groupLabel}>{t('agents:schedule.status.active', 'Active')}</div>
                <div className={styles.list}>
                  {activeSchedules.map((s) => (
                    <ScheduleRow
                      key={s.id}
                      schedule={s}
                      liveProgress={scheduleProgressById?.[s.id]}
                      botName={botNameById.get(s.botId) || s.botId}
                      refreshSignal={refreshSignal}
                      onOpenMessage={onOpenMessage}
                      onToggle={handleToggleSchedule}
                      onRunNow={runScheduleNow}
                      onEdit={(row) => { setEditing(row); setEditorOpen(true); }}
                      onDelete={deleteSchedule}
                      onLoadRuns={loadRuns}
                    />
                  ))}
                </div>
              </div>
            )}

            {pausedSchedules.length > 0 && (
              <div className={styles.groupBlock}>
                <button
                  type="button"
                  className={styles.groupToggle}
                  aria-expanded={showPausedList}
                  onClick={() => setPausedExpanded((prev) => !prev)}
                >
                  <span>{t('agents:schedule.status.paused', 'Paused')}</span>
                  {showPausedList ? (
                    <CaretDownIcon size={12} aria-hidden="true" />
                  ) : (
                    <CaretRightIcon size={12} aria-hidden="true" />
                  )}
                </button>
                {showPausedList && (
                  <div className={styles.list}>
                    {pausedSchedules.map((s) => (
                      <ScheduleRow
                        key={s.id}
                        schedule={s}
                        botName={botNameById.get(s.botId) || s.botId}
                        refreshSignal={refreshSignal}
                        onOpenMessage={onOpenMessage}
                        onToggle={handleToggleSchedule}
                        onRunNow={runScheduleNow}
                        onEdit={(row) => { setEditing(row); setEditorOpen(true); }}
                        onDelete={deleteSchedule}
                        onLoadRuns={loadRuns}
                      />
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      <ScheduleEditorDialog
        open={editorOpen}
        onOpenChange={setEditorOpen}
        editing={editing}
        fixedChannelId={channelId}
        bots={bots}
        onSubmit={saveSchedule}
      />
    </aside>
  );
}
