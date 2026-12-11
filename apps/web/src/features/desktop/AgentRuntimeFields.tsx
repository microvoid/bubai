import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Field } from '../../design-system/ui/Field';
import { Input } from '../../design-system/ui/Input';
import { Select } from '../../design-system/ui/Select';
import type {
  CliModelOption,
  DelegateVisibility,
  ResponseStyle,
  WorkspaceMode,
} from '../../shared/desktop-bridge';
import { getCliRuntimeCapabilities, type CliRuntimeDraft } from './cli-runtime-options';
import styles from './DesktopSettings.module.css';

const CUSTOM_MODEL_SENTINEL = '__custom_model__';

function useEffortLabel() {
  const { t } = useTranslation(['desktop']);
  return (effort: string): string => {
    switch (effort) {
      case 'low':
        return t('desktop:runtime.effort.low', 'Low · Fast response');
      case 'medium':
        return t('desktop:runtime.effort.medium', 'Medium · Balanced default');
      case 'high':
        return t('desktop:runtime.effort.high', 'High · Deep thinking');
      case 'xhigh':
        return t('desktop:runtime.effort.xhigh', 'XHigh · Extra-deep reasoning');
      case 'max':
        return t('desktop:runtime.effort.max', 'Max · Maximum compute');
      case 'ultra':
        return t('desktop:runtime.effort.ultra', 'Ultra · Ultimate reasoning');
      default:
        return effort;
    }
  };
}

function useServiceTierLabel() {
  const { t } = useTranslation(['desktop']);
  return (tier: string): string => {
    switch (tier) {
      case 'default':
        return t('desktop:runtime.tier.default', 'Default · Standard');
      case 'priority':
        return t('desktop:runtime.tier.priority', 'Priority · Priority');
      case 'ultrafast':
        return t('desktop:runtime.tier.ultrafast', 'Ultrafast · Ultra-fast');
      default:
        return tier;
    }
  };
}

export function AgentModelFields({
  cliId,
  value,
  onChange,
  models = [],
  loadingModels = false,
  disabled = false,
}: {
  cliId: string;
  value: CliRuntimeDraft;
  onChange: (next: CliRuntimeDraft) => void;
  models?: readonly CliModelOption[];
  loadingModels?: boolean;
  disabled?: boolean;
}) {
  const { t } = useTranslation(['desktop']);
  const formatEffort = useEffortLabel();
  const caps = getCliRuntimeCapabilities(cliId);
  const [customMode, setCustomMode] = useState(false);

  if (!caps.supportsModel && !caps.efforts.length) return null;

  const hasPresetModels = models.length > 0;
  const matchesPreset = !value.model || models.some((m) => m.id === value.model);
  const showCustomInput = !hasPresetModels || customMode || !matchesPreset;
  const selectValue = customMode || (!matchesPreset && value.model) ? CUSTOM_MODEL_SENTINEL : value.model;

  return (
    <div className={styles.fieldGrid} data-agent-model-fields={cliId}>
      {caps.supportsModel && (
        <div className={styles.modelColumn}>
          {hasPresetModels ? (
            <>
              <Select
                label={t('desktop:runtime.modelLabel', 'Model')}
                variant="field"
                value={selectValue}
                disabled={disabled}
                onValueChange={(next) => {
                  if (next === CUSTOM_MODEL_SENTINEL) {
                    setCustomMode(true);
                    return;
                  }
                  setCustomMode(false);
                  onChange({ ...value, model: next });
                }}
                groups={[
                  {
                    label: '',
                    options: [{ value: '', label: t('desktop:runtime.followCliDefault', 'Follow CLI default') }],
                  },
                  {
                    label: t('desktop:runtime.availableModels', 'Available models'),
                    separator: true,
                    options: models.map((m) => ({
                      value: m.id,
                      label: m.label,
                      description: m.label !== m.id ? <span className={styles.monoMeta}>{m.id}</span> : undefined,
                    })),
                  },
                  {
                    label: '',
                    separator: true,
                    options: [{ value: CUSTOM_MODEL_SENTINEL, label: t('desktop:runtime.customModelOption', 'Custom model ID...') }],
                  },
                ]}
              />
              {showCustomInput && (
                <Input
                  controlSize="sm"
                  aria-label={t('desktop:runtime.customModelAria', 'Custom model ID')}
                  value={value.model}
                  onChange={(event) => onChange({ ...value, model: event.target.value })}
                  placeholder={t('desktop:runtime.customModelPlaceholder', 'Enter model ID, e.g. gemini-4-neon-high')}
                  spellCheck={false}
                  disabled={disabled}
                  data-runtime-model=""
                />
              )}
            </>
          ) : (
            <Field label={t('desktop:runtime.modelLabel', 'Model')}>
              <Input
                value={value.model}
                onChange={(event) => onChange({ ...value, model: event.target.value })}
                placeholder={
                  loadingModels
                    ? t('desktop:runtime.loadingModels', 'Loading available models...')
                    : t('desktop:runtime.followCliDefault', 'Follow CLI default')
                }
                spellCheck={false}
                disabled={disabled}
                data-runtime-model=""
              />
            </Field>
          )}
        </div>
      )}
      {caps.efforts.length > 0 && (
        <Select
          label={t('desktop:runtime.reasoningEffortLabel', 'Reasoning effort')}
          variant="field"
          value={value.reasoningEffort}
          onValueChange={(next) => onChange({ ...value, reasoningEffort: next })}
          disabled={disabled}
          groups={[
            {
              label: '',
              options: [
                { value: '', label: t('desktop:runtime.followDefault', 'Follow default') },
                ...caps.efforts.map((effort) => ({
                  value: effort,
                  label: formatEffort(effort),
                })),
              ],
            },
          ]}
        />
      )}
    </div>
  );
}

