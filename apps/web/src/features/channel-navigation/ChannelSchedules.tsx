import * as React from 'react';
import type { AgentSchedule, AgentScheduleRun } from '@buzz-botmux/chat-client';
import { Button } from '../../design-system/ui/Button';
import { IconButton } from '../../design-system/ui/IconButton';
import { Panel } from '../../design-system/ui/Panel';
import { PanelHeader } from '../../design-system/ui/PanelHeader';
import { ScheduleEditorDialog } from '../schedules/ScheduleEditorDialog';
import { ScheduleRow } from '../schedules/ScheduleRow';
import styles from '../schedules/Schedules.module.css';

export interface ChannelSchedulesButtonProps {
  activeCount: number;
  active: boolean;
  onClick: () => void;
}

export function ChannelSchedulesButton({ activeCount, active, onClick }: ChannelSchedulesButtonProps) {
  return (
    <Button
      type="button"
      size="sm"
      variant={active ? 'primary' : 'ghost'}
      aria-label="频道定时任务"
      title="频道定时任务"
      onClick={onClick}
    >
      定时{activeCount > 0 ? ` (${activeCount})` : ''}
    </Button>
  );
}

export interface ChannelSchedulesPanelProps {
  channelId: string;
  channelName: string;
  bots: Array<{ id: string; name: string }>;
  apiBaseUrl: string;
  apiFetch: typeof fetch;
  refreshSignal?: number;
  onClose: () => void;
}

export function ChannelSchedulesPanel({
  channelId,
  channelName,
  bots,
  apiBaseUrl,
  apiFetch,
  refreshSignal = 0,
  onClose,
}: ChannelSchedulesPanelProps) {
  const [schedules, setSchedules] = React.useState<AgentSchedule[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [editorOpen, setEditorOpen] = React.useState(false);
  const [editing, setEditing] = React.useState<AgentSchedule | null>(null);

  const botNameById = React.useMemo(
    () => new Map(bots.map((b) => [b.id, b.name])),
    [bots],
  );

  const load = React.useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await apiFetch(`${apiBaseUrl}/api/channels/${encodeURIComponent(channelId)}/schedules`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as { schedules?: AgentSchedule[] };
      setSchedules(data.schedules ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载定时任务失败');
    } finally {
      setLoading(false);
    }
  }, [apiBaseUrl, apiFetch, channelId]);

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
      : `${apiBaseUrl}/api/channels/${encodeURIComponent(channelId)}/schedules`;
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

  return (
    <Panel style={{ width: 340, flexShrink: 0, display: 'flex', flexDirection: 'column', height: '100%' }}>
      <PanelHeader
        title={`#${channelName} 定时任务`}
        actions={
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <Button
              type="button"
              size="sm"
              disabled={!bots.length}
              onClick={() => {
                setEditing(null);
                setEditorOpen(true);
              }}
            >
              新建
            </Button>
            <IconButton type="button" aria-label="关闭定时任务面板" icon={<span>×</span>} onClick={onClose} />
          </div>
        }
      />

      <div style={{ padding: 12, overflowY: 'auto', flex: 1 }}>
        {error && <div className={styles.errorText} style={{ marginBottom: 8 }}>{error}</div>}
        {loading && !schedules.length ? (
          <div className={styles.emptyBox}>加载中…</div>
        ) : !schedules.length ? (
          <div className={styles.emptyBox}>
            <div>当前频道暂无定时任务</div>
            <div>点击右上角「新建」，或在频道里直接 `@Bot` 设定周期任务。</div>
          </div>
        ) : (
          <div className={styles.list}>
            {schedules.map((s) => (
              <ScheduleRow
                key={s.id}
                schedule={s}
                botName={botNameById.get(s.botId) || s.botId}
                onToggle={handleToggle}
                onRunNow={handleRunNow}
                onEdit={(row) => { setEditing(row); setEditorOpen(true); }}
                onDelete={handleDelete}
                onLoadRuns={handleLoadRuns}
              />
            ))}
          </div>
        )}
      </div>

      <ScheduleEditorDialog
        open={editorOpen}
        onOpenChange={setEditorOpen}
        editing={editing}
        fixedChannelId={channelId}
        bots={bots}
        onSubmit={handleSubmit}
      />
    </Panel>
  );
}
