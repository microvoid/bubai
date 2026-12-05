import { useState } from 'react';
import { Field } from '../../design-system/ui/Field';
import { Input } from '../../design-system/ui/Input';
import { Select } from '../../design-system/ui/Select';
import type { CliModelOption } from '../../shared/desktop-bridge';
import { getCliRuntimeCapabilities, type CliRuntimeDraft } from './cli-runtime-options';
import styles from './DesktopSettings.module.css';

const CUSTOM_MODEL_SENTINEL = '__custom_model__';

const EFFORT_LABELS: Record<string, string> = {
  low: 'Low · 快速响应',
  medium: 'Medium · 均衡默认',
  high: 'High · 深度思考',
  xhigh: 'XHigh · 极深推理',
  max: 'Max · 最大算力',
  ultra: 'Ultra · 极限推理',
};

const SERVICE_TIER_LABELS: Record<string, string> = {
  default: 'Default · 标准',
  priority: 'Priority · 优先',
  ultrafast: 'Ultrafast · 极速',
};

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
                label="模型"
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
                    options: [{ value: '', label: '跟随 CLI 默认' }],
                  },
                  {
                    label: '可用模型',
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
                    options: [{ value: CUSTOM_MODEL_SENTINEL, label: '自定义模型 ID…' }],
                  },
                ]}
              />
              {showCustomInput && (
                <Input
                  controlSize="sm"
                  aria-label="自定义模型 ID"
                  value={value.model}
                  onChange={(event) => onChange({ ...value, model: event.target.value })}
                  placeholder="输入模型 ID，如 gemini-4-neon-high"
                  spellCheck={false}
                  disabled={disabled}
                  data-runtime-model=""
                />
              )}
            </>
          ) : (
            <Field label="模型">
              <Input
                value={value.model}
                onChange={(event) => onChange({ ...value, model: event.target.value })}
                placeholder={loadingModels ? '正在读取可用模型…' : '跟随 CLI 默认'}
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
          label="推理强度"
          variant="field"
          value={value.reasoningEffort}
          onValueChange={(next) => onChange({ ...value, reasoningEffort: next })}
          disabled={disabled}
          groups={[
            {
              label: '',
              options: [
                { value: '', label: '跟随默认' },
                ...caps.efforts.map((effort) => ({
                  value: effort,
                  label: EFFORT_LABELS[effort] ?? effort,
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
  const caps = getCliRuntimeCapabilities(cliId);

  return (
    <div className={styles.fieldGrid} data-agent-runtime-fields={cliId}>
      <Select
        label="权限模式"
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
              { value: 'workspace-write', label: 'workspace-write', description: '仅允许修改工作目录内文件' },
              { value: 'full-access', label: 'full-access', description: '允许执行命令与完整读写' },
              { value: 'read-only', label: 'read-only', description: '仅只读分析，不修改文件' },
            ],
          },
        ]}
      />
      {caps.serviceTiers.length > 0 && (
        <Select
          label="服务档位"
          variant="field"
          value={value.serviceTier}
          onValueChange={(next) => onChange({ ...value, serviceTier: next })}
          disabled={disabled}
          groups={[
            {
              label: '',
              options: [
                { value: '', label: '跟随默认' },
                ...caps.serviceTiers.map((tier) => ({
                  value: tier,
                  label: SERVICE_TIER_LABELS[tier] ?? tier,
                })),
              ],
            },
          ]}
        />
      )}
    </div>
  );
}
