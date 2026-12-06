import { useEffect, useState, type ReactNode, type RefObject } from 'react';
import {
  BellIcon,
  GlobeIcon,
  MonitorIcon,
  PaletteIcon,
  PlugIcon,
  RobotIcon,
} from '../../design-system/icons';
import { Button } from '../../design-system/ui/Button';
import { Dialog } from '../../design-system/ui/Dialog';
import { InlineHeader } from '../../design-system/ui/Header';
import { PreferenceRow } from '../../design-system/ui/PreferenceRow';
import { SettingsGroup } from '../../design-system/ui/SettingsGroup';
import { SwitchPreferenceRow } from '../../design-system/ui/SwitchPreferenceRow';
import { appNotificationPermission, isTauriDesktop } from '../../shared/desktop-bridge';
import { AppearanceControls } from '../appearance/AppearanceControls';
import { ServerSettings } from '../auth/ServerSettings';
import { DesktopBotmuxPanel } from '../desktop/DesktopBotmuxPanel';
import { DesktopPreferences } from '../desktop/DesktopPreferences';
import { LocalAgentsPanel } from '../desktop/LocalAgentsPanel';
import styles from './SettingsDialog.module.css';

const permissionMessages = {
  default: 'Allow notifications in your browser to receive desktop alerts.',
  granted: 'Notifications are allowed in this browser.',
  denied: 'Notifications are blocked. Allow them in your browser’s site settings.',
  unsupported: 'This browser can’t show desktop notifications.',
};

function readPermission(): NotificationPermission | 'unsupported' {
  return typeof Notification === 'undefined' ? 'unsupported' : Notification.permission;
}

type SettingsSectionId = 'appearance' | 'notifications' | 'agents' | 'botmux' | 'server' | 'desktop';

interface SettingsSectionItem {
  id: SettingsSectionId;
  label: string;
  icon: ReactNode;
  desktopOnly?: boolean;
}

const SECTIONS: readonly SettingsSectionItem[] = [
  { id: 'appearance', label: '外观', icon: <PaletteIcon size={16} className={styles.navIcon} aria-hidden="true" /> },
  { id: 'notifications', label: '通知', icon: <BellIcon size={16} className={styles.navIcon} aria-hidden="true" /> },
  { id: 'agents', label: '本地 Agent', icon: <RobotIcon size={16} className={styles.navIcon} aria-hidden="true" />, desktopOnly: true },
  { id: 'botmux', label: 'Botmux', icon: <PlugIcon size={16} className={styles.navIcon} aria-hidden="true" />, desktopOnly: true },
  { id: 'server', label: '服务器', icon: <GlobeIcon size={16} className={styles.navIcon} aria-hidden="true" />, desktopOnly: true },
  { id: 'desktop', label: '桌面与更新', icon: <MonitorIcon size={16} className={styles.navIcon} aria-hidden="true" />, desktopOnly: true },
];

