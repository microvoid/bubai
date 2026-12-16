import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { CaretDownIcon, CaretRightIcon } from '../../design-system/icons';
import { Field } from '../../design-system/ui/Field';
import { Input } from '../../design-system/ui/Input';
import { Select } from '../../design-system/ui/Select';
import { Switch } from '../../design-system/ui/Switch';
import { useLocale } from '../../shared/i18n';
import { CronExpressionInput } from './CronExpressionInput';
import {
  SCHEDULE_FREQUENCIES,
  computeNextCronRuns,
  formatScheduleDateTime,
  getScheduleFrequencyLabel,
  getScheduleWeekdays,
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
  const { t } = useTranslation(['agents', 'common']);
  const { locale } = useLocale();
  const weekdays = React.useMemo(() => getScheduleWeekdays(locale), [locale]);
  const [advancedOpen, setAdvancedOpen] = React.useState(() =>
    Boolean(value.expiresAt || value.threadId || maxRuns || silent),
  );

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
      <Select
        variant="field"
        label={t('agents:schedule.fields.frequency', 'Frequency')}
        disabled={disabled}
        value={value.frequency}
        triggerAttributes={{ 'data-schedule-field': 'frequency' }}
        groups={[
          {
            label: '',
            options: SCHEDULE_FREQUENCIES.map((freq) => ({
              value: freq,
              label: getScheduleFrequencyLabel(freq),
            })),
          },
        ]}
        onValueChange={(next) =>
          onChange({ ...value, frequency: next as ScheduleFrequency })
        }
      />

      {value.frequency === 'once' && (
        <div className={styles.formRow}>
          <Field label={t('agents:schedule.fields.triggerTime', 'Trigger time')}>
            <Input
              type="datetime-local"
              value={value.runAt}
              disabled={disabled}
              onChange={(e) => onChange({ ...value, runAt: e.target.value })}
            />
          </Field>
          <Field label={t('agents:schedule.fields.timezone', 'Timezone')}>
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
          <Field label={t('agents:schedule.fields.triggerTime', 'Trigger time')}>
            <Input
              type="time"
              value={value.time}
              disabled={disabled}
              onChange={(e) => onChange({ ...value, time: e.target.value })}
            />
          </Field>
          <Field label={t('agents:schedule.fields.timezone', 'Timezone')}>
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
        <Field label={t('agents:schedule.fields.repeatWeekdays', 'Repeat on days')}>
          <div className={styles.weekdayRow}>
            {weekdays.map((day) => {
              const selected = value.weekdays.includes(day.value);
              return (
                <button
                  key={day.value}
                  type="button"
                  disabled={disabled}
                  aria-pressed={selected}
                  aria-label={day.label}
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
        <Field label={t('agents:schedule.fields.monthDay', 'Day of month (1-31)')}>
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
          {t('agents:schedule.fields.nextThreeRuns', 'Next 3 runs ({timezone}): {runs}', {
            timezone: value.timezone || 'Asia/Shanghai',
            runs: presetCronPreview
              .map((d) => formatScheduleDateTime(d.toISOString(), value.timezone || 'Asia/Shanghai', locale))
              .join(' · '),
          })}
        </div>
      )}

      {value.frequency === 'custom_interval' && (
        <Field label={t('agents:schedule.fields.customInterval', 'Custom interval (min 60s, e.g. 1m / 10m / 2h)')}>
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
          <Field label={t('agents:schedule.fields.timezone', 'Timezone')}>
            <Input
              value={value.timezone}
              disabled={disabled}
              onChange={(e) => onChange({ ...value, timezone: e.target.value })}
              placeholder="Asia/Shanghai"
            />
          </Field>
        </>
      )}

      <details
        className={styles.advancedDisclosure}
        open={advancedOpen}
        onToggle={(e) => setAdvancedOpen(e.currentTarget.open)}
      >
        <summary className={styles.advancedSummary}>
          <span>{t('agents:schedule.fields.advancedOptions', 'Advanced options')}</span>
          {advancedOpen ? (
            <CaretDownIcon size={14} aria-hidden="true" />
          ) : (
            <CaretRightIcon size={14} aria-hidden="true" />
          )}
        </summary>
        <div className={styles.advancedBody}>
          <div className={styles.formRow}>
            <Field label={t('agents:schedule.fields.expiresAt', 'Expiration time (optional)')}>
              <Input
                type="datetime-local"
                value={value.expiresAt}
                disabled={disabled}
                onChange={(e) => onChange({ ...value, expiresAt: e.target.value })}
              />
            </Field>
            {showThreadId && (
              <Field label={t('agents:schedule.fields.threadId', 'Target thread ID (optional)')}>
                <Input
                  value={value.threadId}
                  disabled={disabled}
                  onChange={(e) => onChange({ ...value, threadId: e.target.value })}
                  placeholder={t('agents:schedule.fields.optional', 'Optional')}
                />
              </Field>
            )}
          </div>

          <div className={styles.formRow}>
            <Field label={t('agents:schedule.fields.maxRuns', 'Max runs (leave empty for unlimited)')}>
              <Input
                type="number"
                min={1}
                value={maxRuns}
                disabled={disabled || value.frequency === 'once'}
                onChange={(e) => onMaxRunsChange(e.target.value)}
                placeholder={
                  value.frequency === 'once'
                    ? t('agents:schedule.fields.oncePlaceholder', '1 (one-time)')
                    : t('agents:schedule.fields.unlimitedPlaceholder', 'Unlimited')
                }
              />
            </Field>
            <Field label={t('agents:schedule.fields.silentMode', 'Silent run (suppress empty replies)')}>
              <div style={{ display: 'flex', alignItems: 'center', height: 34, gap: 8 }}>
                <Switch
                  aria-label={t('agents:schedule.fields.silentAria', 'Silent run')}
                  checked={silent}
                  disabled={disabled}
                  onCheckedChange={onSilentChange}
                />
                <span style={{ fontSize: 12, color: 'var(--text-subtle)' }}>
                  {silent
                    ? t('agents:schedule.fields.on', 'On')
                    : t('agents:schedule.fields.off', 'Off')}
                </span>
              </div>
            </Field>
          </div>
        </div>
      </details>
    </div>
  );
}
