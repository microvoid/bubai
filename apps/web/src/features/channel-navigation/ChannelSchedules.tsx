import * as React from 'react';
import type { AgentSchedule } from '@buzz-botmux/chat-client';
import { PlusIcon, XIcon } from '../../design-system/icons';
import { Button } from '../../design-system/ui/Button';
import { IconButton } from '../../design-system/ui/IconButton';
import { Panel } from '../../design-system/ui/Panel';
import { PanelHeader } from '../../design-system/ui/PanelHeader';
import { ScheduleEditorDialog } from '../schedules/ScheduleEditorDialog';
import { ScheduleRow } from '../schedules/ScheduleRow';
import { useSchedules } from '../schedules/useSchedules';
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

  return (
    <Panel style={{ width: 360, flexShrink: 0, display: 'flex', flexDirection: 'column', height: '100%' }}>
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
              <PlusIcon size={13} aria-hidden="true" />
              新建
            </Button>
            <IconButton
              type="button"
              aria-label="关闭定时任务面板"
              icon={<XIcon size={15} aria-hidden="true" />}
              onClick={onClose}
            />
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
