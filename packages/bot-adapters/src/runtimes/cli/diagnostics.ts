import { normalizeProgressSnapshot, type AgentProgressStep } from '../../core/progress/index.js';
import type { CliDiagnosticEvent, CliProgress } from './types.js';

export interface DiagnosticReporter {
  record(input: {
    code: string;
    label: string;
    detail?: string;
    status?: 'failed' | 'done' | 'running';
    method?: string;
  }): void;
}

export function createDiagnosticReporter(
  steps: Map<string, AgentProgressStep>,
  progress: CliProgress,
  onDiagnostic?: (event: CliDiagnosticEvent) => void,
): DiagnosticReporter {
  let seq = 0;
  return {
    record({ code, label, detail, status = 'failed', method }) {
      seq += 1;
      const id = `diag-${code}-${seq}`;
      steps.set(id, {
        id,
        kind: 'tool',
        label,
        status,
        ...(detail ? { detail } : {}),
      });
      const snapshot = normalizeProgressSnapshot({ steps: [...steps.values()], toolCount: steps.size });
      if (snapshot) void Promise.resolve(progress(snapshot)).catch(() => {});
      onDiagnostic?.({
        code,
        level: status === 'failed' ? 'warn' : 'info',
        message: detail ? `${label}: ${detail}` : label,
        ...(method ? { method } : {}),
        timestamp: Date.now(),
      });
    },
  };
}
