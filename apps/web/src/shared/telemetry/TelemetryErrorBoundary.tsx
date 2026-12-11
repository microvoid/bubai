import { Component, type ErrorInfo, type ReactNode } from 'react';
import { i18n } from '../i18n';
import { captureTelemetryException } from './index';

export interface TelemetryErrorBoundaryProps {
  children: ReactNode;
}

interface TelemetryErrorBoundaryState {
  hasError: boolean;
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

export class TelemetryErrorBoundary extends Component<
  TelemetryErrorBoundaryProps,
  TelemetryErrorBoundaryState
> {
  state: TelemetryErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): TelemetryErrorBoundaryState {
    return { hasError: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    captureTelemetryException(error, {
      ...(info.componentStack ? { componentStack: info.componentStack } : {}),
    });
  }

  private resetError = (): void => {
    this.setState({ hasError: false });
  };

  render(): ReactNode {
    if (this.state.hasError) {
      return <TelemetryErrorFallback resetError={this.resetError} />;
    }
    return this.props.children;
  }
}
