import { useEffect, useState, type FormEvent } from 'react';
import { PlugIcon } from '../../design-system/icons';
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
import styles from './DesktopSettings.module.css';

export function DesktopBotmuxPanel({ channels = [] }: { channels?: readonly { id: string; name: string }[] }) {
  const [endpoint, setEndpoint] = useState('http://127.0.0.1:7891');
  const [discoveredEndpoint, setDiscoveredEndpoint] = useState('');
  const [available, setAvailable] = useState<AvailableBotmuxAgent[]>([]);
  const [configured, setConfigured] = useState<DesktopBotmuxAgent[]>([]);
  const [botId, setBotId] = useState('');
  const [channel, setChannel] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState('');

  useEffect(() => {
    let active = true;
    void bridgeListBotmuxAgents('http://127.0.0.1:7891', true)
      .then(result => {
        if (active && result) setConfigured(result.configured);
      })
      .catch(cause => {
        if (active) setError(cause instanceof Error ? cause.message : '无法读取 Botmux 配置');
      });
    return () => {
      active = false;
    };
  }, []);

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
      setError(cause instanceof Error ? cause.message : 'Botmux 操作失败，请重试');
    } finally {
      setBusy(null);
    }
  }

  async function discover() {
    await run('discover', async () => {
      const result = await bridgeListBotmuxAgents(endpoint);
      if (!result) throw new Error('无法连接 Botmux');
      setAvailable(result.available);
      setConfigured(result.configured);
      setDiscoveredEndpoint(endpoint);
      setBotId(result.available[0]?.botId ?? '');
      if (!result.available.length) setNotice('Botmux 中还没有 Agent，请先在 Botmux 中添加。');
    });
  }

  async function connect(event: FormEvent) {
    event.preventDefault();
    await run('connect', async () => {
      if (!botId || endpoint !== discoveredEndpoint) throw new Error('请先读取此地址的 Botmux Agent');
      try {
        const result = await bridgeConnectBotmux({ endpoint, botId, ...(channel ? { channel } : {}) });
        if (!result) throw new Error('连接 Botmux 失败');
        setNotice(`${result.name} 已连接到 BubAI`);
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
          <h2 id="desktop-botmux-title" className={styles.paneTitle}>Botmux</h2>
          <p className={styles.paneDescription}>
            连接本机 Botmux 中已有的 Agent。添加或移除连接会重启本地 Bridge。
          </p>
        </div>
      </div>

      {error && <p role="alert" className={styles.errorBanner}>{error}</p>}
      {notice && <p role="status" className={styles.noticeBanner}>{notice}</p>}

      <div className={styles.formCard}>
        <div className={styles.form}>
          <div className={styles.inlineFieldRow}>
            <div className={styles.inlineFieldGrow}>
              <Field label="本机 Botmux 地址">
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
              读取 Agent
            </Button>
          </div>

          {available.length > 0 && (
            <form className={styles.form} onSubmit={event => void connect(event)}>
              <Select
                label="Botmux Agent"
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
                  {selected.cwd || '由 Botmux 管理工作目录'} · {selected.online ? 'Botmux 在线' : 'Botmux 当前未在线'}
                </p>
              )}
              {channels.length ? (
                <Select
                  label="Botmux 绑定频道"
                  variant="field"
                  value={channel}
                  onValueChange={setChannel}
                  disabled={!!busy}
                  groups={[{
                    label: '',
                    options: [
                      { value: '', label: '不绑定频道' },
                      ...channels.map(item => ({ value: item.id, label: `#${item.name}` })),
                    ],
                  }]}
                />
              ) : (
                <Field label="Botmux 绑定频道 ID（可选）">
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
                  {busy === 'connect' ? '正在等待上线…' : '连接到 BubAI'}
                </Button>
              </div>
            </form>
          )}
        </div>
      </div>

      <div className={styles.section}>
        <div className={styles.groupHeader}>
          <h3 className={styles.groupTitle}>
            已配置的 Botmux 连接
            <span className={styles.countBadge}>{configured.length}</span>
          </h3>
        </div>
        {configured.length > 0 ? (
          <ul className={styles.cardList} aria-label="已配置的 Botmux 连接">
            {configured.map(agent => {
              const channelName = agent.channel
                ? channels.find(c => c.id === agent.channel)?.name ?? agent.channel
                : null;
              return (
                <li key={agent.id} className={styles.agentRow}>
                  <div className={styles.agentIdentity}>
                    <div className={styles.agentIconWell} aria-hidden="true">
                      <PlugIcon size={16} />
                    </div>
                    <div className={styles.agentMain}>
                      <div className={styles.agentTitleRow}>
                        <span className={styles.agentName}>{agent.name}</span>
                        {channelName && <span className={styles.tag}>#{channelName}</span>}
                      </div>
                      <p className={styles.agentPath} title={`${agent.endpoint} · ${agent.cwd || 'Botmux 工作目录'}`}>
                        {agent.endpoint} · {agent.cwd || 'Botmux 工作目录'}
                      </p>
                    </div>
                  </div>
                  <div className={styles.agentActions}>
                    <Button
                      variant="destructive"
                      size="xs"
                      loading={busy === agent.id}
                      disabled={!!busy}
                      aria-label={`断开 Botmux ${agent.name}`}
                      onClick={() =>
                        void run(agent.id, async () => {
                          if (!(await bridgeRemoveBotmux(agent.id))) {
                            throw new Error('未能移除连接，请重试');
                          }
                          await refreshConfigured();
                          setNotice('已移除连接，Botmux 中的 Agent 保留。');
                        })
                      }
                    >
                      断开连接
                    </Button>
                  </div>
                </li>
              );
            })}
          </ul>
        ) : (
          <div className={styles.cardList}>
            <div className={styles.emptyRow}>暂无已连接的 Botmux Agent。</div>
          </div>
        )}
      </div>
    </section>
  );
}
