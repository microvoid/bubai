import * as React from 'react';
import type { AgentSchedule, AgentScheduleRun } from '@buzz-botmux/chat-client';
import {
  DotsThreeIcon,
  ListBulletsIcon,
  PencilSimpleIcon,
  PlayIcon,
  TrashIcon,
} from '../../design-system/icons';
import { AlertDialog } from '../../design-system/ui/AlertDialog';
import { Button } from '../../design-system/ui/Button';
import { IconButton } from '../../design-system/ui/IconButton';
import {
  MenuIcon,
  MenuItem,
  MenuPopup,
  MenuRoot,
  MenuSeparator,
  MenuTrigger,
} from '../../design-system/ui/Menu';
import { Switch } from '../../design-system/ui/Switch';
import {
  describeSchedule,
  formatNextRunLabel,
  formatScheduleDateTime,
  getScheduleStatus,
} from './schedule-expression';
import { ScheduleRunsList } from './ScheduleRunsList';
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

  const scheduleSummary = describeSchedule(schedule);
  const status = getScheduleStatus(schedule);
  const nextRunLabel = schedule.enabled
    ? formatNextRunLabel(schedule.nextRunAt, schedule.timezone)
    : null;
  const primaryText = schedule.title?.trim() || schedule.prompt;

  const dotClass =
    status.kind === 'failing'
      ? styles.dotFailing
      : status.kind === 'expired'
        ? styles.dotExpired
        : status.kind === 'done'
          ? styles.dotDone
          : status.kind === 'paused'
            ? styles.dotPaused
            : styles.dotActive;

  const metaParts: string[] = [status.label, scheduleSummary];
  if (nextRunLabel) metaParts.push(nextRunLabel);
  if (schedule.expiresAt) {
    metaParts.push(`到期 ${formatScheduleDateTime(schedule.expiresAt, schedule.timezone)}`);
  }
  metaParts.push(
    `已执行 ${schedule.runCount}${schedule.maxRuns !== null ? `/${schedule.maxRuns}` : ''} 次`,
  );
  if (botName) metaParts.push(`@${botName}`);
  if (schedule.silent) metaParts.push('静默');
  if (schedule.threadId) metaParts.push('话题内');
  const metaLine = metaParts.join(' · ');

  return (
    <div className={`${styles.card} ${!schedule.enabled ? styles.cardPaused : ''}`}>
      <div className={styles.rowMain}>
        <span className={`${styles.statusDot} ${dotClass}`} aria-hidden="true" />
        <div className={styles.rowContent}>
          <div className={styles.rowTitle} title={schedule.prompt}>
            {primaryText}
          </div>
          <div className={styles.rowMeta} title={metaLine}>
            <span>{metaLine}</span>
            {channelName && (
              <>
                <span> · </span>
                {onSelectChannel ? (
                  <button
                    type="button"
                    className={styles.channelLink}
                    onClick={() => onSelectChannel(schedule.channelId)}
                  >
                    #{channelName}
                  </button>
                ) : (
                  <span>#{channelName}</span>
                )}
              </>
            )}
          </div>
        </div>
        <div className={styles.rowControls}>
          <div className={styles.cardSwitchWrap}>
            <Switch
              checked={schedule.enabled}
              disabled={busy}
              aria-label={schedule.enabled ? '暂停定时任务' : '恢复定时任务'}
              onCheckedChange={(checked) => void runAction(() => onToggle(schedule, checked))}
            />
          </div>
          <MenuRoot>
            <MenuTrigger
              render={
                <IconButton
                  type="button"
                  size="sm"
                  disabled={busy}
                  aria-label="定时任务操作"
                  title="更多操作"
                  icon={<DotsThreeIcon size={15} aria-hidden="true" />}
                />
              }
            />
            <MenuPopup align="end" size="compact">
              <MenuItem onClick={handleRunNowClick}>
                <MenuIcon>
                  <PlayIcon size={14} />
                </MenuIcon>
                立即运行
              </MenuItem>
              <MenuItem onClick={toggleRuns}>
                <MenuIcon>
                  <ListBulletsIcon size={14} />
                </MenuIcon>
                {showRuns ? '收起记录' : '运行记录'}
              </MenuItem>
              <MenuItem onClick={() => onEdit(schedule)}>
                <MenuIcon>
                  <PencilSimpleIcon size={14} />
                </MenuIcon>
                编辑
              </MenuItem>
              <MenuSeparator />
              <MenuItem tone="danger" onClick={() => setConfirmDelete(true)}>
                <MenuIcon>
                  <TrashIcon size={14} />
                </MenuIcon>
                删除
              </MenuItem>
            </MenuPopup>
          </MenuRoot>
        </div>
      </div>

      {actionError && (
        <div role="alert" className={styles.errorText}>
          操作失败：{actionError}
        </div>
      )}

      {showRuns && (
        <div className={styles.runsSection}>
          <div className={styles.runsHeader}>
            <span>运行记录</span>
            <button type="button" className={styles.runsCloseBtn} onClick={toggleRuns}>
              收起记录
            </button>
          </div>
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
        </div>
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
