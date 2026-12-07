import { Fragment, useEffect, useRef, useState } from 'react';
import { Button } from '../../design-system/ui/Button';
import { Input } from '../../design-system/ui/Input';
import { PreferenceRow } from '../../design-system/ui/PreferenceRow';
import { Select, type SelectGroup } from '../../design-system/ui/Select';
import { SettingsGroupExpand } from '../../design-system/ui/SettingsGroup';
import {
  BrainIcon,
  CpuIcon,
  LightningIcon,
  SlidersHorizontalIcon,
} from '../../design-system/icons/index';
import styles from './AgentProfilePanel.module.css';
import type {
  AgentRuntimeConfig,
  AgentRuntimeFieldKey,
  AgentRuntimeFieldSchema,
  AgentRuntimePatch,
  AgentRuntimeSchema,
} from './types';

const CUSTOM_VALUE_SENTINEL = '__custom_runtime_value__';

function iconForRuntimeField(key: AgentRuntimeFieldKey) {
  switch (key) {
    case 'model':
      return <CpuIcon size={16} />;
    case 'reasoningEffort':
      return <BrainIcon size={16} />;
    case 'serviceTier':
      return <LightningIcon size={16} />;
    default:
      return <SlidersHorizontalIcon size={16} />;
  }
}

function formatReadOnlyValue(field: AgentRuntimeFieldSchema, value: string | undefined) {
  if (!value) {
    return <span className={styles.runtimeDefaultLabel}>CLI default</span>;
  }
  const match = field.options.find((opt) => opt.value === value);
  if (match && match.label !== value) {
    return (
      <span>
        {match.label}{' '}
        <code className={styles.monoCode}>({value})</code>
      </span>
    );
  }
  return <code className={styles.monoCode}>{value}</code>;
}

