import { Fragment, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../design-system/ui/Button';
import { Input } from '../../design-system/ui/Input';
import { PreferenceRow } from '../../design-system/ui/PreferenceRow';
import { Select, type SelectGroup } from '../../design-system/ui/Select';
import { SettingsGroupExpand } from '../../design-system/ui/SettingsGroup';
import {
  BrainIcon,
  ChatCircleIcon,
  CpuIcon,
  EyeIcon,
  GitBranchIcon,
  LightningIcon,
  SlidersHorizontalIcon,
} from '../../design-system/icons/index';
import styles from './AgentProfilePanel.module.css';
import type {
  AgentDelegateVisibility,
  AgentResponseStyle,
  AgentRuntimeConfig,
  AgentRuntimeFieldKey,
  AgentRuntimeFieldSchema,
  AgentRuntimePatch,
  AgentRuntimeSchema,
  RuntimeFieldOption,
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
    case 'workspaceMode':
    case 'worktreeBase':
      return <GitBranchIcon size={16} />;
    case 'responseStyle':
      return <ChatCircleIcon size={16} />;
    case 'delegateVisibility':
      return <EyeIcon size={16} />;
    default:
      return <SlidersHorizontalIcon size={16} />;
  }
}

function defaultValueForField(field: AgentRuntimeFieldSchema): string {
  if (field.nullable !== false) return '';
  if (field.key === 'workspaceMode') return 'local';
  if (field.key === 'worktreeBase') return 'HEAD';
  if (field.key === 'responseStyle') return 'balanced';
  if (field.key === 'delegateVisibility') return 'progress-only';
  return field.options[0]?.value ?? '';
}

function buildRuntimePatch(
  key: AgentRuntimeFieldKey,
  value: string | null,
): AgentRuntimePatch {
  switch (key) {
    case 'workspaceMode': {
      const mode =
        value === 'local' || value === 'worktree' || value === 'worktree-auto'
          ? value
          : null;
      return { workspaceMode: mode };
    }
    case 'responseStyle': {
      const style: AgentResponseStyle | null =
        value === 'concise' || value === 'balanced' || value === 'detailed'
          ? value
          : null;
      return { responseStyle: style };
    }
    case 'delegateVisibility': {
      const visibility: AgentDelegateVisibility | null =
        value === 'progress-only' || value === 'thread'
          ? value
          : null;
      return { delegateVisibility: visibility };
    }
    case 'model':
      return { model: value };
    case 'reasoningEffort':
      return { reasoningEffort: value };
    case 'serviceTier':
      return { serviceTier: value };
    case 'worktreeBase':
      return { worktreeBase: value };
  }
}

type RuntimeTranslate = (key: string, defaultValue: string) => string;

function localizeFieldLabel(
  t: RuntimeTranslate,
  field: AgentRuntimeFieldSchema,
): string {
  switch (field.key) {
    case 'model':
      return t('agents:runtime.fields.model', 'Model');
    case 'reasoningEffort':
      return t('agents:runtime.fields.reasoningEffort', 'Reasoning effort');
    case 'serviceTier':
      return t('agents:runtime.fields.serviceTier', 'Service tier');
    case 'workspaceMode':
      return t('agents:runtime.fields.workspaceMode', 'Workspace mode');
    case 'worktreeBase':
      return t('agents:runtime.fields.worktreeBase', 'Worktree base');
    case 'responseStyle':
      return t('agents:runtime.fields.responseStyle', 'Response style');
    case 'delegateVisibility':
      return t('agents:runtime.fields.delegateVisibility', 'Delegation visibility');
    default:
      return field.label;
  }
}

