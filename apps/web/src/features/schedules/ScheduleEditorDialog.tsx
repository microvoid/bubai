import * as React from 'react';
import { useTranslation } from 'react-i18next';
import type { AgentSchedule } from '@bubai/chat-client';
import {
  getChannelDisplayTitle,
  type ChannelAutoTitleStatus,
} from '../channel-navigation/channel-display';
import { Button } from '../../design-system/ui/Button';
import { Dialog } from '../../design-system/ui/Dialog';
import { Field } from '../../design-system/ui/Field';
import { Input } from '../../design-system/ui/Input';
import { Select } from '../../design-system/ui/Select';
import { Textarea } from '../../design-system/ui/Textarea';
import {
  QuotaErrorBanner,
  extractQuotaErrorFromUnknown,
  type QuotaErrorState,
} from '../auth/QuotaErrorBanner';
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
  channels?: Array<{
    id: string;
    name: string;
    kind?: string;
    topic?: string;
    autoTitleStatus?: ChannelAutoTitleStatus;
  }>;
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
  const { t } = useTranslation(['agents', 'common', 'chat']);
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
  const [quotaError, setQuotaError] = React.useState<QuotaErrorState | null>(null);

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
    setQuotaError(null);
  }, [open, editing, fixedChannelId, fixedBotId, channels, bots]);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!channelId) { setError(t('agents:schedule.editor.selectChannel', 'Please select a target channel')); return; }
    if (!botId) { setError(t('agents:schedule.editor.selectBot', 'Please select a bot')); return; }
    if (!prompt.trim()) { setError(t('agents:schedule.editor.enterPrompt', 'Please enter a task prompt')); return; }
    const resolved = schedulePayloadFromForm(form);
    if (!resolved.ok) { setError(resolved.error); return; }
    const parsedMaxRuns =
      resolved.scheduleKind === 'once'
        ? 1
        : maxRuns.trim()
          ? Number(maxRuns.trim())
          : null;
    if (parsedMaxRuns !== null && (!Number.isInteger(parsedMaxRuns) || parsedMaxRuns < 1)) {
      setError(t('agents:schedule.editor.invalidMaxRuns', 'Max runs must be a positive integer'));
      return;
    }
    setSaving(true);
    setError(null);
    setQuotaError(null);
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
      const quota = extractQuotaErrorFromUnknown(err);
      if (quota) {
        setQuotaError(quota);
      } else {
        setError(err instanceof Error ? err.message : t('common:feedback.saveFailed', 'Failed to save changes'));
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={
        editing
          ? t('agents:schedule.editor.editTitle', 'Edit schedule')
          : t('agents:schedule.editor.createTitle', 'New schedule')
      }
    >
      <form onSubmit={handleSave} className={styles.formStack}>
        {!fixedChannelId && !editing && channels.length > 0 && (
          <Select
            variant="field"
            label={t('agents:schedule.editor.targetChannel', 'Target channel')}
            disabled={saving}
            value={channelId}
            triggerAttributes={{ 'data-schedule-field': 'channel' }}
            groups={[
              {
                label: '',
                options: channels.map((ch) => ({
                  value: ch.id,
                  label: getChannelDisplayTitle(ch, t),
                })),
              },
            ]}
            onValueChange={setChannelId}
          />
        )}

        {!fixedBotId && !editing && bots.length > 0 && (
          <Select
            variant="field"
            label={t('agents:schedule.editor.targetBot', 'Bot')}
            disabled={saving}
            value={botId}
            triggerAttributes={{ 'data-schedule-field': 'bot' }}
            groups={[
              {
                label: '',
                options: bots.map((b) => ({
                  value: b.id,
                  label: b.name,
                })),
              },
            ]}
            onValueChange={setBotId}
          />
        )}

        <Field label={t('agents:schedule.editor.titleLabel', 'Schedule name (optional)')}>
          <Input
            value={title}
            disabled={saving}
            onChange={(e) => setTitle(e.target.value)}
            placeholder={t('agents:schedule.editor.titlePlaceholder', 'e.g. Daily project update')}
          />
        </Field>

        <Field label={t('agents:schedule.editor.promptLabel', 'Prompt')}>
          <Textarea
            rows={3}
            value={prompt}
            disabled={saving}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder={t(
              'agents:schedule.editor.promptPlaceholder',
              'e.g. Summarize recent project progress and open issues, then post to the channel',
            )}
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

        {quotaError && (
          <QuotaErrorBanner
            message={quotaError.message}
            resource={quotaError.resource}
            onDismiss={() => setQuotaError(null)}
          />
        )}
        {error && <div className={styles.errorText} role="alert">{error}</div>}

        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 4 }}>
          <Button type="button" variant="ghost" disabled={saving} onClick={() => onOpenChange(false)}>
            {t('common:actions.cancel', 'Cancel')}
          </Button>
          <Button type="submit" variant="primary" disabled={saving}>
            {saving
              ? t('agents:schedule.editor.saving', 'Saving...')
              : editing
                ? t('agents:schedule.editor.saveChanges', 'Save changes')
                : t('agents:schedule.editor.createButton', 'Create schedule')}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
