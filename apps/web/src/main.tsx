import './design-system/styles/globals.css';
import './shared/styles/tokens.css';
import '@fontsource-variable/inter/wght.css';
import '@fontsource-variable/inter/wght-italic.css';
import '@fontsource/jetbrains-mono/400.css';
import { StrictMode, Suspense, lazy } from 'react';
import { createRoot } from 'react-dom/client';
import { ToastProvider } from './design-system/ui/Toast';
import { TooltipProvider } from './design-system/ui/Tooltip';
import { useKeyboardFocusVisibility } from './design-system/useKeyboardFocusVisibility';
import { AuthGate } from './features/auth/AuthGate';
import { hydrateDesktopBearerToken } from './features/auth/auth-client';
import { isHomePathname, isLoginPathname } from './features/home/home-route';
import { isTauriDesktop } from './shared/desktop-bridge';
import { I18nProvider } from './shared/i18n';
import { initWebTelemetry, TelemetryErrorBoundary } from './shared/telemetry';

const loadApp = () => import('./App');
const App = lazy(loadApp);

const AccountEmailLanding = lazy(() =>
  import('./features/auth/AccountEmailForm').then((mod) => ({
    default: mod.AccountEmailLanding,
  })),
);

function shouldPreloadWorkspaceApp(): boolean {
  if (typeof window === 'undefined') return false;
  const action = new URLSearchParams(window.location.search).get('account-email');
  if (action === 'verify' || action === 'reset') return false;
  const pathname = window.location.pathname;
  if (isTauriDesktop()) return true;
  if (isHomePathname(pathname) || isLoginPathname(pathname)) return false;
  if (/^\/invite\/[^/?#]+/.test(pathname) || /^\/device\/?$/.test(pathname)) return false;
  return true;
}

function RootApp() {
  useKeyboardFocusVisibility();
  const action = new URLSearchParams(window.location.search).get('account-email');
  return (
    <TooltipProvider>
      <ToastProvider>
        {isTauriDesktop() && <div className="desktop-titlebar-fallback" data-tauri-drag-region="" aria-hidden="true" />}
        {action === 'verify' || action === 'reset' ? (
          <Suspense fallback={null}>
            <AccountEmailLanding action={action} />
          </Suspense>
        ) : (
          <AuthGate>
            <Suspense fallback={null}>
              <App />
            </Suspense>
          </AuthGate>
        )}
      </ToastProvider>
    </TooltipProvider>
  );
}

async function bootstrap() {
  initWebTelemetry();
  if (shouldPreloadWorkspaceApp()) {
    void loadApp();
  }
  if (isTauriDesktop()) {
    document.documentElement.dataset.desktop = 'true';
    await Promise.race([
      hydrateDesktopBearerToken().catch(() => null),
      new Promise((resolve) => setTimeout(resolve, 1000)),
    ]);
  }
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <I18nProvider>
        <TelemetryErrorBoundary>
          <RootApp />
        </TelemetryErrorBoundary>
      </I18nProvider>
    </StrictMode>,
  );
}

void bootstrap();
