import * as React from 'react';
import type { AgentSchedule, AgentScheduleRun } from '@buzz-botmux/chat-client';
import { Button } from '../../design-system/ui/Button';
import { ScheduleEditorDialog } from './ScheduleEditorDialog';
import { ScheduleRow } from './ScheduleRow';
import styles from './Schedules.module.css';

export interface AgentSchedulesTabProps {
  agentId: string;
  agentName: string;
  channels: Array<{ id: string; name: string }>;
  apiBaseUrl: string;
  apiFetch: typeof fetch;
  refreshSignal?: number;
  onSelectChannel?: (channelId: string) => void;
}

export function AgentSchedulesTab({
  agentId,
  agentName,
  channels,
  apiBaseUrl,
  apiFetch,
  refreshSignal = 0,
  onSelectChannel,
}: AgentSchedulesTabProps) {
  const [schedules, setSchedules] = React.useState<AgentSchedule[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [editorOpen, setEditorOpen] = React.useState(false);
  const [editing, setEditing] = React.useState<AgentSchedule | null>(null);

  const channelNameById = React.useMemo(
    () => new Map(channels.map((c) => [c.id, c.name])),
    [channels],
  );

  const load = React.useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await apiFetch(`${apiBaseUrl}/api/agents/${encodeURIComponent(agentId)}/schedules`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as { schedules?: AgentSchedule[] };
      setSchedules(data.schedules ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载定时任务失败');
    } finally {
      setLoading(false);
    }
  }, [agentId, apiBaseUrl, apiFetch]);

  React.useEffect(() => {
    void load();
  }, [load, refreshSignal]);

  const handleToggle = async (schedule: AgentSchedule, enabled: boolean) => {
    const res = await apiFetch(`${apiBaseUrl}/api/schedules/${encodeURIComponent(schedule.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = (await res.json()) as { schedule: AgentSchedule };
    setSchedules((prev) => prev.map((s) => (s.id === schedule.id ? data.schedule : s)));
  };

  const handleRunNow = async (schedule: AgentSchedule) => {
    const res = await apiFetch(`${apiBaseUrl}/api/schedules/${encodeURIComponent(schedule.id)}/run`, {
      method: 'POST',
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    await load();
  };

  const handleDelete = async (schedule: AgentSchedule) => {
    const res = await apiFetch(`${apiBaseUrl}/api/schedules/${encodeURIComponent(schedule.id)}`, {
      method: 'DELETE',
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    setSchedules((prev) => prev.filter((s) => s.id !== schedule.id));
  };

  const handleLoadRuns = async (scheduleId: string): Promise<AgentScheduleRun[]> => {
    const res = await apiFetch(`${apiBaseUrl}/api/schedules/${encodeURIComponent(scheduleId)}/runs?limit=20`);
    if (!res.ok) return [];
    const data = (await res.json()) as { runs?: AgentScheduleRun[] };
    return data.runs ?? [];
  };

  const handleSubmit = async (payload: {
    id?: string;
    channelId: string;
    botId: string;
    title: string | null;
    prompt: string;
    scheduleKind: 'interval' | 'cron' | 'once';
    intervalSec?: number;
    cronExpr?: string | null;
    timezone: string;
    silent: boolean;
    maxRuns: number | null;
  }) => {
    const url = payload.id
      ? `${apiBaseUrl}/api/schedules/${encodeURIComponent(payload.id)}`
      : `${apiBaseUrl}/api/channels/${encodeURIComponent(payload.channelId)}/schedules`;
    const res = await apiFetch(url, {
      method: payload.id ? 'PATCH' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({})) as { message?: string; error?: string };
      throw new Error(body.message || body.error || `HTTP ${res.status}`);
    }
    await load();
  };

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
              onSelectChannel={onSelectChannel}
              onToggle={handleToggle}
              onRunNow={handleRunNow}
              onEdit={(row) => { setEditing(row); setEditorOpen(true); }}
              onDelete={handleDelete}
              onLoadRuns={handleLoadRuns}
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
              onSelectChannel={onSelectChannel}
              onToggle={handleToggle}
              onRunNow={handleRunNow}
              onEdit={(row) => { setEditing(row); setEditorOpen(true); }}
              onDelete={handleDelete}
              onLoadRuns={handleLoadRuns}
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
        onSubmit={handleSubmit}
      />
    </div>
  );
}
