import { isTauriDesktop, appNotificationPermission } from '../../shared/desktop-bridge';
import { ServerSettings } from '../auth/ServerSettings';
import { DesktopBotmuxPanel } from '../desktop/DesktopBotmuxPanel';
import { LocalAgentsPanel } from '../desktop/LocalAgentsPanel';
import { DesktopPreferences } from '../desktop/DesktopPreferences';
import { AppearanceControls } from '../appearance/AppearanceControls';
import { useEffect, useState, type RefObject } from 'react';
import { Button } from '../../design-system/ui/Button';
import { Dialog } from '../../design-system/ui/Dialog';
import { Header, InlineHeader } from '../../design-system/ui/Header';
import { PreferenceRow } from '../../design-system/ui/PreferenceRow';
import { SettingsGroup } from '../../design-system/ui/SettingsGroup';
import { SwitchPreferenceRow } from '../../design-system/ui/SwitchPreferenceRow';

const permissionMessages = {
  default: 'Allow notifications in your browser to receive desktop alerts.',
  granted: 'Notifications are allowed in this browser.',
  denied: 'Notifications are blocked. Allow them in your browser’s site settings.',
  unsupported: 'This browser can’t show desktop notifications.',
};

function readPermission(): NotificationPermission | 'unsupported' {
  return typeof Notification === 'undefined' ? 'unsupported' : Notification.permission;
}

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
  const [permission, setPermission] = useState(readPermission);
  const [requesting, setRequesting] = useState(false);
  const [requestFailed, setRequestFailed] = useState(false);

  function checkPermission() {
    if (isTauriDesktop()) {
      void appNotificationPermission().then(value => setPermission(value === 'prompt' ? 'default' : value ?? 'unsupported'))
        .catch(() => { setPermission('unsupported'); setRequestFailed(true); });
    } else setPermission(readPermission());
    setRequestFailed(false);
  }

  useEffect(() => {
    if (!open) return;
    checkPermission();
    window.addEventListener('focus', checkPermission);
    return () => window.removeEventListener('focus', checkPermission);
  }, [open]);

  async function allowNotifications() {
    const current = isTauriDesktop() ? permission : readPermission();
    if (requesting || current !== 'default') {
      setPermission(current);
      return;
    }

    setRequesting(true);
    setRequestFailed(false);
    try {
      if (isTauriDesktop()) {
        const value = await appNotificationPermission(true);
        setPermission(value === 'prompt' ? 'default' : value ?? 'unsupported');
        if (!value) setRequestFailed(true);
      } else setPermission(await Notification.requestPermission());
    } catch {
      if (!isTauriDesktop()) setPermission(readPermission());
      setRequestFailed(true);
    } finally {
      setRequesting(false);
    }
  }

  let status = isTauriDesktop() ? {
    default: '允许 BubAI 通过 macOS 通知中心提醒你。',
    granted: 'BubAI 可以发送通知。实际显示由 macOS 系统设置 → 通知 → BubAI 控制。',
    denied: '通知已关闭，可在 macOS 系统设置 → 通知 → BubAI 中开启。',
    unsupported: '无法读取系统通知权限，请重试。',
  }[permission] : permissionMessages[permission];
  if (requesting) status = 'Waiting for notification permission…';
  else if (requestFailed && permission === 'default') {
    status = 'Could not request permission. Try again.';
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange} title="Settings" finalFocus={triggerRef}>
      <section aria-labelledby="appearance-settings-title">
        <Header id="appearance-settings-title" title="Appearance" />
        <AppearanceControls />
      </section>
      <section aria-labelledby="notification-settings-title" style={{ marginBlockStart: 'var(--space-6)' }}>
        <Header id="notification-settings-title" title="Notifications" />
        <section aria-labelledby="notification-delivery-title">
          <InlineHeader id="notification-delivery-title" title="Delivery" />
          <SettingsGroup>
            <SwitchPreferenceRow
              label="Desktop alerts"
              description="Receive alerts while BubAI is open."
              checked={enabled}
              onCheckedChange={onEnabledChange}
            />
            <PreferenceRow
              title={isTauriDesktop() ? "macOS permission" : "Browser permission"}
              subtitle={<span role="status">{status}</span>}
              trailing={
                permission === 'default' ? (
                  <Button
                    variant="link"
                    size="sm"
                    loading={requesting}
                    onClick={() => void allowNotifications()}
                  >
                    Allow notifications
                  </Button>
                ) : permission !== 'unsupported' ? (
                  <Button variant="link" size="sm" disabled={requesting} onClick={checkPermission}>
                    Check permission
                  </Button>
                ) : null
              }
            />
          </SettingsGroup>
        </section>
      </section>
      {isTauriDesktop() && <>
        <ServerSettings />
        {localAgentsAvailable ? <>
          <LocalAgentsPanel channels={channels} onReplayOnboarding={onReplayOnboarding} />
          <DesktopBotmuxPanel channels={channels} />
        </> : <p role="status" style={{ marginBlockStart: 16 }}>本地 Agent 托管需要登录账号。当前服务器可用于聊天；启用服务器登录后即可管理本地 Agent。</p>}
        <DesktopPreferences />
      </>}
    </Dialog>
  );
}
