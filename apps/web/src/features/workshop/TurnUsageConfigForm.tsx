import { useTranslation } from 'react-i18next';
import { Checkbox } from '../../design-system/ui/Checkbox';
import { Input } from '../../design-system/ui/Input';
import { Select } from '../../design-system/ui/Select';
import { Switch } from '../../design-system/ui/Switch';
import type { Participant } from '../messages/types';
import styles from './WorkshopPage.module.css';

export function TurnUsageConfigForm({
  isEditing,
  name,
  onNameChange,
  config,
  onConfigChange,
  agents,
}: {
  isEditing: boolean;
  name: string;
  onNameChange: (value: string) => void;
  config: Record<string, unknown>;
  onConfigChange: (patch: Record<string, unknown>) => void;
  agents: readonly Participant[];
}) {
  const { t } = useTranslation(['agents', 'common']);

  const scope = config.scope === 'selected_bots' ? 'selected_bots' : 'workspace';
  const selectedBotIds = Array.isArray(config.botIds)
    ? config.botIds.filter((id): id is string => typeof id === 'string')
    : [];
  const triggerVisibility = config.triggerVisibility === 'hover' ? 'hover' : 'always';
  const audience = config.audience === 'admins' ? 'admins' : 'all';
  const showCacheBreakdown = config.showCacheBreakdown !== false;
  const showCost = config.showCost !== false;
  const showLatency = config.showLatency !== false;

  const toggleBotId = (botId: string, checked: boolean) => {
    const next = checked
      ? Array.from(new Set([...selectedBotIds, botId]))
      : selectedBotIds.filter((id) => id !== botId);
    onConfigChange({ botIds: next });
  };

  return (
    <div className={styles.section} data-testid="workshop-turn-usage-form">
      {isEditing && (
        <div className={styles.field}>
          <label className={styles.fieldLabel} htmlFor="ws-tu-name">
            {t('agents:workshop.turnUsage.form.displayName', 'Display name')}
          </label>
          <Input
            id="ws-tu-name"
            value={name}
            onChange={(e) => onNameChange(e.target.value)}
            placeholder={t('agents:workshop.turnUsage.title', 'Turn Usage')}
          />
        </div>
      )}

      <div data-testid="workshop-field-scope">
        <Select
          variant="field"
          id="ws-tu-scope"
          label={t('agents:workshop.turnUsage.form.scopeLabel', 'Applies to')}
          value={scope}
          groups={[
            {
              label: '',
              options: [
                {
                  value: 'workspace',
                  label: t(
                    'agents:workshop.turnUsage.form.scopeWorkspace',
                    'All bots in this workspace (recommended)',
                  ),
                },
                {
                  value: 'selected_bots',
                  label: t(
                    'agents:workshop.turnUsage.form.scopeSelectedBots',
                    'Selected bots only',
                  ),
                },
              ],
            },
          ]}
          onValueChange={(next) => onConfigChange({ scope: next })}
        />
      </div>

      {scope === 'selected_bots' && (
        <div className={styles.field} data-testid="workshop-turn-usage-bot-list">
          <span className={styles.fieldLabel}>
            {t('agents:workshop.turnUsage.form.selectedBotsLabel', 'Enabled bots')}
          </span>
          {agents.length === 0 ? (
            <span className={styles.fieldHint}>
              {t('agents:workshop.turnUsage.form.noBots', 'No active bots in this workspace yet.')}
            </span>
          ) : (
            <div className={styles.deliveryList}>
              {agents.map((bot) => {
                const checked = selectedBotIds.includes(bot.id);
                return (
                  <div key={bot.id} className={styles.deliveryRow}>
                    <div className={styles.deliveryRowTop}>
                      <Checkbox
                        label={bot.name}
                        checked={checked}
                        onCheckedChange={(v) => toggleBotId(bot.id, Boolean(v))}
                      />
                      <span className={styles.deliveryRightMeta}>
                        {bot.status === 'online'
                          ? t('common:status.online', 'Online')
                          : t('common:status.offline', 'Offline')}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      <div data-testid="workshop-field-triggerVisibility">
        <Select
          variant="field"
          id="ws-tu-visibility"
          label={t('agents:workshop.turnUsage.form.displayLabel', 'Chip display')}
          value={triggerVisibility}
          groups={[
            {
              label: '',
              options: [
                {
                  value: 'always',
                  label: t(
                    'agents:workshop.turnUsage.form.displayAlways',
                    'Always visible beneath bot replies',
                  ),
                },
                {
                  value: 'hover',
                  label: t(
                    'agents:workshop.turnUsage.form.displayHover',
                    'Reveal on message hover',
                  ),
                },
              ],
            },
          ]}
          onValueChange={(next) => onConfigChange({ triggerVisibility: next })}
        />
      </div>

      <div data-testid="workshop-field-audience">
        <Select
          variant="field"
          id="ws-tu-audience"
          label={t('agents:workshop.turnUsage.form.audienceLabel', 'Who can view usage')}
          value={audience}
          groups={[
            {
              label: '',
              options: [
                {
                  value: 'all',
                  label: t(
                    'agents:workshop.turnUsage.form.audienceAll',
                    'All workspace members',
                  ),
                },
                {
                  value: 'admins',
                  label: t(
                    'agents:workshop.turnUsage.form.audienceAdmins',
                    'Workspace owners & admins only (enforced by server)',
                  ),
                },
              ],
            },
          ]}
          onValueChange={(next) => onConfigChange({ audience: next })}
        />
      </div>

      <div className={styles.field}>
        <span className={styles.fieldLabel}>
          {t('agents:workshop.turnUsage.form.metricsLabel', 'Breakdown fields')}
        </span>
        <div className={styles.deliveryList}>
          <div className={styles.deliveryRow}>
            <div className={styles.deliveryRowTop}>
              <span>
                {t(
                  'agents:workshop.turnUsage.form.showCacheBreakdown',
                  'Cache hit rate & read/write split',
                )}
              </span>
              <Switch
                checked={showCacheBreakdown}
                onCheckedChange={(checked) => onConfigChange({ showCacheBreakdown: checked })}
                aria-label={t(
                  'agents:workshop.turnUsage.form.showCacheBreakdown',
                  'Cache hit rate & read/write split',
                )}
              />
            </div>
          </div>
          <div className={styles.deliveryRow}>
            <div className={styles.deliveryRowTop}>
              <span>
                {t(
                  'agents:workshop.turnUsage.form.showLatency',
                  'Turn duration & output speed (tok/s)',
                )}
              </span>
              <Switch
                checked={showLatency}
                onCheckedChange={(checked) => onConfigChange({ showLatency: checked })}
                aria-label={t(
                  'agents:workshop.turnUsage.form.showLatency',
                  'Turn duration & output speed (tok/s)',
                )}
              />
            </div>
          </div>
          <div className={styles.deliveryRow}>
            <div className={styles.deliveryRowTop}>
              <span>
                {t(
                  'agents:workshop.turnUsage.form.showCost',
                  'Estimated cost (when reported by runtime)',
                )}
              </span>
              <Switch
                checked={showCost}
                onCheckedChange={(checked) => onConfigChange({ showCost: checked })}
                aria-label={t(
                  'agents:workshop.turnUsage.form.showCost',
                  'Estimated cost (when reported by runtime)',
                )}
              />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
