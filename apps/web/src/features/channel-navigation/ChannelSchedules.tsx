import * as React from 'react';
import type { AgentSchedule } from '@buzz-botmux/chat-client';
import { CaretDownIcon, CaretRightIcon, PlusIcon, XIcon } from '../../design-system/icons';
import { IconButton } from '../../design-system/ui/IconButton';
import { Panel } from '../../design-system/ui/Panel';
import { PanelHeader } from '../../design-system/ui/PanelHeader';
import { ScheduleEditorDialog } from '../schedules/ScheduleEditorDialog';
import { ScheduleRow } from '../schedules/ScheduleRow';
import { useSchedules } from '../schedules/useSchedules';
import styles from '../schedules/Schedules.module.css';

export interface ChannelSchedulesPanelProps {
  channelId: string;
  channelName: string;
  bots: Array<{ id: string; name: string }>;
  apiBaseUrl: string;
  apiFetch: typeof fetch;
  refreshSignal?: number;
  onActiveCountChange?: (count: number) => void;
  onOpenMessage?: (channelId: string, messageId: string) => void;
  onClose: () => void;
}

export function ChannelSchedulesPanel({
  channelId,
  channelName,
  bots,
  apiBaseUrl,
  apiFetch,
  refreshSignal = 0,
  onActiveCountChange,
  onOpenMessage,
  onClose,
}: ChannelSchedulesPanelProps) {
  const [editorOpen, setEditorOpen] = React.useState(false);
  const [editing, setEditing] = React.useState<AgentSchedule | null>(null);
  const [pausedExpanded, setPausedExpanded] = React.useState(false);

  const botNameById = React.useMemo(
    () => new Map(bots.map((b) => [b.id, b.name])),
    [bots],
  );

  const handleSchedulesChange = React.useCallback(
    (rows: AgentSchedule[]) => {
      onActiveCountChange?.(rows.filter((s) => s.enabled).length);
    },
    [onActiveCountChange],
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

  const activeSchedules = React.useMemo(() => schedules.filter((s) => s.enabled), [schedules]);
  const pausedSchedules = React.useMemo(() => schedules.filter((s) => !s.enabled), [schedules]);
  const showPausedList = pausedExpanded || activeSchedules.length === 0;

  return (
    <Panel style={{ width: 340, flexShrink: 0, display: 'flex', flexDirection: 'column', height: '100%' }}>
      <PanelHeader
        title={`#${channelName} 定时任务`}
        actions={
          <IconButton
            type="button"
            aria-label="关闭定时任务面板"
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
          <span>新建任务</span>
        </button>

        {error && <div className={styles.errorText} style={{ padding: '0 10px' }}>{error}</div>}
        {loading && !schedules.length ? (
          <div className={styles.emptyBox}>加载中…</div>
        ) : !schedules.length ? (
          <div className={styles.emptyBox}>
            <div>当前频道暂无定时任务</div>
            <div>点击上方「新建任务」，或在频道里直接 `@Bot` 设定周期任务。</div>
          </div>
        ) : (
          <div className={styles.groupsStack}>
            {activeSchedules.length > 0 && (
              <div className={styles.groupBlock}>
                <div className={styles.groupLabel}>已开启</div>
                <div className={styles.list}>
                  {activeSchedules.map((s) => (
                    <ScheduleRow
                      key={s.id}
                      schedule={s}
                      botName={botNameById.get(s.botId) || s.botId}
                      refreshSignal={refreshSignal}
                      onOpenMessage={onOpenMessage}
                      onToggle={toggleSchedule}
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
                  <span>已暂停</span>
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
                        onToggle={toggleSchedule}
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
    </Panel>
  );
}
