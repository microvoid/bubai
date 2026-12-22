import { useTranslation } from 'react-i18next';
import { LockIcon } from '../../design-system/icons';
import { Input } from '../../design-system/ui/Input';
import { Select } from '../../design-system/ui/Select';
import { Switch } from '../../design-system/ui/Switch';
import type { Participant } from '../messages/types';
import type { MaskedSecretSummary } from './types';
import styles from './WorkshopPage.module.css';

export function StaticServeConfigForm({
  isEditing,
  name,
  onNameChange,
  config,
  onConfigChange,
  secrets,
  onSecretChange,
  maskedSecrets,
  botId,
  onBotIdChange,
  agents,
}: {
  isEditing: boolean;
  name: string;
  onNameChange: (value: string) => void;
  config: Record<string, unknown>;
  onConfigChange: (patch: Record<string, unknown>) => void;
  secrets: Record<string, string>;
  onSecretChange: (key: string, value: string) => void;
  maskedSecrets: readonly MaskedSecretSummary[];
  botId: string;
  onBotIdChange: (value: string) => void;
  agents: readonly Participant[];
}) {
  const { t } = useTranslation(['agents', 'common']);

  const selectedBotId =
    typeof config.botId === 'string' && config.botId.trim() ? config.botId.trim() : botId;
  const selectedBot = agents.find((a) => a.id === selectedBotId) ?? null;
  const mode = config.mode === 'upstream_http' ? 'upstream_http' : 'gateway_tunnel';
  const authType =
    config.upstreamAuthType === 'bearer' || config.upstreamAuthType === 'hmac'
      ? config.upstreamAuthType
      : 'none';
  const enableOutMount = config.enableOutMount !== false;
  const enableWorkspaceMount = config.enableWorkspaceMount !== false;
  const accessScope =
    config.accessScope === 'channel' || config.accessScope === 'signed_link'
      ? config.accessScope
      : 'workspace';
  const autoPreviewAttachments = config.autoPreviewAttachments !== false;
  const maxFileSizeMb =
    typeof config.maxFileSizeMb === 'number' && Number.isFinite(config.maxFileSizeMb)
      ? String(config.maxFileSizeMb)
      : '50';
  const directoryListing = Boolean(config.directoryListing);
  const denyGlobs =
    typeof config.denyGlobs === 'string' ? config.denyGlobs : '**/node_modules/**';

  const maskedToken = maskedSecrets.find((s) => s.key === 'upstreamToken');
  const maskedSigningSecret = maskedSecrets.find((s) => s.key === 'upstreamSigningSecret');
  const cliAgentArg = selectedBot?.id || '<bot-id>';

  return (
    <div className={styles.section} data-testid="workshop-static-form">
      {isEditing && (
        <div className={styles.field}>
          <label className={styles.fieldLabel} htmlFor="ws-field-name">
            {t('agents:workshop.staticServe.form.displayName', 'Display name')}
          </label>
          <Input
            id="ws-field-name"
            value={name}
            onChange={(e) => onNameChange(e.target.value)}
            placeholder={t('agents:workshop.staticServe.title', 'Static File Server')}
          />
        </div>
      )}

      {/* 1. Target Bot */}
      <div data-testid="workshop-field-botId">
        <Select
          variant="field"
          id="ws-field-botId"
          label={t('agents:workshop.staticServe.form.targetBot', 'Target Bot')}
          placeholder={t('agents:workshop.staticServe.form.selectBotPlaceholder', 'Select a bot…')}
          value={selectedBotId}
          groups={[
            {
              label: '',
              options: agents.map((a) => ({
                value: a.id,
                label: `${a.name} · ${
                  a.status === 'online'
                    ? t('common:status.online', 'Online')
                    : t('common:status.offline', 'Offline')
                }`,
              })),
            },
          ]}
          onValueChange={(next) => {
            onConfigChange({ botId: next });
            onBotIdChange(next);
          }}
        />
      </div>

      {/* 2. Serving Mode (Progressive disclosure for Upstream HTTP) */}
      <div data-testid="workshop-field-mode">
        <Select
          variant="field"
          id="ws-field-mode"
          label={t('agents:workshop.staticServe.form.servingMode', 'Serving Mode')}
          value={mode}
          groups={[
            {
              label: '',
              options: [
                {
                  value: 'gateway_tunnel',
                  label: t(
                    'agents:workshop.staticServe.modes.gatewayTunnelOption',
                    'Gateway Tunnel (via /ws/bot)',
                  ),
                },
                {
                  value: 'upstream_http',
                  label: t(
                    'agents:workshop.staticServe.modes.upstreamHttpOption',
                    'Upstream HTTP (reverse proxy)',
                  ),
                },
              ],
            },
          ]}
          onValueChange={(next) => onConfigChange({ mode: next })}
        />
      </div>

      {mode === 'upstream_http' && (
        <div className={styles.staticProgressiveGroup} data-testid="workshop-static-upstream-fields">
          <div className={styles.field} data-testid="workshop-field-upstreamBaseUrl">
            <label className={styles.fieldLabel} htmlFor="ws-field-upstreamBaseUrl">
              {t('agents:workshop.staticServe.form.upstreamBaseUrl', 'Upstream Base URL')} *
            </label>
            <Input
              id="ws-field-upstreamBaseUrl"
              value={typeof config.upstreamBaseUrl === 'string' ? config.upstreamBaseUrl : ''}
              onChange={(e) => onConfigChange({ upstreamBaseUrl: e.target.value })}
              placeholder="https://static.example.com/files"
            />
          </div>

          <div data-testid="workshop-field-upstreamAuthType">
            <Select
              variant="field"
              id="ws-field-upstreamAuthType"
              label={t('agents:workshop.staticServe.form.upstreamAuthType', 'Upstream Auth')}
              value={authType}
              groups={[
                {
                  label: '',
                  options: [
                    { value: 'none', label: t('agents:workshop.staticServe.auth.none', 'None') },
                    {
                      value: 'bearer',
                      label: t('agents:workshop.staticServe.auth.bearer', 'Bearer token'),
                    },
                    {
                      value: 'hmac',
                      label: t('agents:workshop.staticServe.auth.hmac', 'HMAC-SHA256'),
                    },
                  ],
                },
              ]}
              onValueChange={(next) => onConfigChange({ upstreamAuthType: next })}
            />
          </div>

          {authType === 'bearer' && (
            <div className={styles.field} data-testid="workshop-field-upstreamToken">
              <label className={styles.fieldLabel} htmlFor="ws-secret-upstreamToken">
                <span>
                  {t('agents:workshop.staticServe.form.upstreamToken', 'Upstream Bearer Token')}
                </span>
                {maskedToken && (
                  <span className={styles.fieldHint}>
                    {t('agents:workshop.staticServe.form.secretSaved', 'Saved: {masked}', {
                      masked: maskedToken.maskedValue,
                    })}
                  </span>
                )}
              </label>
              <Input
                id="ws-secret-upstreamToken"
                type="password"
                value={secrets.upstreamToken ?? ''}
                onChange={(e) => onSecretChange('upstreamToken', e.target.value)}
                placeholder={
                  maskedToken
                    ? t(
                        'agents:workshop.staticServe.form.secretKeepBlank',
                        'Leave blank to keep existing secret',
                      )
                    : 'sk_...'
                }
              />
            </div>
          )}

          {authType === 'hmac' && (
            <div className={styles.field} data-testid="workshop-field-upstreamSigningSecret">
              <label className={styles.fieldLabel} htmlFor="ws-secret-upstreamSigningSecret">
                <span>
                  {t(
                    'agents:workshop.staticServe.form.upstreamSigningSecret',
                    'Upstream HMAC Secret',
                  )}
                </span>
                {maskedSigningSecret && (
                  <span className={styles.fieldHint}>
                    {t('agents:workshop.staticServe.form.secretSaved', 'Saved: {masked}', {
                      masked: maskedSigningSecret.maskedValue,
                    })}
                  </span>
                )}
              </label>
              <Input
                id="ws-secret-upstreamSigningSecret"
                type="password"
                value={secrets.upstreamSigningSecret ?? ''}
                onChange={(e) => onSecretChange('upstreamSigningSecret', e.target.value)}
                placeholder={
                  maskedSigningSecret
                    ? t(
                        'agents:workshop.staticServe.form.secretKeepBlank',
                        'Leave blank to keep existing secret',
                      )
                    : 'whsec_...'
                }
              />
            </div>
          )}
        </div>
      )}

      {/* 3. Exposed Roots (Single hairline-separated switch list, zero nested cards) */}
      <div className={styles.field}>
        <span className={styles.fieldLabel}>
          {t('agents:workshop.staticServe.form.exposedRoots', 'Exposed Roots')}
        </span>
        <div className={styles.staticRootsList} data-testid="workshop-static-roots-list">
          <div className={styles.staticRootRow} data-testid="workshop-field-enableOutMount">
            <div className={styles.staticRootMeta}>
              <span className={styles.staticRootTitle}>
                {t('agents:workshop.staticServe.roots.outTitle', 'Bot Static Dir')}{' '}
                <code className={styles.inlineMono}>/out</code>
              </span>
              <span className={styles.fieldHint}>
                {t(
                  'agents:workshop.staticServe.roots.outHint',
                  'Writable · Isolated folder for generated HTML reports and sites',
                )}
              </span>
            </div>
            <Switch
              aria-label={t('agents:workshop.staticServe.roots.outAria', 'Enable /out mount')}
              checked={enableOutMount}
              onCheckedChange={(checked) => onConfigChange({ enableOutMount: checked })}
            />
          </div>

          <div className={styles.staticRootRow} data-testid="workshop-field-enableWorkspaceMount">
            <div className={styles.staticRootMeta}>
              <span className={styles.staticRootTitle}>
                {t('agents:workshop.staticServe.roots.workspaceTitle', 'Working Directory')}{' '}
                <code className={styles.inlineMono}>/workspace</code>
              </span>
              {selectedBot?.workingDir && (
                <span className={styles.staticRootPath} title={selectedBot.workingDir}>
                  {selectedBot.workingDir}
                </span>
              )}
              <span className={styles.fieldHint}>
                {t(
                  'agents:workshop.staticServe.roots.workspaceHint',
                  'Read-only · Automatically blocks .env, .git, and private keys',
                )}
              </span>
            </div>
            <Switch
              aria-label={t(
                'agents:workshop.staticServe.roots.workspaceAria',
                'Enable /workspace mount',
              )}
              checked={enableWorkspaceMount}
              onCheckedChange={(checked) => onConfigChange({ enableWorkspaceMount: checked })}
            />
          </div>
        </div>
        <span className={styles.staticCliHint}>
          {t('agents:workshop.staticServe.roots.cliHintPrefix', 'Add custom roots locally:')}{' '}
          <code className={styles.inlineMono}>
            bub static mount add &lt;dir&gt; --agent {cliAgentArg}
          </code>
        </span>
      </div>

      {/* Collapsed Advanced Settings */}
      <details className={styles.advancedDisclosure} data-testid="workshop-static-advanced">
        <summary className={styles.advancedSummary}>
          {t('agents:workshop.staticServe.form.advancedSummary', 'Advanced settings')}
        </summary>
        <div className={styles.advancedBody}>
          <div data-testid="workshop-field-accessScope">
            <Select
              variant="field"
              id="ws-field-accessScope"
              label={t('agents:workshop.staticServe.form.accessScope', 'Access Scope')}
              value={accessScope}
              groups={[
                {
                  label: '',
                  options: [
                    {
                      value: 'workspace',
                      label: t(
                        'agents:workshop.staticServe.scope.workspace',
                        'Workspace members',
                      ),
                    },
                    {
                      value: 'channel',
                      label: t(
                        'agents:workshop.staticServe.scope.channel',
                        'Channel members only',
                      ),
                    },
                    {
                      value: 'signed_link',
                      label: t(
                        'agents:workshop.staticServe.scope.signedLink',
                        'Signed time-limited links',
                      ),
                    },
                  ],
                },
              ]}
              onValueChange={(next) => onConfigChange({ accessScope: next })}
            />
          </div>

          <div className={styles.staticSwitchHairline} data-testid="workshop-field-autoPreviewAttachments">
            <div className={styles.staticRootMeta}>
              <span className={styles.fieldLabel}>
                {t(
                  'agents:workshop.staticServe.form.autoPreview',
                  'Auto-preview chat attachments',
                )}
              </span>
              <span className={styles.fieldHint}>
                {t(
                  'agents:workshop.staticServe.form.autoPreviewHint',
                  'Attach isolated preview links to eligible files produced during bot turns.',
                )}
              </span>
            </div>
            <Switch
              aria-label={t(
                'agents:workshop.staticServe.form.autoPreview',
                'Auto-preview chat attachments',
              )}
              checked={autoPreviewAttachments}
              onCheckedChange={(checked) =>
                onConfigChange({ autoPreviewAttachments: checked })
              }
            />
          </div>

          <div className={styles.field} data-testid="workshop-field-maxFileSizeMb">
            <label className={styles.fieldLabel} htmlFor="ws-field-maxFileSizeMb">
              {t('agents:workshop.staticServe.form.maxFileSizeMb', 'Max file size (MB)')}
            </label>
            <Input
              id="ws-field-maxFileSizeMb"
              type="number"
              inputMode="numeric"
              min={1}
              max={200}
              step={1}
              value={maxFileSizeMb}
              onChange={(e) => {
                const parsed = Number.parseInt(e.target.value, 10);
                onConfigChange({
                  maxFileSizeMb: Number.isFinite(parsed) ? parsed : undefined,
                });
              }}
            />
          </div>

          <div className={styles.staticSwitchHairline} data-testid="workshop-field-directoryListing">
            <div className={styles.staticRootMeta}>
              <span className={styles.fieldLabel}>
                {t('agents:workshop.staticServe.form.directoryListing', 'Directory listing')}
              </span>
              <span className={styles.fieldHint}>
                {t(
                  'agents:workshop.staticServe.form.directoryListingHint',
                  'Off by default. Folders only open when index.html is present.',
                )}
              </span>
            </div>
            <Switch
              aria-label={t(
                'agents:workshop.staticServe.form.directoryListing',
                'Directory listing',
              )}
              checked={directoryListing}
              onCheckedChange={(checked) => onConfigChange({ directoryListing: checked })}
            />
          </div>

          <div className={styles.field} data-testid="workshop-field-denyGlobs">
            <label className={styles.fieldLabel} htmlFor="ws-field-denyGlobs">
              {t('agents:workshop.staticServe.form.denyGlobs', 'Extra deny globs')}
            </label>
            <Input
              id="ws-field-denyGlobs"
              value={denyGlobs}
              onChange={(e) => onConfigChange({ denyGlobs: e.target.value })}
              placeholder="**/node_modules/**"
            />
          </div>

          <div className={styles.staticBlacklistLock} data-testid="workshop-static-hard-blacklist">
            <LockIcon size={14} aria-hidden="true" className={styles.staticLockIcon} />
            <span>
              {t(
                'agents:workshop.staticServe.form.hardBlacklistNotice',
                'Permanent security lock: .env, .git, .ssh, .aws, *.pem, *.key, and config.json are always blocked and cannot be disabled.',
              )}
            </span>
          </div>
        </div>
      </details>
    </div>
  );
}