export function NotificationSettingsDialog({
  open,
  onOpenChange,
  triggerRef,
  enabled,
  onEnabledChange,
  channels,
  localAgentsAvailable = false,
  onReplayOnboarding,
}: {
  localAgentsAvailable?: boolean;
  channels?: readonly { id: string; name: string }[];
  onReplayOnboarding?: () => void;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  triggerRef: RefObject<HTMLButtonElement | null>;
  enabled: boolean;
  onEnabledChange: (enabled: boolean) => void;
}) {
  const desktop = isTauriDesktop();
  const [activeSection, setActiveSection] = useState<SettingsSectionId>(desktop ? 'agents' : 'appearance');
  const [permission, setPermission] = useState(readPermission);
  const [requesting, setRequesting] = useState(false);
  const [requestFailed, setRequestFailed] = useState(false);

  const visibleSections = SECTIONS.filter(section => !section.desktopOnly || desktop);
  const resolvedSection = visibleSections.some(section => section.id === activeSection)
    ? activeSection
    : visibleSections[0].id;

  function checkPermission() {
    if (desktop) {
      void appNotificationPermission()
        .then(value => setPermission(value === 'prompt' ? 'default' : value ?? 'unsupported'))
        .catch(() => {
          setPermission('unsupported');
          setRequestFailed(true);
        });
    } else {
      setPermission(readPermission());
    }
    setRequestFailed(false);
  }

  useEffect(() => {
    if (!open) return;
    checkPermission();
    window.addEventListener('focus', checkPermission);
    return () => window.removeEventListener('focus', checkPermission);
  }, [open]);

  async function allowNotifications() {
    const current = desktop ? permission : readPermission();
    if (requesting || current !== 'default') {
      setPermission(current);
      return;
    }

    setRequesting(true);
    setRequestFailed(false);
    try {
      if (desktop) {
        const value = await appNotificationPermission(true);
        setPermission(value === 'prompt' ? 'default' : value ?? 'unsupported');
        if (!value) setRequestFailed(true);
      } else {
        setPermission(await Notification.requestPermission());
      }
    } catch {
      if (!desktop) setPermission(readPermission());
      setRequestFailed(true);
    } finally {
      setRequesting(false);
    }
  }

  let status = desktop
    ? {
        default: '允许 BubAI 通过 macOS 通知中心提醒你。',
        granted: 'BubAI 可以发送通知。实际显示由 macOS 系统设置 → 通知 → BubAI 控制。',
        denied: '通知已关闭，可在 macOS 系统设置 → 通知 → BubAI 中开启。',
        unsupported: '无法读取系统通知权限，请重试。',
      }[permission]
    : permissionMessages[permission];
  if (requesting) status = 'Waiting for notification permission…';
  else if (requestFailed && permission === 'default') {
    status = 'Could not request permission. Try again.';
  }

  const generalSections = visibleSections.filter(s => !s.desktopOnly);
  const desktopSections = visibleSections.filter(s => s.desktopOnly);

  const navigationContent = (
    <div className={styles.navList} role="list">
      {generalSections.map(section => (
        <button
          key={section.id}
          type="button"
          className={styles.navButton}
          data-settings-tab={section.id}
          aria-current={resolvedSection === section.id ? 'page' : undefined}
          onClick={() => setActiveSection(section.id)}
        >
          {section.icon}
          <span>{section.label}</span>
        </button>
      ))}
      {desktopSections.length > 0 && <div className={styles.navDivider} role="separator" />}
      {desktopSections.map(section => (
        <button
          key={section.id}
          type="button"
          className={styles.navButton}
          data-settings-tab={section.id}
          aria-current={resolvedSection === section.id ? 'page' : undefined}
          onClick={() => setActiveSection(section.id)}
        >
          {section.icon}
          <span>{section.label}</span>
        </button>
      ))}
    </div>
  );

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="Settings"
      height="stable-tall"
      finalFocus={triggerRef}
      navigation={{ label: 'Settings sections', content: navigationContent }}
    >
      {resolvedSection === 'appearance' && (
        <section className={styles.pane} aria-labelledby="appearance-settings-title">
          <div className={styles.paneHeader}>
            <h2 id="appearance-settings-title" className={styles.paneTitle}>外观</h2>
            <p className={styles.paneDescription}>切换深浅主题、强调色和界面对比度。</p>
          </div>
          <AppearanceControls />
        </section>
      )}

      {resolvedSection === 'notifications' && (
        <section className={styles.pane} aria-labelledby="notification-settings-title">
          <div className={styles.paneHeader}>
            <h2 id="notification-settings-title" className={styles.paneTitle}>通知</h2>
            <p className={styles.paneDescription}>管理桌面消息提醒与系统通知权限。</p>
          </div>
          <section aria-labelledby="notification-delivery-title">
            <InlineHeader id="notification-delivery-title" title="提醒方式" />
            <SettingsGroup>
              <SwitchPreferenceRow
                label="桌面消息提醒"
                description="在 BubAI 打开期间接收新消息和 Agent 提醒。"
                checked={enabled}
                onCheckedChange={onEnabledChange}
              />
              <PreferenceRow
                title={desktop ? 'macOS 通知权限' : '浏览器通知权限'}
                subtitle={<span role="status">{status}</span>}
                trailing={
                  permission === 'default' ? (
                    <Button
                      variant="link"
                      size="sm"
                      loading={requesting}
                      onClick={() => void allowNotifications()}
                    >
                      允许通知
                    </Button>
                  ) : permission !== 'unsupported' ? (
                    <Button variant="link" size="sm" disabled={requesting} onClick={checkPermission}>
                      重新检查
                    </Button>
                  ) : null
                }
              />
            </SettingsGroup>
          </section>
        </section>
      )}

      {desktop && resolvedSection === 'agents' && (
        localAgentsAvailable ? (
          <LocalAgentsPanel channels={channels} onReplayOnboarding={onReplayOnboarding} />
        ) : (
          <section className={styles.pane} aria-labelledby="local-agents-auth-title">
            <div className={styles.paneHeader}>
              <h2 id="local-agents-auth-title" className={styles.paneTitle}>本地 Agent</h2>
              <p className={styles.paneDescription}>在这台电脑上托管并连接本地 CLI Agent。</p>
            </div>
            <p role="status" className={styles.authNotice}>
              本地 Agent 托管需要登录账号。当前服务器可用于聊天；启用服务器登录后即可管理本地 Agent。
            </p>
          </section>
        )
      )}

      {desktop && resolvedSection === 'botmux' && (
        localAgentsAvailable ? (
          <DesktopBotmuxPanel channels={channels} />
        ) : (
          <section className={styles.pane} aria-labelledby="botmux-auth-title">
            <div className={styles.paneHeader}>
              <h2 id="botmux-auth-title" className={styles.paneTitle}>Botmux</h2>
              <p className={styles.paneDescription}>连接本机 Botmux 中已有的 Agent。</p>
            </div>
            <p role="status" className={styles.authNotice}>
              Botmux 连接需要登录账号，请先登录后再管理。
            </p>
          </section>
        )
      )}

      {desktop && resolvedSection === 'server' && <ServerSettings collapsible={false} />}

      {desktop && resolvedSection === 'desktop' && <DesktopPreferences />}
    </Dialog>
  );
}
