import * as React from 'react';
import { Field } from '../../design-system/ui/Field';
import { Input } from '../../design-system/ui/Input';
import { Switch } from '../../design-system/ui/Switch';
import { CronExpressionInput } from './CronExpressionInput';
import {
  SCHEDULE_FREQUENCIES,
  SCHEDULE_FREQUENCY_LABELS,
  WEEKDAYS,
  computeNextCronRuns,
  formatScheduleDateTime,
  schedulePayloadFromForm,
  type ScheduleFormState,
  type ScheduleFrequency,
} from './schedule-expression';
import styles from './Schedules.module.css';

export interface ScheduleFieldsProps {
  value: ScheduleFormState;
  onChange: (next: ScheduleFormState) => void;
  silent: boolean;
  onSilentChange: (next: boolean) => void;
  maxRuns: string;
  onMaxRunsChange: (next: string) => void;
  showThreadId?: boolean;
  disabled?: boolean;
}

export function ScheduleFields({
  value,
  onChange,
  silent,
  onSilentChange,
  maxRuns,
  onMaxRunsChange,
  showThreadId = true,
  disabled,
}: ScheduleFieldsProps) {
  const toggleWeekday = (day: string) => {
    const exists = value.weekdays.includes(day);
    const next = exists
      ? value.weekdays.filter((d) => d !== day)
      : [...value.weekdays, day];
    onChange({ ...value, weekdays: next });
  };

  const presetCronPreview = React.useMemo(() => {
    if (value.frequency !== 'daily' && value.frequency !== 'weekly' && value.frequency !== 'monthly') {
      return [];
    }
    const resolved = schedulePayloadFromForm(value);
    if (!resolved.ok || resolved.scheduleKind !== 'cron' || !resolved.cronExpr) return [];
    return computeNextCronRuns(resolved.cronExpr, resolved.timezone, 3);
  }, [value]);

  return (
    <div className={styles.formStack}>
      <Field label="执行频率">
        <select
          value={value.frequency}
          disabled={disabled}
          onChange={(e) => onChange({ ...value, frequency: e.target.value as ScheduleFrequency })}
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
          {SCHEDULE_FREQUENCIES.map((freq) => (
            <option key={freq} value={freq}>
              {SCHEDULE_FREQUENCY_LABELS[freq]}
            </option>
          ))}
        </select>
      </Field>

      {value.frequency === 'once' && (
        <div className={styles.formRow}>
          <Field label="触发时间">
            <Input
              type="datetime-local"
              value={value.runAt}
              disabled={disabled}
              onChange={(e) => onChange({ ...value, runAt: e.target.value })}
            />
          </Field>
          <Field label="时区">
            <Input
              value={value.timezone}
              disabled={disabled}
              onChange={(e) => onChange({ ...value, timezone: e.target.value })}
              placeholder="Asia/Shanghai"
            />
          </Field>
        </div>
      )}

      {(value.frequency === 'daily' || value.frequency === 'weekly' || value.frequency === 'monthly') && (
        <div className={styles.formRow}>
          <Field label="触发时间">
            <Input
              type="time"
              value={value.time}
              disabled={disabled}
              onChange={(e) => onChange({ ...value, time: e.target.value })}
            />
          </Field>
          <Field label="时区">
            <Input
              value={value.timezone}
              disabled={disabled}
              onChange={(e) => onChange({ ...value, timezone: e.target.value })}
              placeholder="Asia/Shanghai"
            />
          </Field>
        </div>
      )}

      {value.frequency === 'weekly' && (
        <Field label="重复星期">
          <div className={styles.weekdayRow}>
            {WEEKDAYS.map((day) => {
              const selected = value.weekdays.includes(day.value);
              return (
                <button
                  key={day.value}
                  type="button"
                  disabled={disabled}
                  data-selected={selected ? 'true' : 'false'}
                  className={styles.weekdayBtn}
                  title={day.label}
                  onClick={() => toggleWeekday(day.value)}
                >
                  {day.short}
                </button>
              );
            })}
          </div>
        </Field>
      )}

      {value.frequency === 'monthly' && (
        <Field label="每月几号（1-31）">
          <Input
            type="number"
            min={1}
            max={31}
            value={value.monthDay}
            disabled={disabled}
            onChange={(e) => onChange({ ...value, monthDay: e.target.value })}
          />
        </Field>
      )}

      {presetCronPreview.length > 0 && (
        <div className={styles.cronPreview}>
          未来 3 次触发（{value.timezone || 'Asia/Shanghai'}）：
          {presetCronPreview
            .map((d) => formatScheduleDateTime(d.toISOString(), value.timezone || 'Asia/Shanghai'))
            .join(' · ')}
        </div>
      )}

      {value.frequency === 'custom_interval' && (
        <Field label="自定义间隔（最短 60s，如 1m / 10m / 2h）">
          <Input
            value={value.customInterval}
            disabled={disabled}
            onChange={(e) => onChange({ ...value, customInterval: e.target.value })}
            placeholder="10m"
          />
        </Field>
      )}

      {value.frequency === 'custom_cron' && (
        <>
          <CronExpressionInput
            value={value.customCron}
            timezone={value.timezone || 'Asia/Shanghai'}
            disabled={disabled}
            onChange={(next) => onChange({ ...value, customCron: next })}
          />
          <Field label="时区">
            <Input
              value={value.timezone}
              disabled={disabled}
              onChange={(e) => onChange({ ...value, timezone: e.target.value })}
              placeholder="Asia/Shanghai"
            />
          </Field>
        </>
      )}

      <div className={styles.formRow}>
        <Field label="到期时间（留空不过期）">
          <Input
            type="datetime-local"
            value={value.expiresAt}
            disabled={disabled}
            onChange={(e) => onChange({ ...value, expiresAt: e.target.value })}
          />
        </Field>
        {showThreadId && (
          <Field label="目标话题 ID（留空发主时间线）">
            <Input
              value={value.threadId}
              disabled={disabled}
              onChange={(e) => onChange({ ...value, threadId: e.target.value })}
              placeholder="可选"
            />
          </Field>
        )}
      </div>

      <div className={styles.formRow}>
        <Field label="最多执行次数（留空不限）">
          <Input
            type="number"
            min={1}
            value={maxRuns}
            disabled={disabled || value.frequency === 'once'}
            onChange={(e) => onMaxRunsChange(e.target.value)}
            placeholder={value.frequency === 'once' ? '1（单次）' : '不限'}
          />
        </Field>
        <Field label="静默执行（无进展不发气泡）">
          <div style={{ display: 'flex', alignItems: 'center', height: 34, gap: 8 }}>
            <Switch aria-label="静默执行" checked={silent} disabled={disabled} onCheckedChange={onSilentChange} />
            <span style={{ fontSize: 12, color: 'var(--text-muted, #6b7280)' }}>
              {silent ? '开启' : '关闭'}
            </span>
          </div>
        </Field>
      </div>
    </div>
  );
}