export function AgentRuntimeFields({
  cliId,
  value,
  onChange,
  disabled = false,
}: {
  cliId: string;
  value: CliRuntimeDraft;
  onChange: (next: CliRuntimeDraft) => void;
  disabled?: boolean;
}) {
  const { t } = useTranslation(['desktop']);
  const formatServiceTier = useServiceTierLabel();
  const caps = getCliRuntimeCapabilities(cliId);

  return (
    <div className={styles.fieldGrid} data-agent-runtime-fields={cliId}>
      <Select
        label={t('desktop:runtime.permissionLabel', 'Permission mode')}
        variant="field"
        value={value.permission}
        onValueChange={(next) =>
          onChange({
            ...value,
            permission:
              next === 'read-only' || next === 'full-access' ? next : 'workspace-write',
          })
        }
        disabled={disabled}
        groups={[
          {
            label: '',
            options: [
              {
                value: 'workspace-write',
                label: 'workspace-write',
                description: t('desktop:runtime.permissionWorkspaceWrite', 'Only allow editing files inside the working directory'),
              },
              {
                value: 'full-access',
                label: 'full-access',
                description: t('desktop:runtime.permissionFullAccess', 'Allow running commands and full read/write access'),
              },
              {
                value: 'read-only',
                label: 'read-only',
                description: t('desktop:runtime.permissionReadOnly', 'Read-only analysis without modifying files'),
              },
            ],
          },
        ]}
      />
      {caps.serviceTiers.length > 0 && (
        <Select
          label={t('desktop:runtime.serviceTierLabel', 'Service tier')}
          variant="field"
          value={value.serviceTier}
          onValueChange={(next) => onChange({ ...value, serviceTier: next })}
          disabled={disabled}
          groups={[
            {
              label: '',
              options: [
                { value: '', label: t('desktop:runtime.followDefault', 'Follow default') },
                ...caps.serviceTiers.map((tier) => ({
                  value: tier,
                  label: formatServiceTier(tier),
                })),
              ],
            },
          ]}
        />
      )}
      <Select
        label={t('desktop:runtime.workspaceModeLabel', 'Workspace mode')}
        variant="field"
        value={value.workspaceMode}
        triggerAttributes={{ 'data-runtime-workspace-mode': '' }}
        onValueChange={(next) => {
          const workspaceMode: WorkspaceMode =
            next === 'worktree' || next === 'worktree-auto' ? next : 'local';
          onChange({ ...value, workspaceMode });
        }}
        disabled={disabled}
        groups={[
          {
            label: '',
            options: [
              {
                value: 'local',
                label: t('desktop:runtime.workspaceMode.local.label', 'Local working directory'),
                description: t(
                  'desktop:runtime.workspaceMode.local.description',
                  'Edit directly in the configured folder',
                ),
              },
              {
                value: 'worktree',
                label: t('desktop:runtime.workspaceMode.worktree.label', 'Worktree (isolated)'),
                description: t(
                  'desktop:runtime.workspaceMode.worktree.description',
                  'Isolate each thread/session in its own git worktree',
                ),
              },
              {
                value: 'worktree-auto',
                label: t('desktop:runtime.workspaceMode.worktreeAuto.label', 'Worktree Auto'),
                description: t(
                  'desktop:runtime.workspaceMode.worktreeAuto.description',
                  'Use local when clean & idle; switch to worktree on dirty tree or concurrent edits',
                ),
              },
            ],
          },
        ]}
      />
      {value.workspaceMode !== 'local' && (
        <Select
          label={t('desktop:runtime.worktreeBaseLabel', 'Worktree base')}
          variant="field"
          value={value.worktreeBase === 'HEAD' ? '' : value.worktreeBase}
          triggerAttributes={{ 'data-runtime-worktree-base': '' }}
          onValueChange={(next) => onChange({ ...value, worktreeBase: next })}
          disabled={disabled}
          groups={[
            {
              label: '',
              options: [
                {
                  value: '',
                  label: t('desktop:runtime.worktreeBase.head.label', 'Local HEAD'),
                  description: t(
                    'desktop:runtime.worktreeBase.head.description',
                    'Branch from current local commit',
                  ),
                },
                {
                  value: 'origin/main',
                  label: t('desktop:runtime.worktreeBase.originMain.label', 'origin/main'),
                  description: t(
                    'desktop:runtime.worktreeBase.originMain.description',
                    'Branch from remote main baseline',
                  ),
                },
              ],
            },
          ]}
        />
      )}
      <Select
        label={t('desktop:runtime.responseStyleLabel', 'Response style')}
        variant="field"
        value={value.responseStyle}
        triggerAttributes={{ 'data-runtime-response-style': '' }}
        onValueChange={(next) => {
          const responseStyle: ResponseStyle =
            next === 'concise' || next === 'detailed' ? next : 'balanced';
          onChange({ ...value, responseStyle });
        }}
        disabled={disabled}
        groups={[
          {
            label: '',
            options: [
              {
                value: 'balanced',
                label: t('desktop:runtime.responseStyle.balanced.label', 'Balanced'),
                description: t(
                  'desktop:runtime.responseStyle.balanced.description',
                  'Clear structure with balanced detail',
                ),
              },
              {
                value: 'concise',
                label: t('desktop:runtime.responseStyle.concise.label', 'Concise'),
                description: t(
                  'desktop:runtime.responseStyle.concise.description',
                  'Keep full reasoning, deliver brief conclusion-first replies',
                ),
              },
              {
                value: 'detailed',
                label: t('desktop:runtime.responseStyle.detailed.label', 'Detailed'),
                description: t(
                  'desktop:runtime.responseStyle.detailed.description',
                  'Full analysis, tables, and checklists',
                ),
              },
            ],
          },
        ]}
      />
      <Select
        label={t('desktop:runtime.delegateVisibilityLabel', 'Delegation visibility')}
        variant="field"
        value={value.delegateVisibility}
        triggerAttributes={{ 'data-runtime-delegate-visibility': '' }}
        onValueChange={(next) => {
          const delegateVisibility: DelegateVisibility =
            next === 'thread' ? 'thread' : 'progress-only';
          onChange({ ...value, delegateVisibility });
        }}
        disabled={disabled}
        groups={[
          {
            label: '',
            options: [
              {
                value: 'progress-only',
                label: t('desktop:runtime.delegateVisibility.progressOnly.label', 'Progress card only'),
                description: t(
                  'desktop:runtime.delegateVisibility.progressOnly.description',
                  'Bubble milestones into parent progress card without posting to chat',
                ),
              },
              {
                value: 'thread',
                label: t('desktop:runtime.delegateVisibility.thread.label', 'Mirror in thread'),
                description: t(
                  'desktop:runtime.delegateVisibility.thread.description',
                  'Post delegated sub-bot cards into the thread',
                ),
              },
            ],
          },
        ]}
      />
    </div>
  );
}
