import { useEffect, useState, type ReactNode, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import {
  BellIcon,
  CrownIcon,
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
import type { ServerLocaleSyncFn } from '../../shared/i18n';
import { AppearanceControls } from '../appearance/AppearanceControls';
import type { ChannelAutoTitleStatus } from '../channel-navigation/channel-display';
import { ServerSettings } from '../auth/ServerSettings';
import { WorkspaceQuotaPanel } from '../auth/WorkspaceQuotaPanel';
import { DesktopBotmuxPanel } from '../desktop/DesktopBotmuxPanel';
import { DesktopPreferences } from '../desktop/DesktopPreferences';
import { LocalAgentsPanel } from '../desktop/LocalAgentsPanel';
import styles from './SettingsDialog.module.css';

function readPermission(): NotificationPermission | 'unsupported' {
  return typeof Notification === 'undefined' ? 'unsupported' : Notification.permission;
}

type SettingsSectionId = 'appearance' | 'notifications' | 'plan' | 'agents' | 'botmux' | 'server' | 'desktop';

interface SettingsSectionItem {
  id: SettingsSectionId;
  labelKey: string;
  defaultLabel: string;
  icon: ReactNode;
  desktopOnly?: boolean;
  requiresOrg?: boolean;
}

const SECTIONS: readonly SettingsSectionItem[] = [
  { id: 'appearance', labelKey: 'settings:tabs.appearance', defaultLabel: 'Appearance', icon: <PaletteIcon size={16} className={styles.navIcon} aria-hidden="true" /> },
  { id: 'notifications', labelKey: 'settings:tabs.notifications', defaultLabel: 'Notifications', icon: <BellIcon size={16} className={styles.navIcon} aria-hidden="true" /> },
  { id: 'plan', labelKey: 'settings:tabs.plan', defaultLabel: 'Plan & Usage', icon: <CrownIcon size={16} className={styles.navIcon} aria-hidden="true" />, requiresOrg: true },
  { id: 'agents', labelKey: 'desktop:localAgents.title', defaultLabel: 'Local Agents', icon: <RobotIcon size={16} className={styles.navIcon} aria-hidden="true" />, desktopOnly: true },
  { id: 'botmux', labelKey: 'settings:tabs.botmux', defaultLabel: 'Botmux', icon: <PlugIcon size={16} className={styles.navIcon} aria-hidden="true" />, desktopOnly: true },
  { id: 'server', labelKey: 'settings:tabs.server', defaultLabel: 'Server', icon: <GlobeIcon size={16} className={styles.navIcon} aria-hidden="true" />, desktopOnly: true },
  { id: 'desktop', labelKey: 'settings:tabs.desktopAndUpdates', defaultLabel: 'Desktop & Updates', icon: <MonitorIcon size={16} className={styles.navIcon} aria-hidden="true" />, desktopOnly: true },
];

export function NotificationSettingsDialog({
  open,
  onOpenChange,
  triggerRef,
  enabled,
  onEnabledChange,
  activeOrgId = null,
  channels,
  localAgentsAvailable = false,
  onReplayOnboarding,
  onSyncLocale,
}: {
  activeOrgId?: string | null;
  localAgentsAvailable?: boolean;
  channels?: readonly {
    id: string;
    name: string;
    kind?: string;
    topic?: string;
    autoTitleStatus?: ChannelAutoTitleStatus;
  }[];
  onReplayOnboarding?: () => void;
  onSyncLocale?: ServerLocaleSyncFn;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  triggerRef: RefObject<HTMLButtonElement | null>;
  enabled: boolean;
  onEnabledChange: (enabled: boolean) => void;
}) {
  const { t } = useTranslation(['settings', 'desktop', 'common']);
  const desktop = isTauriDesktop();
  const [activeSection, setActiveSection] = useState<SettingsSectionId>(desktop ? 'agents' : 'appearance');
  const [planRefreshKey, setPlanRefreshKey] = useState(0);
  const [permission, setPermission] = useState(readPermission);
  const [requesting, setRequesting] = useState(false);
  const [requestFailed, setRequestFailed] = useState(false);

  const visibleSections = SECTIONS.filter(
    section => (!section.desktopOnly || desktop) && (!section.requiresOrg || Boolean(activeOrgId)),
  );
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
    setPlanRefreshKey(k => k + 1);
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

  const permissionMessages = {
    default: t('settings:notifications.browserDefault', 'Allow notifications in your browser to receive desktop alerts.'),
    granted: t('settings:notifications.browserGranted', 'Notifications are allowed in this browser.'),
    denied: t('settings:notifications.browserDenied', 'Notifications are blocked. Allow them in your browser’s site settings.'),
    unsupported: t('settings:notifications.browserUnsupported', 'This browser can’t show desktop notifications.'),
  };

  let status = desktop
    ? {
        default: t('settings:notifications.macosDefault', 'Allow BubAI to notify you via macOS Notification Center.'),
        granted: t('settings:notifications.macosGranted', 'BubAI can send notifications. Delivery is controlled in macOS System Settings → Notifications → BubAI.'),
        denied: t('settings:notifications.macosDenied', 'Notifications are disabled. Enable them in macOS System Settings → Notifications → BubAI.'),
        unsupported: t('settings:notifications.macosUnsupported', 'Unable to read system notification permission, please try again.'),
      }[permission]
    : permissionMessages[permission];
  if (requesting) status = t('settings:notifications.requesting', 'Waiting for notification permission...');
  else if (requestFailed && permission === 'default') {
    status = t('settings:notifications.requestFailed', 'Could not request permission. Try again.');
  }

  const generalSections = visibleSections.filter(s => !s.desktopOnly);
  const desktopSections = visibleSections.filter(s => s.desktopOnly);

  const navigationContent = (
    <div className={styles.navList} data-settings-nav="">
      {generalSections.map(section => {
        const label = t(section.labelKey, section.defaultLabel);
        return (
          <button
            key={section.id}
            type="button"
            className={styles.navButton}
            data-settings-tab={section.id}
            aria-current={resolvedSection === section.id ? 'page' : undefined}
            title={label}
            onClick={() => {
              setActiveSection(section.id);
              if (section.id === 'plan') setPlanRefreshKey(k => k + 1);
            }}
          >
            {section.icon}
            <span>{label}</span>
          </button>
        );
      })}
      {desktopSections.length > 0 && <div className={styles.navDivider} role="separator" />}
      {desktopSections.map(section => {
        const label = t(section.labelKey, section.defaultLabel);
        return (
          <button
            key={section.id}
            type="button"
            className={styles.navButton}
            data-settings-tab={section.id}
            aria-current={resolvedSection === section.id ? 'page' : undefined}
            title={label}
            onClick={() => {
              setActiveSection(section.id);
              if (section.id === 'plan') setPlanRefreshKey(k => k + 1);
            }}
          >
            {section.icon}
            <span>{label}</span>
          </button>
        );
      })}
    </div>
  );

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={t('settings:title')}
      height="stable-tall"
      finalFocus={triggerRef}
      navigation={{ label: t('settings:sectionsAria', 'Settings sections'), content: navigationContent }}
    >
      {resolvedSection === 'appearance' && (
        <section className={styles.pane} aria-labelledby="appearance-settings-title">
          <div className={styles.paneHeader}>
            <h2 id="appearance-settings-title" className={styles.paneTitle}>{t('settings:appearance.title')}</h2>
            <p className={styles.paneDescription}>{t('settings:appearance.description', 'Switch light/dark theme, accent color, and interface contrast.')}</p>
          </div>
          <AppearanceControls onSyncLocale={onSyncLocale} />
        </section>
      )}

      {resolvedSection === 'notifications' && (
        <section className={styles.pane} aria-labelledby="notification-settings-title">
          <div className={styles.paneHeader}>
            <h2 id="notification-settings-title" className={styles.paneTitle}>{t('settings:notifications.title')}</h2>
            <p className={styles.paneDescription}>{t('settings:notifications.description', 'Manage desktop alerts and system notification permissions.')}</p>
          </div>
          <section aria-labelledby="notification-delivery-title">
            <InlineHeader id="notification-delivery-title" title={t('settings:notifications.deliveryTitle', 'Delivery')} />
            <SettingsGroup>
              <SwitchPreferenceRow
                label={t('settings:notifications.desktopAlerts')}
                description={t('settings:notifications.desktopAlertsDescription', 'Receive new message and agent alerts while BubAI is open.')}
                checked={enabled}
                onCheckedChange={onEnabledChange}
              />
              <PreferenceRow
                title={desktop ? t('settings:notifications.macosPermissionTitle', 'macOS notification permission') : t('settings:notifications.browserPermissionTitle', 'Browser notification permission')}
                subtitle={<span role="status">{status}</span>}
                trailing={
                  permission === 'default' ? (
                    <Button
                      variant="link"
                      size="sm"
                      loading={requesting}
                      onClick={() => void allowNotifications()}
                    >
                      {t('settings:notifications.allowAction', 'Allow notifications')}
                    </Button>
                  ) : permission !== 'unsupported' ? (
                    <Button variant="link" size="sm" disabled={requesting} onClick={checkPermission}>
                      {t('settings:notifications.recheckAction', 'Check again')}
                    </Button>
                  ) : null
                }
              />
            </SettingsGroup>
          </section>
        </section>
      )}

      {Boolean(activeOrgId) && resolvedSection === 'plan' && (
        <section className={styles.pane} aria-labelledby="plan-settings-title">
          <div className={styles.paneHeader}>
            <h2 id="plan-settings-title" className={styles.paneTitle}>
              {t('settings:plan.title', 'Plan & Usage')}
            </h2>
            <p className={styles.paneDescription}>
              {t('settings:plan.description', 'View your current workspace plan and live resource usage.')}
            </p>
          </div>
          <WorkspaceQuotaPanel activeOrgId={activeOrgId ?? null} refreshKey={planRefreshKey} />
        </section>
      )}

      {desktop && resolvedSection === 'agents' && (
        localAgentsAvailable ? (
          <LocalAgentsPanel channels={channels} onReplayOnboarding={onReplayOnboarding} />
        ) : (
          <section className={styles.pane} aria-labelledby="local-agents-auth-title">
            <div className={styles.paneHeader}>
              <h2 id="local-agents-auth-title" className={styles.paneTitle}>{t('desktop:localAgents.title', 'Local Agents')}</h2>
              <p className={styles.paneDescription}>{t('desktop:localAgents.authDescription', 'Host and connect local CLI agents on this machine.')}</p>
            </div>
            <p role="status" className={styles.authNotice}>
              {t('desktop:localAgents.authRequiredNotice', 'Hosting local agents requires signing in. You can still chat on the current server; sign in on the server to manage local agents.')}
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
              <h2 id="botmux-auth-title" className={styles.paneTitle}>{t('settings:tabs.botmux', 'Botmux')}</h2>
              <p className={styles.paneDescription}>{t('desktop:botmux.authDescription', 'Connect existing agents from your local Botmux instance.')}</p>
            </div>
            <p role="status" className={styles.authNotice}>
              {t('desktop:botmux.authRequiredNotice', 'Connecting Botmux requires signing in. Please sign in first.')}
            </p>
          </section>
        )
      )}

      {desktop && resolvedSection === 'server' && <ServerSettings collapsible={false} />}

      {desktop && resolvedSection === 'desktop' && <DesktopPreferences />}
    </Dialog>
  );
}
