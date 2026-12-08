import type { ReactNode } from 'react';
import { i18n } from '../i18n';
import { Sentry } from './sentry';

export interface TelemetryErrorBoundaryProps {
  children: ReactNode;
}

function TelemetryErrorFallback({ resetError }: { resetError: () => void }) {
  const title = i18n.t('common:telemetry.errorBoundaryTitle', 'Something went wrong');
  const actionLabel = i18n.t('common:telemetry.errorBoundaryAction', 'Reload');

  const handleReload = () => {
    resetError();
    if (typeof window !== 'undefined') {
      window.location.reload();
    }
  };

  return (
    <div
      role="alert"
      style={{
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        gap: '12px',
        minHeight: '100vh',
        padding: '24px',
        textAlign: 'center',
      }}
    >
      <p style={{ margin: 0, fontSize: '15px', fontWeight: 500 }}>{title}</p>
      <button
        type="button"
        onClick={handleReload}
        style={{
          padding: '8px 16px',
          borderRadius: '8px',
          border: '1px solid currentColor',
          background: 'transparent',
          cursor: 'pointer',
          fontSize: '14px',
        }}
      >
        {actionLabel}
      </button>
    </div>
  );
}

export function TelemetryErrorBoundary({ children }: TelemetryErrorBoundaryProps) {
  return (
    <Sentry.ErrorBoundary
      fallback={({ resetError }) => <TelemetryErrorFallback resetError={resetError} />}
    >
      {children}
    </Sentry.ErrorBoundary>
  );
}
