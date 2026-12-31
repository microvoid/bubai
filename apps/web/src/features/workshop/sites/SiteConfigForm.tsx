import { useTranslation } from 'react-i18next';
import { normalizeSiteVisibility } from '@bubx/bot-adapters/workshop';
import { Checkbox } from '../../../design-system/ui/Checkbox';
import { Input } from '../../../design-system/ui/Input';
import { Select } from '../../../design-system/ui/Select';
import type { Participant } from '../../messages/types';
import styles from '../WorkshopPage.module.css';

export function SiteConfigForm({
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
  const defaultVisibility = normalizeSiteVisibility(config.defaultVisibility, 'workspace');
  const maxSites = typeof config.maxSites === 'number' ? config.maxSites : 20;
  const maxDbSizeMb = typeof config.maxDbSizeMb === 'number' ? config.maxDbSizeMb : 50;

  const toggleBotId = (botId: string, checked: boolean) => {
    const next = checked
      ? Array.from(new Set([...selectedBotIds, botId]))
      : selectedBotIds.filter((id) => id !== botId);
    onConfigChange({ botIds: next });
  };

  return (
    <div className={styles.section} data-testid="workshop-site-form">
      {isEditing && (
        <div className={styles.field}>
          <label className={styles.fieldLabel} htmlFor="ws-site-name">
            {t('agents:workshop.site.form.displayName', 'Display name')}
          </label>
          <Input
            id="ws-site-name"
            value={name}
            onChange={(e) => onNameChange(e.target.value)}
            placeholder={t('agents:workshop.site.title', 'Site Hosting')}
          />
        </div>
      )}

      <div data-testid="workshop-field-scope">
        <Select
          variant="field"
          id="ws-site-scope"
          label={t('agents:workshop.site.form.scopeLabel', 'Publishing scope')}
          value={scope}
          groups={[
            {
              label: '',
              options: [
                {
                  value: 'workspace',
                  label: t(
                    'agents:workshop.site.form.scopeWorkspace',
                    'All bots in this workspace (recommended)',
                  ),
                },
                {
                  value: 'selected_bots',
                  label: t('agents:workshop.site.form.scopeSelectedBots', 'Selected bots only'),
                },
              ],
            },
          ]}
          onValueChange={(next) => onConfigChange({ scope: next })}
        />
      </div>

      {scope === 'selected_bots' && (
        <div className={styles.field} data-testid="workshop-site-bot-list">
          <span className={styles.fieldLabel}>
            {t('agents:workshop.site.form.selectedBotsLabel', 'Authorized bots')}
          </span>
          {agents.length === 0 ? (
            <span className={styles.fieldHint}>
              {t('agents:workshop.site.form.noBots', 'No active bots in this workspace yet.')}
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

      <div data-testid="workshop-field-defaultVisibility">
        <Select
          variant="field"
          id="ws-site-default-vis"
          label={t('agents:workshop.site.form.defaultVisibilityLabel', 'Default site visibility')}
          value={defaultVisibility}
          groups={[
            {
              label: '',
              options: [
                {
                  value: 'private',
                  label: t('agents:workshop.site.visibility.private', 'Only me'),
                },
                {
                  value: 'workspace',
                  label: t('agents:workshop.site.visibility.workspace', 'Workspace members'),
                },
                {
                  value: 'link',
                  label: t('agents:workshop.site.visibility.link', 'Anyone with link'),
                },
                {
                  value: 'public',
                  label: t('agents:workshop.site.visibility.public', 'Public'),
                },
              ],
            },
          ]}
          onValueChange={(next) => onConfigChange({ defaultVisibility: next })}
        />
      </div>

      <div className={styles.field}>
        <label className={styles.fieldLabel} htmlFor="ws-site-max-sites">
          {t('agents:workshop.site.form.maxSitesLabel', 'Max sites per workspace')}
        </label>
        <Input
          id="ws-site-max-sites"
          type="number"
          min={1}
          max={200}
          value={String(maxSites)}
          onChange={(e) => onConfigChange({ maxSites: Math.max(1, Math.min(200, Number(e.target.value) || 20)) })}
        />
      </div>

      <div className={styles.field}>
        <label className={styles.fieldLabel} htmlFor="ws-site-max-db">
          {t('agents:workshop.site.form.maxDbLabel', 'Max SQLite database size (MiB)')}
        </label>
        <Input
          id="ws-site-max-db"
          type="number"
          min={1}
          max={200}
          value={String(maxDbSizeMb)}
          onChange={(e) => onConfigChange({ maxDbSizeMb: Math.max(1, Math.min(200, Number(e.target.value) || 50)) })}
        />
      </div>
    </div>
  );
}
