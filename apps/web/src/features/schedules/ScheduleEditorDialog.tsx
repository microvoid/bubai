import * as React from 'react';
import type { AgentSchedule } from '@buzz-botmux/chat-client';
import { Button } from '../../design-system/ui/Button';
import { Dialog } from '../../design-system/ui/Dialog';
import { Field } from '../../design-system/ui/Field';
import { Input } from '../../design-system/ui/Input';
import { Textarea } from '../../design-system/ui/Textarea';
import { ScheduleFields } from './ScheduleFields';
import {
  defaultScheduleForm,
  formFromSchedule,
  schedulePayloadFromForm,
  type ScheduleFormState,
} from './schedule-expression';
import styles from './Schedules.module.css';

export interface ScheduleSubmitPayload {
  id?: string;
  channelId: string;
  threadId?: string | null;
  botId: string;
  title: string | null;
  prompt: string;
  scheduleKind: 'interval' | 'cron' | 'once';
  intervalSec?: number;
  cronExpr?: string | null;
  runAt?: string | null;
  expiresAt?: string | null;
  timezone: string;
  silent: boolean;
  maxRuns: number | null;
}

export interface ScheduleEditorDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  editing?: AgentSchedule | null;
  fixedChannelId?: string;
  fixedBotId?: string;
  channels?: Array<{ id: string; name: string }>;
  bots?: Array<{ id: string; name: string }>;
  onSubmit: (payload: ScheduleSubmitPayload) => Promise<void>;
}

export function ScheduleEditorDialog({
  open,
  onOpenChange,
  editing,
  fixedChannelId,
  fixedBotId,
  channels = [],
  bots = [],
  onSubmit,
}: ScheduleEditorDialogProps) {
  const [channelId, setChannelId] = React.useState(fixedChannelId || editing?.channelId || channels[0]?.id || '');
  const [botId, setBotId] = React.useState(fixedBotId || editing?.botId || bots[0]?.id || '');
  const [title, setTitle] = React.useState(editing?.title || '');
  const [prompt, setPrompt] = React.useState(editing?.prompt || '');
  const [form, setForm] = React.useState<ScheduleFormState>(() =>
    editing ? formFromSchedule(editing) : defaultScheduleForm(),
  );
  const [silent, setSilent] = React.useState(editing?.silent ?? false);
  const [maxRuns, setMaxRuns] = React.useState(editing?.maxRuns ? String(editing.maxRuns) : '');
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const prevOpenRef = React.useRef(false);
  const prevEditingIdRef = React.useRef<string | null>(null);

  React.useEffect(() => {
    const editingId = editing?.id ?? null;
    if (!open) {
      prevOpenRef.current = false;
      prevEditingIdRef.current = null;
      return;
    }
    if (prevOpenRef.current && prevEditingIdRef.current === editingId) {
      return;
    }
    prevOpenRef.current = true;
    prevEditingIdRef.current = editingId;
    setChannelId(fixedChannelId || editing?.channelId || channels[0]?.id || '');
    setBotId(fixedBotId || editing?.botId || bots[0]?.id || '');
    setTitle(editing?.title || '');
    setPrompt(editing?.prompt || '');
    setForm(editing ? formFromSchedule(editing) : defaultScheduleForm());
    setSilent(editing?.silent ?? false);
    setMaxRuns(editing?.maxRuns ? String(editing.maxRuns) : '');
    setError(null);
  }, [open, editing, fixedChannelId, fixedBotId, channels, bots]);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!channelId) { setError('请选择目标频道'); return; }
    if (!botId) { setError('请选择执行 Bot'); return; }
    if (!prompt.trim()) { setError('请输入任务指令（Prompt）'); return; }
    const resolved = schedulePayloadFromForm(form);
    if (!resolved.ok) { setError(resolved.error); return; }
    const parsedMaxRuns =
      resolved.scheduleKind === 'once'
        ? 1
        : maxRuns.trim()
          ? Number(maxRuns.trim())
          : null;
    if (parsedMaxRuns !== null && (!Number.isInteger(parsedMaxRuns) || parsedMaxRuns < 1)) {
      setError('最多执行次数需为正整数');
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await onSubmit({
        ...(editing ? { id: editing.id } : {}),
        channelId,
        threadId: resolved.threadId,
        botId,
        title: title.trim() || null,
        prompt: prompt.trim(),
        scheduleKind: resolved.scheduleKind,
        intervalSec: resolved.intervalSec,
        cronExpr: resolved.cronExpr,
        runAt: resolved.runAt,
        expiresAt: resolved.expiresAt,
        timezone: resolved.timezone,
        silent,
        maxRuns: parsedMaxRuns,
      });
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存失败');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={editing ? '编辑定时任务' : '新建定时任务'}
    >
      <form onSubmit={handleSave} className={styles.formStack}>
        {!fixedChannelId && !editing && channels.length > 0 && (
          <Field label="目标频道">
            <select
              value={channelId}
              disabled={saving}
              onChange={(e) => setChannelId(e.target.value)}
              style={{
                width: '100%',
                height: 34,
                borderRadius: 8,
                padding: '0 10px',
                border: '1px solid var(--border-subtle, rgba(128,128,128,0.3))',
                background: 'var(--surface-primary, transparent)',
                color: 'var(--text-primary, inherit)',
                fontSize: 13,
              }}
            >
              {channels.map((ch) => (
                <option key={ch.id} value={ch.id}>#{ch.name}</option>
              ))}
            </select>
          </Field>
        )}

        {!fixedBotId && !editing && bots.length > 0 && (
          <Field label="执行 Bot">
            <select
              value={botId}
              disabled={saving}
              onChange={(e) => setBotId(e.target.value)}
              style={{
                width: '100%',
                height: 34,
                borderRadius: 8,
                padding: '0 10px',
                border: '1px solid var(--border-subtle, rgba(128,128,128,0.3))',
                background: 'var(--surface-primary, transparent)',
                color: 'var(--text-primary, inherit)',
                fontSize: 13,
              }}
            >
              {bots.map((b) => (
                <option key={b.id} value={b.id}>{b.name}</option>
              ))}
            </select>
          </Field>
        )}

        <Field label="任务名称（可选）">
          <Input
            value={title}
            disabled={saving}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="例如：每日项目进度播报"
          />
        </Field>

        <Field label="执行指令（Prompt）">
          <Textarea
            rows={3}
            value={prompt}
            disabled={saving}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder="例如：总结最近项目进展和未解决问题，发送到群里"
          />
        </Field>

        <ScheduleFields
          value={form}
          onChange={setForm}
          silent={silent}
          onSilentChange={setSilent}
          maxRuns={maxRuns}
          onMaxRunsChange={setMaxRuns}
          showThreadId={!editing || Boolean(editing.threadId)}
          disabled={saving}
        />

        {error && <div className={styles.errorText}>{error}</div>}

        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 4 }}>
          <Button type="button" variant="ghost" disabled={saving} onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button type="submit" disabled={saving}>
            {saving ? '保存中…' : editing ? '保存修改' : '创建定时任务'}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
