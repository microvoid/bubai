import * as React from 'react';
import {
  WorkspaceQuotaError,
  parseWorkspaceQuotaErrorPayload,
  type AgentSchedule,
  type AgentScheduleRun,
} from '@bubai/chat-client';
import { translate } from '../../shared/i18n';
import type { ScheduleSubmitPayload } from './ScheduleEditorDialog';

export interface UseSchedulesOptions {
  listUrl: string;
  apiBaseUrl: string;
  apiFetch: typeof fetch;
  refreshSignal?: number;
  onSchedulesChange?: (schedules: AgentSchedule[]) => void;
}

async function parseResponseError(res: Response): Promise<Error> {
  try {
    const body = (await res.json()) as {
      message?: string | string[];
      error?: string;
      code?: string;
    };
    if (res.status === 402 || body.code === 'WORKSPACE_QUOTA_EXCEEDED') {
      const quota = parseWorkspaceQuotaErrorPayload(body);
      if (quota) {
        return new WorkspaceQuotaError(quota);
      }
    }
    if (Array.isArray(body.message) && body.message.length > 0) {
      return new Error(body.message.join('; '));
    }
    if (typeof body.message === 'string' && body.message.trim()) {
      return new Error(body.message.trim());
    }
    if (typeof body.error === 'string' && body.error.trim()) {
      return new Error(body.error.trim());
    }
  } catch {
    // ignore non-JSON body
  }
  return new Error(`HTTP ${res.status}`);
}

export function useSchedules({
  listUrl,
  apiBaseUrl,
  apiFetch,
  refreshSignal = 0,
  onSchedulesChange,
}: UseSchedulesOptions) {
  const [schedules, setSchedules] = React.useState<AgentSchedule[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const onSchedulesChangeRef = React.useRef(onSchedulesChange);
  onSchedulesChangeRef.current = onSchedulesChange;

  const commitSchedules = React.useCallback(
    (updater: AgentSchedule[] | ((prev: AgentSchedule[]) => AgentSchedule[])) => {
      setSchedules((prev) => {
        const next = typeof updater === 'function' ? updater(prev) : updater;
        onSchedulesChangeRef.current?.(next);
        return next;
      });
    },
    [],
  );

  const load = React.useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await apiFetch(listUrl);
      if (!res.ok) throw await parseResponseError(res);
      const data = (await res.json()) as { schedules?: AgentSchedule[] };
      commitSchedules(data.schedules ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : translate('agents:schedule.loadFailed', 'Failed to load schedules'));
    } finally {
      setLoading(false);
    }
  }, [apiFetch, commitSchedules, listUrl]);

  React.useEffect(() => {
    void load();
  }, [load, refreshSignal]);

  const toggleSchedule = React.useCallback(
    async (schedule: AgentSchedule, enabled: boolean) => {
      const res = await apiFetch(`${apiBaseUrl}/api/schedules/${encodeURIComponent(schedule.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled }),
      });
      if (!res.ok) throw await parseResponseError(res);
      const data = (await res.json()) as { schedule: AgentSchedule };
      commitSchedules((prev) => prev.map((s) => (s.id === schedule.id ? data.schedule : s)));
    },
    [apiBaseUrl, apiFetch, commitSchedules],
  );

  const runScheduleNow = React.useCallback(
    async (schedule: AgentSchedule) => {
      const res = await apiFetch(`${apiBaseUrl}/api/schedules/${encodeURIComponent(schedule.id)}/run`, {
        method: 'POST',
      });
      if (!res.ok) throw await parseResponseError(res);
      await load();
    },
    [apiBaseUrl, apiFetch, load],
  );

  const deleteSchedule = React.useCallback(
    async (schedule: AgentSchedule) => {
      const res = await apiFetch(`${apiBaseUrl}/api/schedules/${encodeURIComponent(schedule.id)}`, {
        method: 'DELETE',
      });
      if (!res.ok) throw await parseResponseError(res);
      commitSchedules((prev) => prev.filter((s) => s.id !== schedule.id));
    },
    [apiBaseUrl, apiFetch, commitSchedules],
  );

  const loadRuns = React.useCallback(
    async (scheduleId: string): Promise<AgentScheduleRun[]> => {
      const res = await apiFetch(`${apiBaseUrl}/api/schedules/${encodeURIComponent(scheduleId)}/runs?limit=20`);
      if (!res.ok) throw await parseResponseError(res);
      const data = (await res.json()) as { runs?: AgentScheduleRun[] };
      return data.runs ?? [];
    },
    [apiBaseUrl, apiFetch],
  );

  const saveSchedule = React.useCallback(
    async (payload: ScheduleSubmitPayload) => {
      const url = payload.id
        ? `${apiBaseUrl}/api/schedules/${encodeURIComponent(payload.id)}`
        : `${apiBaseUrl}/api/channels/${encodeURIComponent(payload.channelId)}/schedules`;
      const res = await apiFetch(url, {
        method: payload.id ? 'PATCH' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!res.ok) throw await parseResponseError(res);
      await load();
    },
    [apiBaseUrl, apiFetch, load],
  );

  return {
    schedules,
    loading,
    error,
    reload: load,
    toggleSchedule,
    runScheduleNow,
    deleteSchedule,
    loadRuns,
    saveSchedule,
  };
}
