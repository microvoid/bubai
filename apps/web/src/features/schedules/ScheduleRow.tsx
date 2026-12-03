import * as React from 'react';
import type { AgentSchedule, AgentScheduleRun } from '@buzz-botmux/chat-client';
import { AlertDialog } from '../../design-system/ui/AlertDialog';
import { Button } from '../../design-system/ui/Button';
import { Switch } from '../../design-system/ui/Switch';
import {
  describeSchedule,
  formatNextRunLabel,
  formatScheduleDateTime,
} from './schedule-expression';
import { ScheduleRunsList } from './ScheduleRunsList';
import { ScheduleStatusBadge } from './ScheduleStatusBadge';
import styles from './Schedules.module.css';

export interface ScheduleRowProps {
  schedule: AgentSchedule;
  channelName?: string;
  botName?: string;
  refreshSignal?: number;
  onSelectChannel?: (channelId: string) => void;
  onOpenMessage?: (channelId: string, messageId: string) => void;
  onToggle: (schedule: AgentSchedule, enabled: boolean) => Promise<void>;
  onRunNow: (schedule: AgentSchedule) => Promise<void>;
  onEdit: (schedule: AgentSchedule) => void;
  onDelete: (schedule: AgentSchedule) => Promise<void>;
  onLoadRuns: (scheduleId: string) => Promise<AgentScheduleRun[]>;
}

export function ScheduleRow({
  schedule,
  channelName,
  botName,
  refreshSignal = 0,
  onSelectChannel,
  onOpenMessage,
  onToggle,
  onRunNow,
  onEdit,
  onDelete,
  onLoadRuns,
}: ScheduleRowProps) {
  const [busy, setBusy] = React.useState(false);
  const [actionError, setActionError] = React.useState<string | null>(null);
  const [showRuns, setShowRuns] = React.useState(false);
  const [runs, setRuns] = React.useState<AgentScheduleRun[]>([]);
  const [loadingRuns, setLoadingRuns] = React.useState(false);
  const [runsError, setRunsError] = React.useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = React.useState(false);

  const fetchRuns = React.useCallback(async () => {
    setLoadingRuns(true);
    setRunsError(null);
    try {
      setRuns(await onLoadRuns(schedule.id));
    } catch (err) {
      setRunsError(err instanceof Error ? err.message : '加载失败');
    } finally {
      setLoadingRuns(false);
    }
  }, [onLoadRuns, schedule.id]);

  // Keep expanded run history in sync with WS updates, runCount changes, and status settlements
  React.useEffect(() => {
    if (!showRuns) return;
    void fetchRuns();
  }, [
    showRuns,
    fetchRuns,
    refreshSignal,
    schedule.runCount,
    schedule.lastRunAt,
    schedule.lastRunStatus,
    schedule.lastTurnId,
  ]);

  const runAction = async (fn: () => Promise<void>) => {
    setBusy(true);
    setActionError(null);
    try {
      await fn();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : '操作失败');
    } finally {
      setBusy(false);
    }
  };

  const toggleRuns = () => {
    setShowRuns((prev) => !prev);
  };

  const handleRunNowClick = () =>
    void runAction(async () => {
      await onRunNow(schedule);
      if (showRuns) {
        await fetchRuns();
      }
    });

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
        {schedule.enabled && <span>{formatNextRunLabel(schedule.nextRunAt, schedule.timezone)}</span>}
        {schedule.expiresAt && (
          <span>到期 {formatScheduleDateTime(schedule.expiresAt, schedule.timezone)}</span>
        )}
        <span>
          已执行 {schedule.runCount}
          {schedule.maxRuns !== null ? ` / ${schedule.maxRuns}` : ''} 次
        </span>
        {schedule.silent && <span>静默</span>}
        {schedule.threadId && <span>话题内</span>}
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

      {actionError && (
        <div role="alert" className={styles.errorText}>
          操作失败：{actionError}
        </div>
      )}

      <div className={styles.cardActions} style={{ justifyContent: 'flex-end', marginTop: 2 }}>
        <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={handleRunNowClick}>
          立即运行
        </Button>
        <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={toggleRuns}>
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

      {showRuns && (
        <ScheduleRunsList
          runs={runs}
          loading={loadingRuns}
          error={runsError}
          onRetry={() => void fetchRuns()}
          onOpenMessage={
            onOpenMessage
              ? (messageId) => onOpenMessage(schedule.channelId, messageId)
              : undefined
          }
        />
      )}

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
