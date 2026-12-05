import { Field } from '../../design-system/ui/Field';
import { Input } from '../../design-system/ui/Input';
import { Select } from '../../design-system/ui/Select';
import { getCliRuntimeCapabilities, type CliRuntimeDraft } from './cli-runtime-options';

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
    <div
      style={{
        display: 'grid',
        gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
        gap: '10px 12px',
      }}
      data-agent-runtime-fields={cliId}
    >
      {caps.supportsModel && (
        <Field label="模型">
          <Input
            controlSize="sm"
            value={value.model}
            onChange={(event) => onChange({ ...value, model: event.target.value })}
            placeholder="跟随 CLI 默认"
            spellCheck={false}
            disabled={disabled}
            data-runtime-model=""
          />
        </Field>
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
                ...caps.efforts.map((effort) => ({ value: effort, label: effort })),
              ],
            },
          ]}
        />
      )}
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
                ...caps.serviceTiers.map((tier) => ({ value: tier, label: tier })),
              ],
            },
          ]}
        />
      )}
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
              { value: 'workspace-write', label: 'workspace-write' },
              { value: 'full-access', label: 'full-access' },
              { value: 'read-only', label: 'read-only' },
            ],
          },
        ]}
      />
    </div>
  );
}
