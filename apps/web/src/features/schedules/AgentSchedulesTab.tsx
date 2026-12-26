import * as React from 'react';
import { useTranslation } from 'react-i18next';
import type { AgentProgressSnapshot, AgentSchedule } from '@bubai/chat-client';
import {
  getChannelDisplayTitle,
  type ChannelAutoTitleStatus,
} from '../channel-navigation/channel-display';
import { Button } from '../../design-system/ui/Button';
import {
  QuotaErrorBanner,
  extractQuotaErrorFromUnknown,
  type QuotaErrorState,
} from '../auth/QuotaErrorBanner';
import { ScheduleEditorDialog } from './ScheduleEditorDialog';
import { ScheduleRow } from './ScheduleRow';
import { useSchedules } from './useSchedules';
import styles from './Schedules.module.css';

export interface AgentSchedulesTabProps {
  agentId: string;
  agentName: string;
  channels: Array<{
    id: string;
    name: string;
    kind?: string;
    topic?: string;
    autoTitleStatus?: ChannelAutoTitleStatus;
  }>;
  apiBaseUrl: string;
  apiFetch: typeof fetch;
  refreshSignal?: number;
  scheduleProgressById?: Record<string, AgentProgressSnapshot>;
  onSelectChannel?: (channelId: string) => void;
  onOpenMessage?: (channelId: string, messageId: string) => void;
}

export function AgentSchedulesTab({
  agentId,
  agentName,
  channels,
  apiBaseUrl,
  apiFetch,
  refreshSignal = 0,
  scheduleProgressById,
  onSelectChannel,
  onOpenMessage,
}: AgentSchedulesTabProps) {
  const { t } = useTranslation(['agents', 'common', 'chat']);
  const [editorOpen, setEditorOpen] = React.useState(false);
  const [editing, setEditing] = React.useState<AgentSchedule | null>(null);
  const [quotaError, setQuotaError] = React.useState<QuotaErrorState | null>(null);

  const channelTitleById = React.useMemo(
    () => new Map(channels.map((c) => [c.id, getChannelDisplayTitle(c, t)])),
    [channels, t],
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
    listUrl: `${apiBaseUrl}/api/agents/${encodeURIComponent(agentId)}/schedules`,
    apiBaseUrl,
    apiFetch,
    refreshSignal,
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

  const active = schedules
    .filter((s) => s.enabled || s.lastRunStatus === 'running')
    .sort((a, b) => Number(b.lastRunStatus === 'running') - Number(a.lastRunStatus === 'running'));
  const inactive = schedules.filter((s) => !s.enabled && s.lastRunStatus !== 'running');

  return (
    <div>
      <div className={styles.headerRow}>
        <span className={styles.sectionTitle}>
          {t('agents:schedule.tab.headerCount', 'Schedules ({count})', { count: schedules.length })}
        </span>
        <Button
          type="button"
          variant="primary"
          size="sm"
          disabled={!channels.length}
          onClick={() => {
            setEditing(null);
            setEditorOpen(true);
          }}
        >
          {t('agents:schedule.editor.createTitle', 'New schedule')}
        </Button>
      </div>

      {quotaError && (
        <div style={{ marginBottom: 8 }}>
          <QuotaErrorBanner
            message={quotaError.message}
            resource={quotaError.resource}
            onDismiss={() => setQuotaError(null)}
          />
        </div>
      )}
      {error && <div className={styles.errorText} style={{ marginBottom: 8 }}>{error}</div>}

      {loading && !schedules.length ? (
        <div className={styles.emptyBox}>{t('agents:schedule.tab.loading', 'Loading schedules...')}</div>
      ) : !schedules.length ? (
        <div className={styles.emptyBox}>
          <div>{t('agents:schedule.tab.emptyTitle', '{name} has no schedules yet', { name: agentName })}</div>
          <div>
            {t(
              'agents:schedule.tab.emptyHint',
              'Say "@{name} summarize project progress every day at 9 AM" in a channel, or click "New schedule" above.',
              { name: agentName },
            )}
          </div>
        </div>
      ) : (
        <div className={styles.list}>
          {active.map((s) => (
            <ScheduleRow
              key={s.id}
              schedule={s}
              liveProgress={scheduleProgressById?.[s.id]}
              channelTitle={channelTitleById.get(s.channelId)}
              refreshSignal={refreshSignal}
              onSelectChannel={onSelectChannel}
              onOpenMessage={onOpenMessage}
              onToggle={handleToggleSchedule}
              onRunNow={runScheduleNow}
              onEdit={(row) => { setEditing(row); setEditorOpen(true); }}
              onDelete={deleteSchedule}
              onLoadRuns={loadRuns}
            />
          ))}
          {inactive.length > 0 && active.length > 0 && (
            <div className={styles.sectionTitle} style={{ marginTop: 8 }}>
              {t('agents:schedule.tab.pausedOrDone', 'Paused / Completed')}
            </div>
          )}
          {inactive.map((s) => (
            <ScheduleRow
              key={s.id}
              schedule={s}
              channelTitle={channelTitleById.get(s.channelId)}
              refreshSignal={refreshSignal}
              onSelectChannel={onSelectChannel}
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

      <ScheduleEditorDialog
        open={editorOpen}
        onOpenChange={setEditorOpen}
        editing={editing}
        fixedBotId={agentId}
        channels={channels}
        onSubmit={saveSchedule}
      />
    </div>
  );
}