function localizeOption(
  t: RuntimeTranslate,
  fieldKey: AgentRuntimeFieldKey,
  opt: RuntimeFieldOption,
): { label: string; description?: string } {
  if (fieldKey === 'workspaceMode') {
    switch (opt.value) {
      case 'local':
        return {
          label: t('agents:runtime.workspaceMode.local.label', 'Local working directory'),
          description: t(
            'agents:runtime.workspaceMode.local.description',
            'Edit directly in the configured folder',
          ),
        };
      case 'worktree':
        return {
          label: t('agents:runtime.workspaceMode.worktree.label', 'Worktree (isolated)'),
          description: t(
            'agents:runtime.workspaceMode.worktree.description',
            'Isolate each thread/session in its own git worktree',
          ),
        };
      case 'worktree-auto':
        return {
          label: t('agents:runtime.workspaceMode.worktreeAuto.label', 'Worktree Auto'),
          description: t(
            'agents:runtime.workspaceMode.worktreeAuto.description',
            'Use local when clean & idle; switch to worktree on dirty tree or concurrent edits',
          ),
        };
      default:
        return { label: opt.label, description: opt.description };
    }
  }

  if (fieldKey === 'worktreeBase') {
    switch (opt.value) {
      case 'HEAD':
        return {
          label: t('agents:runtime.worktreeBase.head.label', 'Local HEAD'),
          description: t(
            'agents:runtime.worktreeBase.head.description',
            'Branch from current local commit',
          ),
        };
      case 'origin/main':
        return {
          label: t('agents:runtime.worktreeBase.originMain.label', 'origin/main'),
          description: t(
            'agents:runtime.worktreeBase.originMain.description',
            'Branch from remote main baseline',
          ),
        };
      default:
        return { label: opt.label, description: opt.description };
    }
  }

  if (fieldKey === 'reasoningEffort') {
    switch (opt.value) {
      case 'low':
        return {
          label: t('agents:runtime.reasoningEffort.low.label', 'Low'),
          description: t('agents:runtime.reasoningEffort.low.description', 'Fast responses'),
        };
      case 'medium':
        return {
          label: t('agents:runtime.reasoningEffort.medium.label', 'Medium'),
          description: t('agents:runtime.reasoningEffort.medium.description', 'Balanced default'),
        };
      case 'high':
        return {
          label: t('agents:runtime.reasoningEffort.high.label', 'High'),
          description: t('agents:runtime.reasoningEffort.high.description', 'Deep reasoning'),
        };
      case 'xhigh':
        return {
          label: t('agents:runtime.reasoningEffort.xhigh.label', 'XHigh'),
          description: t('agents:runtime.reasoningEffort.xhigh.description', 'Extended reasoning'),
        };
      case 'max':
        return {
          label: t('agents:runtime.reasoningEffort.max.label', 'Max'),
          description: t('agents:runtime.reasoningEffort.max.description', 'Maximum compute'),
        };
      case 'ultra':
        return {
          label: t('agents:runtime.reasoningEffort.ultra.label', 'Ultra'),
          description: t('agents:runtime.reasoningEffort.ultra.description', 'Extreme reasoning'),
        };
      default:
        return { label: opt.label, description: opt.description };
    }
  }

  if (fieldKey === 'serviceTier') {
    switch (opt.value) {
      case 'default':
        return {
          label: t('agents:runtime.serviceTier.default.label', 'Default'),
          description: t('agents:runtime.serviceTier.default.description', 'Standard tier'),
        };
      case 'priority':
        return {
          label: t('agents:runtime.serviceTier.priority.label', 'Priority'),
          description: t('agents:runtime.serviceTier.priority.description', 'Priority throughput'),
        };
      case 'ultrafast':
        return {
          label: t('agents:runtime.serviceTier.ultrafast.label', 'Ultrafast'),
          description: t('agents:runtime.serviceTier.ultrafast.description', 'Lowest latency'),
        };
      default:
        return { label: opt.label, description: opt.description };
    }
  }

  if (fieldKey === 'responseStyle') {
    switch (opt.value) {
      case 'concise':
        return {
          label: t('agents:runtime.responseStyle.concise.label', 'Concise'),
          description: t(
            'agents:runtime.responseStyle.concise.description',
            'Keep full reasoning, deliver brief conclusion-first replies',
          ),
        };
      case 'balanced':
        return {
          label: t('agents:runtime.responseStyle.balanced.label', 'Balanced'),
          description: t(
            'agents:runtime.responseStyle.balanced.description',
            'Clear structure with balanced detail',
          ),
        };
      case 'detailed':
        return {
          label: t('agents:runtime.responseStyle.detailed.label', 'Detailed'),
          description: t(
            'agents:runtime.responseStyle.detailed.description',
            'Full analysis, tables, and checklists',
          ),
        };
      default:
        return { label: opt.label, description: opt.description };
    }
  }

  if (fieldKey === 'delegateVisibility') {
    switch (opt.value) {
      case 'progress-only':
        return {
          label: t('agents:runtime.delegateVisibility.progressOnly.label', 'Progress card only'),
          description: t(
            'agents:runtime.delegateVisibility.progressOnly.description',
            'Bubble milestones into parent progress card without posting to chat',
          ),
        };
      case 'thread':
        return {
          label: t('agents:runtime.delegateVisibility.thread.label', 'Mirror in thread'),
          description: t(
            'agents:runtime.delegateVisibility.thread.description',
            'Post delegated sub-bot cards into the thread',
          ),
        };
      default:
        return { label: opt.label, description: opt.description };
    }
  }

  return { label: opt.label, description: opt.description };
}

