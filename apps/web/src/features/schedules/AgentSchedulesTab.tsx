import * as React from 'react';
import type { AgentSchedule } from '@buzz-botmux/chat-client';
import { Button } from '../../design-system/ui/Button';
import { ScheduleEditorDialog } from './ScheduleEditorDialog';
import { ScheduleRow } from './ScheduleRow';
import { useSchedules } from './useSchedules';
import styles from './Schedules.module.css';

export interface AgentSchedulesTabProps {
  agentId: string;
  agentName: string;
  channels: Array<{ id: string; name: string }>;
  apiBaseUrl: string;
  apiFetch: typeof fetch;
  refreshSignal?: number;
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
  onSelectChannel,
  onOpenMessage,
}: AgentSchedulesTabProps) {
  const [editorOpen, setEditorOpen] = React.useState(false);
  const [editing, setEditing] = React.useState<AgentSchedule | null>(null);

  const channelNameById = React.useMemo(
    () => new Map(channels.map((c) => [c.id, c.name])),
    [channels],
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

  const active = schedules.filter((s) => s.enabled);
  const inactive = schedules.filter((s) => !s.enabled);

  return (
    <div>
      <div className={styles.headerRow}>
        <span className={styles.sectionTitle}>定时任务（{schedules.length}）</span>
        <Button
          type="button"
          size="sm"
          disabled={!channels.length}
          onClick={() => {
            setEditing(null);
            setEditorOpen(true);
          }}
        >
          新建定时任务
        </Button>
      </div>

      {error && <div className={styles.errorText} style={{ marginBottom: 8 }}>{error}</div>}

      {loading && !schedules.length ? (
        <div className={styles.emptyBox}>加载定时任务中…</div>
      ) : !schedules.length ? (
        <div className={styles.emptyBox}>
          <div>{agentName} 还没有定时任务</div>
          <div>可在频道里直接说「@{agentName} 每天 9 点总结项目进展」，或点击上方「新建定时任务」。</div>
        </div>
      ) : (
        <div className={styles.list}>
          {active.map((s) => (
            <ScheduleRow
              key={s.id}
              schedule={s}
              channelName={channelNameById.get(s.channelId)}
              refreshSignal={refreshSignal}
              onSelectChannel={onSelectChannel}
              onOpenMessage={onOpenMessage}
              onToggle={toggleSchedule}
              onRunNow={runScheduleNow}
              onEdit={(row) => { setEditing(row); setEditorOpen(true); }}
              onDelete={deleteSchedule}
              onLoadRuns={loadRuns}
            />
          ))}
          {inactive.length > 0 && active.length > 0 && (
            <div className={styles.sectionTitle} style={{ marginTop: 8 }}>已暂停 / 已完成</div>
          )}
          {inactive.map((s) => (
            <ScheduleRow
              key={s.id}
              schedule={s}
              channelName={channelNameById.get(s.channelId)}
              refreshSignal={refreshSignal}
              onSelectChannel={onSelectChannel}
              onOpenMessage={onOpenMessage}
              onToggle={toggleSchedule}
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