export function AgentRuntimeRows({
  agentId,
  status,
  canManage,
  runtime,
  runtimeSchema,
  disabled = false,
  onPatchRuntime,
}: {
  agentId: string;
  status: 'online' | 'offline';
  canManage?: boolean;
  runtime?: AgentRuntimeConfig;
  runtimeSchema?: AgentRuntimeSchema;
  disabled?: boolean;
  onPatchRuntime: (patch: AgentRuntimePatch) => Promise<void>;
}) {
  const fields = runtimeSchema?.fields ?? [];
  const editable = Boolean(canManage && status === 'online' && runtimeSchema?.mutable);

  const [optimistic, setOptimistic] = useState<Partial<Record<AgentRuntimeFieldKey, string | null>>>({});
  const [savingKey, setSavingKey] = useState<AgentRuntimeFieldKey | null>(null);
  const [savedKey, setSavedKey] = useState<AgentRuntimeFieldKey | null>(null);
  const [runtimeError, setRuntimeError] = useState<string | null>(null);
  const [customEditingKey, setCustomEditingKey] = useState<AgentRuntimeFieldKey | null>(null);
  const [customDraft, setCustomDraft] = useState('');
  const customInputRef = useRef<HTMLInputElement>(null);
  const savedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setOptimistic({});
    setSavingKey(null);
    setSavedKey(null);
    setRuntimeError(null);
    setCustomEditingKey(null);
    setCustomDraft('');
  }, [agentId]);

  useEffect(() => {
    return () => {
      if (savedTimerRef.current) clearTimeout(savedTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!customEditingKey) return;
    const frame = requestAnimationFrame(() => {
      customInputRef.current?.focus({ preventScroll: true });
      customInputRef.current?.select();
    });
    return () => cancelAnimationFrame(frame);
  }, [customEditingKey]);

  if (fields.length === 0) return null;

  const effectiveValueFor = (key: AgentRuntimeFieldKey): string => {
    if (key in optimistic) {
      return optimistic[key] ?? '';
    }
    return runtime?.[key] ?? '';
  };

  const commitField = async (key: AgentRuntimeFieldKey, nextRaw: string | null) => {
    const trimmed = typeof nextRaw === 'string' ? nextRaw.trim() : '';
    const normalized: string | null = trimmed ? trimmed : null;
    const currentNormalized = (runtime?.[key]?.trim() || '') || null;

    setRuntimeError(null);
    if (normalized === currentNormalized) {
      setCustomEditingKey(null);
      return;
    }

    setSavingKey(key);
    setOptimistic((prev) => ({ ...prev, [key]: normalized }));
    try {
      await onPatchRuntime({ [key]: normalized });
      setCustomEditingKey(null);
      setSavedKey(key);
      if (savedTimerRef.current) clearTimeout(savedTimerRef.current);
      savedTimerRef.current = setTimeout(() => {
        setSavedKey((curr) => (curr === key ? null : curr));
      }, 1800);
    } catch (err) {
      setRuntimeError(err instanceof Error ? err.message : 'Failed to update runtime setting');
    } finally {
      setOptimistic((prev) => {
        const copy = { ...prev };
        delete copy[key];
        return copy;
      });
      setSavingKey(null);
    }
  };

  return (
    <>
      {fields.map((field) => {
        const currentValue = effectiveValueFor(field.key);
        const matchedOption = field.options.find((opt) => opt.value === currentValue);
        const isSavingThis = savingKey === field.key;
        const isSavedThis = savedKey === field.key;
        const isCustomOpen = editable && field.allowCustom && customEditingKey === field.key;

        if (!editable) {
          return (
            <PreferenceRow
              key={field.key}
              data-testid={`runtime-row-${field.key}`}
              data-runtime-field={field.key}
              icon={iconForRuntimeField(field.key)}
              title={field.label}
              subtitle={formatReadOnlyValue(field, currentValue || undefined)}
            />
          );
        }

        const groups: SelectGroup[] = [];
        if (field.nullable !== false) {
          groups.push({
            label: '',
            options: [{ value: '', label: 'CLI default' }],
          });
        }
        const presetOptions = field.options.map((opt) => ({
          value: opt.value,
          label: opt.label,
          ...(opt.description && opt.description !== opt.label
            ? { description: opt.description }
            : {}),
        }));
        if (currentValue && !matchedOption && !isCustomOpen) {
          presetOptions.unshift({
            value: currentValue,
            label: currentValue,
            description: 'Custom',
          });
        }
        if (presetOptions.length > 0) {
          groups.push({
            label: field.allowCustom ? 'Presets' : '',
            separator: groups.length > 0,
            options: presetOptions,
          });
        }
        if (field.allowCustom) {
          groups.push({
            label: '',
            separator: groups.length > 0,
            options: [{ value: CUSTOM_VALUE_SENTINEL, label: 'Custom ID…' }],
          });
        }

        const selectValue = isCustomOpen ? CUSTOM_VALUE_SENTINEL : currentValue;
        const subtitleText = isSavingThis
          ? 'Applying live update…'
          : isSavedThis
            ? 'Updated'
            : matchedOption?.description && matchedOption.description !== currentValue
              ? matchedOption.description
              : currentValue
                ? <code className={styles.monoCode}>{currentValue}</code>
                : 'Follows CLI default';

        const trimmedCustomDraft = customDraft.trim();
        const canApplyCustom =
          trimmedCustomDraft !== '' && trimmedCustomDraft !== currentValue.trim();

        return (
          <Fragment key={field.key}>
            <PreferenceRow
              data-testid={`runtime-row-${field.key}`}
              data-runtime-field={field.key}
              icon={iconForRuntimeField(field.key)}
              title={field.label}
              subtitle={subtitleText}
              trailing={
                <Select
                  label={field.label}
                  variant="compact"
                  size="sm"
                  align="end"
                  disabled={disabled || savingKey !== null}
                  value={selectValue}
                  groups={groups}
                  onValueChange={(next) => {
                    if (next === CUSTOM_VALUE_SENTINEL) {
                      setRuntimeError(null);
                      setCustomDraft(currentValue);
                      setCustomEditingKey(field.key);
                      return;
                    }
                    setCustomEditingKey(null);
                    void commitField(field.key, next || null);
                  }}
                />
              }
            />
            <SettingsGroupExpand open={Boolean(isCustomOpen)}>
              <div className={styles.runtimeCustomEditor} data-runtime-custom={field.key}>
                <Input
                  ref={customInputRef}
                  controlSize="sm"
                  data-testid={`runtime-custom-input-${field.key}`}
                  aria-label={`Custom ${field.label}`}
                  value={customDraft}
                  disabled={disabled || savingKey !== null}
                  placeholder={`Enter custom ${field.label.toLowerCase()}…`}
                  spellCheck={false}
                  onChange={(e) => setCustomDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      if (canApplyCustom && !disabled && savingKey === null) {
                        void commitField(field.key, customDraft);
                      }
                    } else if (e.key === 'Escape') {
                      e.preventDefault();
                      setCustomEditingKey(null);
                    }
                  }}
                />
                <Button
                  size="sm"
                  variant="prominent"
                  shape="control"
                  data-testid={`runtime-custom-apply-${field.key}`}
                  disabled={disabled || savingKey !== null || !canApplyCustom}
                  onClick={() => {
                    if (canApplyCustom) {
                      void commitField(field.key, customDraft);
                    }
                  }}
                >
                  Apply
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  shape="control"
                  disabled={savingKey !== null}
                  onClick={() => setCustomEditingKey(null)}
                >
                  Cancel
                </Button>
              </div>
            </SettingsGroupExpand>
          </Fragment>
        );
      })}
      {canManage && !editable && (
        <p data-testid="runtime-readonly-hint" className={styles.runtimeReadonlyHint}>
          {status !== 'online'
            ? 'Agent is offline — reconnect local bridge to switch runtime settings.'
            : 'Local CLI does not support remote runtime switching — update @bubx/cli and reconnect.'}
        </p>
      )}
      {runtimeError && (
        <div role="alert" className={styles.runtimeErrorBanner}>
          {runtimeError}
        </div>
      )}
    </>
  );
}
