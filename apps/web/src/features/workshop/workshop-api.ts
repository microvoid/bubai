import { apiFetch } from '../auth/auth-client';
import type {
  IssuedCredentials,
  WorkshopDeliveryLog,
  WorkshopInstallation,
  WorkshopPluginManifest,
  WorkshopTestResult,
} from './types';

async function readJson<T>(res: Response): Promise<T> {
  if (!res.ok) {
    let message = `Request failed (${res.status})`;
    try {
      const data = (await res.json()) as { message?: string | string[]; error?: string };
      if (Array.isArray(data.message)) message = data.message.join(', ');
      else if (typeof data.message === 'string') message = data.message;
      else if (typeof data.error === 'string') message = data.error;
    } catch {
      // Ignore parse error
    }
    throw new Error(message);
  }
  return (await res.json()) as T;
}

export async function fetchWorkshopCatalog(
  serverHttp: string,
): Promise<WorkshopPluginManifest[]> {
  const res = await apiFetch(`${serverHttp}/api/workshop/catalog`);
  const data = await readJson<{ plugins: WorkshopPluginManifest[] }>(res);
  return data.plugins ?? [];
}

export async function importWorkshopPlugin(
  serverHttp: string,
  payload: { manifest: Record<string, unknown>; sourceUrl?: string },
): Promise<WorkshopPluginManifest> {
  const res = await apiFetch(`${serverHttp}/api/workshop/catalog/import`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await readJson<{ ok: boolean; plugin: WorkshopPluginManifest }>(res);
  return data.plugin;
}

export async function fetchWorkshopInstallations(
  serverHttp: string,
): Promise<WorkshopInstallation[]> {
  const res = await apiFetch(`${serverHttp}/api/workshop/installations`);
  const data = await readJson<{ installations: WorkshopInstallation[] }>(res);
  return data.installations ?? [];
}

export async function createWorkshopInstallation(
  serverHttp: string,
  payload: {
    pluginId: string;
    name?: string;
    config: Record<string, unknown>;
    secrets?: Record<string, string>;
    botId?: string;
    endpointUrl?: string;
    transportMode?: 'webhook' | 'gateway_ws' | 'cli' | 'feishu_ws';
  },
): Promise<{ installation: WorkshopInstallation; issuedCredentials?: IssuedCredentials }> {
  const res = await apiFetch(`${serverHttp}/api/workshop/installations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return readJson<{ installation: WorkshopInstallation; issuedCredentials?: IssuedCredentials }>(res);
}

export async function updateWorkshopInstallation(
  serverHttp: string,
  installationId: string,
  payload: {
    name?: string;
    enabled?: boolean;
    config?: Record<string, unknown>;
    secrets?: Record<string, string>;
    endpointUrl?: string | null;
    transportMode?: 'webhook' | 'gateway_ws' | 'cli' | 'feishu_ws';
  },
): Promise<{ installation: WorkshopInstallation }> {
  const res = await apiFetch(
    `${serverHttp}/api/workshop/installations/${encodeURIComponent(installationId)}`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    },
  );
  return readJson<{ installation: WorkshopInstallation }>(res);
}

export async function deleteWorkshopInstallation(
  serverHttp: string,
  installationId: string,
): Promise<void> {
  const res = await apiFetch(
    `${serverHttp}/api/workshop/installations/${encodeURIComponent(installationId)}`,
    { method: 'DELETE' },
  );
  await readJson<{ ok: boolean }>(res);
}

export async function testWorkshopInstallation(
  serverHttp: string,
  installationId: string,
): Promise<WorkshopTestResult> {
  const res = await apiFetch(
    `${serverHttp}/api/workshop/installations/${encodeURIComponent(installationId)}/test`,
    { method: 'POST' },
  );
  return readJson<WorkshopTestResult>(res);
}

export async function rotateWorkshopSecret(
  serverHttp: string,
  installationId: string,
): Promise<{ ok: boolean; signingSecret: string }> {
  const res = await apiFetch(
    `${serverHttp}/api/workshop/installations/${encodeURIComponent(installationId)}/rotate-secret`,
    { method: 'POST' },
  );
  return readJson<{ ok: boolean; signingSecret: string }>(res);
}

export async function fetchWorkshopDeliveries(
  serverHttp: string,
  installationId: string,
): Promise<WorkshopDeliveryLog[]> {
  const res = await apiFetch(
    `${serverHttp}/api/workshop/installations/${encodeURIComponent(installationId)}/deliveries`,
  );
  const data = await readJson<{ deliveries: WorkshopDeliveryLog[] }>(res);
  return data.deliveries ?? [];
}
