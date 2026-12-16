import { useEffect, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { PlugIcon } from '../../design-system/icons';
import { AlertDialog } from '../../design-system/ui/AlertDialog';
import { Button } from '../../design-system/ui/Button';
import { Field } from '../../design-system/ui/Field';
import { Input } from '../../design-system/ui/Input';
import { Select } from '../../design-system/ui/Select';
import {
  bridgeConnectBotmux,
  bridgeListBotmuxAgents,
  bridgeRemoveBotmux,
  type AvailableBotmuxAgent,
  type DesktopBotmuxAgent,
} from '../../shared/desktop-bridge';
import {
  getChannelDisplayTitle,
  type ChannelAutoTitleStatus,
} from '../channel-navigation/channel-display';
import styles from './DesktopSettings.module.css';

export function DesktopBotmuxPanel({
  channels = [],
}: {
  channels?: readonly {
    id: string;
    name: string;
    kind?: string;
    topic?: string;
    autoTitleStatus?: ChannelAutoTitleStatus;
  }[];
}) {
  const { t } = useTranslation(['desktop', 'chat', 'common']);
  const [endpoint, setEndpoint] = useState('http://127.0.0.1:7891');
  const [discoveredEndpoint, setDiscoveredEndpoint] = useState('');
  const [available, setAvailable] = useState<AvailableBotmuxAgent[]>([]);
  const [configured, setConfigured] = useState<DesktopBotmuxAgent[]>([]);
  const [botId, setBotId] = useState('');
  const [channel, setChannel] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const [pendingDisconnect, setPendingDisconnect] = useState<DesktopBotmuxAgent | null>(null);

  useEffect(() => {
    let active = true;
    void bridgeListBotmuxAgents('http://127.0.0.1:7891', true)
      .then(result => {
        if (active && result) setConfigured(result.configured);
      })
      .catch(cause => {
        if (active) {
          setError(
            cause instanceof Error
              ? cause.message
              : t('desktop:botmux.loadFailed', 'Could not load Botmux configuration'),
          );
        }
      });
    return () => {
      active = false;
    };
  }, [t]);

  async function refreshConfigured() {
    const result = await bridgeListBotmuxAgents(endpoint, true);
    if (result) setConfigured(result.configured);
  }

  async function run(action: string, operation: () => Promise<void>) {
    setBusy(action);
    setError(null);
    setNotice('');
    try {
      await operation();
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : t('desktop:botmux.actionFailed', 'Botmux operation failed. Please try again.'),
      );
    } finally {
      setBusy(null);
    }
  }

  async function discover() {
    await run('discover', async () => {
      const result = await bridgeListBotmuxAgents(endpoint);
      if (!result) {
        throw new Error(t('desktop:botmux.connectUnreachable', 'Could not connect to Botmux'));
      }
      setAvailable(result.available);
      setConfigured(result.configured);
      setDiscoveredEndpoint(endpoint);
      setBotId(result.available[0]?.botId ?? '');
      if (!result.available.length) {
        setNotice(
          t(
            'desktop:botmux.noAgentsFound',
            'No agents found in Botmux yet. Please add one in Botmux first.',
          ),
        );
      }
    });
  }

  async function connect(event: FormEvent) {
    event.preventDefault();
    await run('connect', async () => {
      if (!botId || endpoint !== discoveredEndpoint) {
        throw new Error(
          t('desktop:botmux.discoverFirst', 'Please fetch Botmux agents from this address first'),
        );
      }
      try {
        const result = await bridgeConnectBotmux({ endpoint, botId, ...(channel ? { channel } : {}) });
        if (!result) {
          throw new Error(t('desktop:botmux.connectFailed', 'Failed to connect to Botmux'));
        }
        setNotice(
          t('desktop:botmux.connectedNotice', '{name} connected to BubAI', { name: result.name }),
        );
      } finally {
        await refreshConfigured();
      }
    });
  }

  const selected = available.find(agent => agent.botId === botId);

  return (
    <section className={styles.pane} aria-labelledby="desktop-botmux-title" data-desktop-botmux-panel="">
      <div className={styles.paneHeader}>
        <div className={styles.paneHeadingGroup}>
          <h2 id="desktop-botmux-title" className={styles.paneTitle}>
            {t('desktop:botmux.title', 'Botmux')}
          </h2>
          <p className={styles.paneDescription}>
            {t(
              'desktop:botmux.description',
              'Connect existing agents from local Botmux. Adding or removing a connection restarts the local bridge.',
            )}
          </p>
        </div>
      </div>

      {error && <p role="alert" className={styles.errorBanner}>{error}</p>}
      {notice && <p role="status" className={styles.noticeBanner}>{notice}</p>}

      <div className={styles.formCard}>
        <div className={styles.form}>
          <div className={styles.inlineFieldRow}>
            <div className={styles.inlineFieldGrow}>
              <Field label={t('desktop:botmux.endpointLabel', 'Local Botmux Address')}>
                <Input
                  value={endpoint}
                  onChange={event => {
                    setEndpoint(event.target.value);
                    setBotId('');
                  }}
                  disabled={!!busy}
                  placeholder="http://127.0.0.1:7891"
                  spellCheck={false}
                  data-desktop-botmux-endpoint=""
                />
              </Field>
            </div>
            <Button
              variant="subtle"
              size="sm"
              loading={busy === 'discover'}
              disabled={!!busy}
              data-desktop-botmux-action="discover"
              onClick={() => void discover()}
            >
              {t('desktop:botmux.discoverAction', 'Fetch Agents')}
            </Button>
          </div>

          {available.length > 0 && (
            <form className={styles.form} onSubmit={event => void connect(event)}>
              <Select
                label={t('desktop:botmux.agentLabel', 'Botmux Agent')}
                variant="field"
                value={botId}
                onValueChange={setBotId}
                disabled={!!busy || endpoint !== discoveredEndpoint}
                groups={[{
                  label: '',
                  options: available.map(agent => ({
                    value: agent.botId,
                    label: `${agent.name} · ${agent.cli}`,
                  })),
                }]}
              />
              {selected && (
                <p className={styles.agentPath}>
                  {selected.cwd || t('desktop:botmux.managedByBotmux', 'Working directory managed by Botmux')} · {selected.online ? t('desktop:botmux.statusOnline', 'Botmux online') : t('desktop:botmux.statusOffline', 'Botmux currently offline')}
                </p>
              )}
              {channels.length ? (
                <Select
                  label={t('desktop:botmux.bindChannelLabel', 'Botmux Bound Channel')}
                  variant="field"
                  value={channel}
                  onValueChange={setChannel}
                  disabled={!!busy}
                  groups={[{
                    label: '',
                    options: [
                      { value: '', label: t('desktop:botmux.noChannel', 'No bound channel') },
                      ...channels.map(item => ({
                        value: item.id,
                        label: getChannelDisplayTitle(item, t),
                      })),
                    ],
                  }]}
                />
              ) : (
                <Field label={t('desktop:botmux.bindChannelIdLabel', 'Botmux Bound Channel ID (optional)')}>
                  <Input value={channel} onChange={event => setChannel(event.target.value)} disabled={!!busy} />
                </Field>
              )}
              <div className={styles.formActions}>
                <Button
                  type="submit"
                  variant="primary"
                  size="sm"
                  loading={busy === 'connect'}
                  disabled={!!busy || !botId || endpoint !== discoveredEndpoint}
                  data-desktop-botmux-action="connect"
                >
                  {busy === 'connect'
                    ? t('desktop:botmux.connecting', 'Waiting to come online...')
                    : t('desktop:botmux.connectAction', 'Connect to BubAI')}
                </Button>
              </div>
            </form>
          )}
        </div>
      </div>

      <div className={styles.section}>
        <div className={styles.groupHeader}>
          <h3 className={styles.groupTitle}>
            {t('desktop:botmux.configuredTitle', 'Configured Botmux Connections')}
            <span className={styles.countBadge}>{configured.length}</span>
          </h3>
        </div>
        {configured.length > 0 ? (
          <ul
            className={styles.cardList}
            aria-label={t('desktop:botmux.configuredTitle', 'Configured Botmux Connections')}
          >
            {configured.map(agent => {
              const boundChannel = agent.channel
                ? channels.find(c => c.id === agent.channel)
                : undefined;
              const channelTitle = boundChannel
                ? getChannelDisplayTitle(boundChannel, t)
                : agent.channel
                  ? `#${agent.channel}`
                  : null;
              const cwdFallback = t('desktop:botmux.workingDirectoryFallback', 'Botmux working directory');
              return (
                <li key={agent.id} className={styles.agentRow}>
                  <div className={styles.agentIdentity}>
                    <div className={styles.agentIconWell} aria-hidden="true">
                      <PlugIcon size={16} />
                    </div>
                    <div className={styles.agentMain}>
                      <div className={styles.agentTitleRow}>
                        <span className={styles.agentName}>{agent.name}</span>
                        {channelTitle && <span className={styles.tag}>{channelTitle}</span>}
                      </div>
                      <p className={styles.agentPath} title={`${agent.endpoint} · ${agent.cwd || cwdFallback}`}>
                        {agent.endpoint} · {agent.cwd || cwdFallback}
                      </p>
                    </div>
                  </div>
                  <div className={styles.agentActions}>
                    <Button
                      variant="destructive"
                      size="xs"
                      loading={busy === agent.id}
                      disabled={!!busy}
                      data-desktop-botmux-action="disconnect"
                      aria-label={t('desktop:botmux.disconnectAriaLabel', 'Disconnect Botmux {name}', {
                        name: agent.name,
                      })}
                      onClick={() => setPendingDisconnect(agent)}
                    >
                      {t('desktop:botmux.disconnectAction', 'Disconnect')}
                    </Button>
                  </div>
                </li>
              );
            })}
          </ul>
        ) : (
          <div className={styles.cardList}>
            <div className={styles.emptyRow}>
              {t('desktop:botmux.empty', 'No connected Botmux agents yet.')}
            </div>
          </div>
        )}
      </div>

      {pendingDisconnect && (
        <AlertDialog
          title={t('desktop:botmux.disconnectConfirmTitle', 'Disconnect {name}?', {
            name: pendingDisconnect.name,
          })}
          description={t(
            'desktop:botmux.disconnectConfirmDescription',
            'Disconnecting restarts the local Bridge. The original agent in Botmux will be kept.',
          )}
          pending={busy === pendingDisconnect.id}
          onClose={() => setPendingDisconnect(null)}
          actions={
            <>
              <Button
                variant="subtle"
                size="sm"
                disabled={busy === pendingDisconnect.id}
                onClick={() => setPendingDisconnect(null)}
              >
                {t('common:actions.cancel', 'Cancel')}
              </Button>
              <Button
                variant="destructive"
                size="sm"
                loading={busy === pendingDisconnect.id}
                data-desktop-botmux-action="confirm-disconnect"
                onClick={() => {
                  const target = pendingDisconnect;
                  void run(target.id, async () => {
                    if (!(await bridgeRemoveBotmux(target.id))) {
                      throw new Error(
                        t('desktop:botmux.removeFailed', 'Could not remove connection. Please try again.'),
                      );
                    }
                    await refreshConfigured();
                    setPendingDisconnect(null);
                    setNotice(
                      t(
                        'desktop:botmux.removedNotice',
                        'Connection removed. The agent in Botmux was kept.',
                      ),
                    );
                  });
                }}
              >
                {t('desktop:botmux.disconnectAction', 'Disconnect')}
              </Button>
            </>
          }
        />
      )}
    </section>
  );
}