function formatReadOnlyValue(
  t: RuntimeTranslate,
  field: AgentRuntimeFieldSchema,
  value: string | undefined,
) {
  if (!value) {
    return (
      <span className={styles.runtimeDefaultLabel}>
        {t('agents:runtime.cliDefault', 'CLI default')}
      </span>
    );
  }
  const match = field.options.find((opt) => opt.value === value);
  if (match) {
    const localized = localizeOption(t, field.key, match);
    if (localized.label !== value) {
      return (
        <span>
          {localized.label}{' '}
          <code className={styles.monoCode}>({value})</code>
        </span>
      );
    }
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
  const { t } = useTranslation(['agents', 'common']);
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

  const effectiveValueFor = (field: AgentRuntimeFieldSchema): string => {
    if (field.key in optimistic) {
      const pending = optimistic[field.key];
      return pending || defaultValueForField(field);
    }
    return runtime?.[field.key]?.trim() || defaultValueForField(field);
  };

  const workspaceModeField = fields.find((f) => f.key === 'workspaceMode');
  const effectiveWorkspaceMode = workspaceModeField
    ? effectiveValueFor(workspaceModeField)
    : (runtime?.workspaceMode ?? 'local');
  const hasExplicitWorktreeBase = Boolean(
    ('worktreeBase' in optimistic ? optimistic.worktreeBase : runtime?.worktreeBase)?.trim(),
  );
  const showWorktreeBase =
    effectiveWorkspaceMode === 'worktree' ||
    effectiveWorkspaceMode === 'worktree-auto' ||
    hasExplicitWorktreeBase;
  const visibleFields = fields.filter(
    (field) => field.key !== 'worktreeBase' || showWorktreeBase,
  );

  const commitField = async (field: AgentRuntimeFieldSchema, nextRaw: string | null) => {
    const key = field.key;
    const trimmed = typeof nextRaw === 'string' ? nextRaw.trim() : '';
    const normalized: string | null = trimmed ? trimmed : null;
    const currentStored = runtime?.[key]?.trim() || null;
    const currentEffective = currentStored || defaultValueForField(field);
    const nextEffective = normalized ?? defaultValueForField(field);

    setRuntimeError(null);
    if (
      nextEffective === currentEffective &&
      (field.nullable === false || currentStored === normalized)
    ) {
      setCustomEditingKey(null);
      return;
    }

    setSavingKey(key);
    setOptimistic((prev) => ({ ...prev, [key]: normalized }));
    try {
      await onPatchRuntime(buildRuntimePatch(key, normalized));
      setCustomEditingKey(null);
      setSavedKey(key);
      if (savedTimerRef.current) clearTimeout(savedTimerRef.current);
      savedTimerRef.current = setTimeout(() => {
        setSavedKey((curr) => (curr === key ? null : curr));
      }, 1800);
    } catch (err) {
      setRuntimeError(
        err instanceof Error
          ? err.message
          : t('agents:runtime.updateFailed', 'Failed to update runtime setting'),
      );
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
      {visibleFields.map((field) => {
        const fieldLabel = localizeFieldLabel(t, field);
        const currentValue = effectiveValueFor(field);
        const matchedOption = field.options.find((opt) => opt.value === currentValue);
        const matchedLocalized = matchedOption
          ? localizeOption(t, field.key, matchedOption)
          : null;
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
              title={fieldLabel}
              subtitle={formatReadOnlyValue(t, field, currentValue || undefined)}
            />
          );
        }

        const groups: SelectGroup[] = [];
        if (field.nullable !== false) {
          groups.push({
            label: '',
            options: [{ value: '', label: t('agents:runtime.cliDefault', 'CLI default') }],
          });
        }
        const presetOptions = field.options.map((opt) => {
          const localized = localizeOption(t, field.key, opt);
          return {
            value: opt.value,
            label: localized.label,
            ...(localized.description && localized.description !== localized.label
              ? { description: localized.description }
              : {}),
          };
        });
        if (currentValue && !matchedOption && !isCustomOpen) {
          presetOptions.unshift({
            value: currentValue,
            label: currentValue,
            description: t('agents:runtime.customTag', 'Custom'),
          });
        }
        if (presetOptions.length > 0) {
          groups.push({
            label: field.allowCustom ? t('agents:runtime.presetsGroup', 'Presets') : '',
            separator: groups.length > 0,
            options: presetOptions,
          });
        }
        if (field.allowCustom) {
          const customOptionLabel =
            field.key === 'worktreeBase'
              ? t('agents:runtime.customRefOption', 'Custom Git ref…')
              : t('agents:runtime.customValueOption', 'Custom ID…');
          groups.push({
            label: '',
            separator: groups.length > 0,
            options: [{ value: CUSTOM_VALUE_SENTINEL, label: customOptionLabel }],
          });
        }

        const selectValue = isCustomOpen ? CUSTOM_VALUE_SENTINEL : currentValue;
        const subtitleText = isSavingThis ? (
          <span role="status" aria-live="polite">
            {t('agents:runtime.applying', 'Applying live update…')}
          </span>
        ) : isSavedThis ? (
          <span role="status" aria-live="polite">
            {t('agents:runtime.updated', 'Updated')}
          </span>
        ) : matchedLocalized?.description && matchedLocalized.description !== currentValue ? (
          matchedLocalized.description
        ) : currentValue ? (
          <code className={styles.monoCode}>{currentValue}</code>
        ) : (
          t('agents:runtime.followsCliDefault', 'Follows CLI default')
        );

        const customPlaceholder =
          field.key === 'worktreeBase'
            ? t('agents:runtime.customRefPlaceholder', 'Enter git ref, e.g. origin/release')
            : field.key === 'model'
              ? t('agents:runtime.customModelPlaceholder', 'Enter custom model ID…')
              : t('agents:runtime.customPlaceholder', 'Enter custom {field}…', {
                  field: fieldLabel,
                });

        const trimmedCustomDraft = customDraft.trim();
        const canApplyCustom =
          trimmedCustomDraft !== '' && trimmedCustomDraft !== currentValue.trim();

        return (
          <Fragment key={field.key}>
            <PreferenceRow
              data-testid={`runtime-row-${field.key}`}
              data-runtime-field={field.key}
              icon={iconForRuntimeField(field.key)}
              title={fieldLabel}
              subtitle={subtitleText}
              trailing={(controlLabel) => (
                <Select
                  label={fieldLabel}
                  describedBy={controlLabel['aria-describedby']}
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
                    void commitField(field, next || null);
                  }}
                />
              )}
            />
            <SettingsGroupExpand open={Boolean(isCustomOpen)}>
              <div className={styles.runtimeCustomEditor} data-runtime-custom={field.key}>
                <Input
                  ref={customInputRef}
                  controlSize="sm"
                  data-testid={`runtime-custom-input-${field.key}`}
                  aria-label={t('agents:runtime.customInputAria', 'Custom {field}', {
                    field: fieldLabel,
                  })}
                  value={customDraft}
                  disabled={disabled || savingKey !== null}
                  placeholder={customPlaceholder}
                  spellCheck={false}
                  onChange={(e) => setCustomDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      if (canApplyCustom && !disabled && savingKey === null) {
                        void commitField(field, customDraft);
                      }
                    } else if (e.key === 'Escape') {
                      e.preventDefault();
                      setCustomEditingKey(null);
                    }
                  }}
                />
                <div className={styles.runtimeCustomActions}>
                  <Button
                    size="sm"
                    variant="prominent"
                    shape="control"
                    data-testid={`runtime-custom-apply-${field.key}`}
                    disabled={disabled || savingKey !== null || !canApplyCustom}
                    onClick={() => {
                      if (canApplyCustom) {
                        void commitField(field, customDraft);
                      }
                    }}
                  >
                    {t('common:actions.apply', 'Apply')}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    shape="control"
                    disabled={savingKey !== null}
                    onClick={() => setCustomEditingKey(null)}
                  >
                    {t('common:actions.cancel', 'Cancel')}
                  </Button>
                </div>
              </div>
            </SettingsGroupExpand>
          </Fragment>
        );
      })}
      {canManage && !editable && (
        <p data-testid="runtime-readonly-hint" className={styles.runtimeReadonlyHint}>
          {status !== 'online'
            ? t(
                'agents:runtime.readonlyOffline',
                'Agent is offline — reconnect local bridge to switch runtime settings.',
              )
            : t(
                'agents:runtime.readonlyUnsupported',
                'Local CLI does not support remote runtime switching — update @bubx/cli and reconnect.',
              )}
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
