import './design-system/styles/globals.css';
import './shared/styles/tokens.css';
import '@fontsource-variable/inter/wght.css';
import '@fontsource-variable/inter/wght-italic.css';
import '@fontsource/jetbrains-mono/400.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { TooltipProvider } from './design-system/ui/Tooltip';
import { useKeyboardFocusVisibility } from './design-system/useKeyboardFocusVisibility';
import { AuthGate } from './features/auth/AuthGate';
import { hydrateDesktopBearerToken } from './features/auth/auth-client';
import { isTauriDesktop } from './shared/desktop-bridge';
import App from './App';

import { AccountEmailLanding } from './features/auth/AccountEmailForm';

function DesktopTitlebarDragRegion() {
  if (!isTauriDesktop()) return null;
  return (
    <div
      data-tauri-drag-region=""
      aria-hidden="true"
      style={{
        position: 'fixed',
        top: 0,
        left: 0,
        right: 0,
        height: 28,
        zIndex: 9999,
        WebkitAppRegion: 'drag',
      } as React.CSSProperties}
    />
  );
}

function RootApp() {
  useKeyboardFocusVisibility();
  const action = new URLSearchParams(window.location.search).get('account-email');
  if (action === 'verify' || action === 'reset') {
    return (
      <TooltipProvider>
        <DesktopTitlebarDragRegion />
        <AccountEmailLanding action={action} />
      </TooltipProvider>
    );
  }
  return (
    <TooltipProvider>
      <DesktopTitlebarDragRegion />
      <AuthGate>
        <App />
      </AuthGate>
    </TooltipProvider>
  );
}

async function bootstrap() {
  if (isTauriDesktop()) {
    document.documentElement.dataset.desktop = 'true';
    await Promise.race([
      hydrateDesktopBearerToken().catch(() => null),
      new Promise((resolve) => setTimeout(resolve, 1000)),
    ]);
  }
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <RootApp />
    </StrictMode>,
  );
}

void bootstrap();
