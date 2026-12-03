import * as React from 'react';
import type { AgentSchedule, AgentScheduleRun } from '@buzz-botmux/chat-client';
import { AlertDialog } from '../../design-system/ui/AlertDialog';
import { Button } from '../../design-system/ui/Button';
import { Switch } from '../../design-system/ui/Switch';
import { describeSchedule } from './schedule-expression';
import { ScheduleRunsList } from './ScheduleRunsList';
import { ScheduleStatusBadge } from './ScheduleStatusBadge';
import styles from './Schedules.module.css';

export interface ScheduleRowProps {
  schedule: AgentSchedule;
  channelName?: string;
  botName?: string;
  onSelectChannel?: (channelId: string) => void;
  onToggle: (schedule: AgentSchedule, enabled: boolean) => Promise<void>;
  onRunNow: (schedule: AgentSchedule) => Promise<void>;
  onEdit: (schedule: AgentSchedule) => void;
  onDelete: (schedule: AgentSchedule) => Promise<void>;
  onLoadRuns: (scheduleId: string) => Promise<AgentScheduleRun[]>;
}

function formatNextRun(iso: string | null): string {
  if (!iso) return '无下次执行';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `下次 ${d.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}`;
}

export function ScheduleRow({
  schedule,
  channelName,
  botName,
  onSelectChannel,
  onToggle,
  onRunNow,
  onEdit,
  onDelete,
  onLoadRuns,
}: ScheduleRowProps) {
  const [busy, setBusy] = React.useState(false);
  const [showRuns, setShowRuns] = React.useState(false);
  const [runs, setRuns] = React.useState<AgentScheduleRun[]>([]);
  const [loadingRuns, setLoadingRuns] = React.useState(false);
  const [confirmDelete, setConfirmDelete] = React.useState(false);

  const runAction = async (fn: () => Promise<void>) => {
    setBusy(true);
    try { await fn(); } finally { setBusy(false); }
  };

  const toggleRuns = async () => {
    if (showRuns) {
      setShowRuns(false);
      return;
    }
    setShowRuns(true);
    setLoadingRuns(true);
    try {
      setRuns(await onLoadRuns(schedule.id));
    } finally {
      setLoadingRuns(false);
    }
  };

  return (
    <div className={`${styles.card} ${!schedule.enabled ? styles.cardPaused : ''}`}>
      <div className={styles.cardTop}>
        <div className={styles.cardTitleWrap}>
          <div className={styles.cardTitle}>
            {schedule.title || schedule.prompt.slice(0, 48)}
          </div>
          {schedule.title && <div className={styles.cardPrompt}>{schedule.prompt}</div>}
        </div>
        <div className={styles.cardActions}>
          <Switch
            checked={schedule.enabled}
            disabled={busy}
            aria-label={schedule.enabled ? '暂停定时任务' : '恢复定时任务'}
            onCheckedChange={(checked) => void runAction(() => onToggle(schedule, checked))}
          />
        </div>
      </div>

      <div className={styles.cardMeta}>
        <ScheduleStatusBadge schedule={schedule} />
        <span>{describeSchedule(schedule)}</span>
        {schedule.enabled && <span>{formatNextRun(schedule.nextRunAt)}</span>}
        <span>
          已执行 {schedule.runCount}
          {schedule.maxRuns !== null ? ` / ${schedule.maxRuns}` : ''} 次
        </span>
        {schedule.silent && <span>静默</span>}
        {botName && <span>@{botName}</span>}
        {channelName && (
          onSelectChannel ? (
            <button
              type="button"
              className={styles.channelLink}
              onClick={() => onSelectChannel(schedule.channelId)}
            >
              #{channelName}
            </button>
          ) : (
            <span>#{channelName}</span>
          )
        )}
      </div>

      <div className={styles.cardActions} style={{ justifyContent: 'flex-end', marginTop: 2 }}>
        <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => void runAction(() => onRunNow(schedule))}>
          立即运行
        </Button>
        <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => void toggleRuns()}>
          {showRuns ? '收起记录' : '运行记录'}
        </Button>
        <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => onEdit(schedule)}>
          编辑
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={busy}
          onClick={() => setConfirmDelete(true)}
        >
          删除
        </Button>
      </div>

      {showRuns && <ScheduleRunsList runs={runs} loading={loadingRuns} />}

      {confirmDelete && (
        <AlertDialog
          title="删除定时任务？"
          description={`确定删除定时任务「${schedule.title || schedule.prompt.slice(0, 30)}」吗？删除后将不再触发。`}
          pending={busy}
          onClose={() => setConfirmDelete(false)}
          actions={
            <>
              <Button type="button" variant="ghost" disabled={busy} onClick={() => setConfirmDelete(false)}>
                取消
              </Button>
              <Button
                type="button"
                variant="destructive"
                disabled={busy}
                onClick={() =>
                  void runAction(async () => {
                    await onDelete(schedule);
                    setConfirmDelete(false);
                  })
                }
              >
                确认删除
              </Button>
            </>
          }
        />
      )}
    </div>
  );
}
