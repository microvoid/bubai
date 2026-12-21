import type { WorkshopInstallation, WorkshopPluginManifest } from './types';
import { fetchWorkshopCatalog, fetchWorkshopInstallations } from './workshop-api';

export interface WorkshopSnapshot {
  catalog: WorkshopPluginManifest[];
  installations: WorkshopInstallation[];
  fetchedAt: number;
}

export interface WorkshopSnapshotFetcher {
  fetchCatalog: (serverHttp: string) => Promise<WorkshopPluginManifest[]>;
  fetchInstallations: (serverHttp: string) => Promise<WorkshopInstallation[]>;
}

const DEFAULT_COMMUNITY_KEY = '__default__';
const MAX_CACHED_WORKSPACES = 16;

const snapshots = new Map<string, WorkshopSnapshot>();
const inflight = new Map<string, Promise<WorkshopSnapshot>>();

const defaultFetcher: WorkshopSnapshotFetcher = {
  fetchCatalog: fetchWorkshopCatalog,
  fetchInstallations: fetchWorkshopInstallations,
};

export function workshopCacheKey(
  serverHttp: string,
  communityId?: string | null,
): string {
  const normalizedCommunity = communityId?.trim()
    ? communityId.trim()
    : DEFAULT_COMMUNITY_KEY;
  return `${serverHttp}::${normalizedCommunity}`;
}

export function getCachedWorkshopSnapshot(
  serverHttp: string,
  communityId?: string | null,
): WorkshopSnapshot | null {
  return snapshots.get(workshopCacheKey(serverHttp, communityId)) ?? null;
}

export function setCachedWorkshopSnapshot(
  serverHttp: string,
  communityId: string | null | undefined,
  data: {
    catalog: readonly WorkshopPluginManifest[];
    installations: readonly WorkshopInstallation[];
  },
): WorkshopSnapshot {
  const key = workshopCacheKey(serverHttp, communityId);
  const snapshot: WorkshopSnapshot = {
    catalog: [...data.catalog],
    installations: [...data.installations],
    fetchedAt: Date.now(),
  };
  snapshots.delete(key);
  snapshots.set(key, snapshot);
  while (snapshots.size > MAX_CACHED_WORKSPACES) {
    const oldest = snapshots.keys().next().value;
    if (oldest === undefined) break;
    snapshots.delete(oldest);
  }
  return snapshot;
}

export function updateCachedWorkshopInstallations(
  serverHttp: string,
  communityId: string | null | undefined,
  updater:
    | readonly WorkshopInstallation[]
    | ((prev: readonly WorkshopInstallation[]) => readonly WorkshopInstallation[]),
): WorkshopSnapshot | null {
  const existing = getCachedWorkshopSnapshot(serverHttp, communityId);
  if (!existing) return null;
  const nextInstallations =
    typeof updater === 'function' ? updater(existing.installations) : updater;
  return setCachedWorkshopSnapshot(serverHttp, communityId, {
    catalog: existing.catalog,
    installations: nextInstallations,
  });
}

export function upsertCachedWorkshopPlugin(
  serverHttp: string,
  communityId: string | null | undefined,
  plugin: WorkshopPluginManifest,
): WorkshopSnapshot | null {
  const existing = getCachedWorkshopSnapshot(serverHttp, communityId);
  if (!existing) return null;
  const idx = existing.catalog.findIndex((item) => item.id === plugin.id);
  const nextCatalog =
    idx >= 0
      ? existing.catalog.map((item, i) => (i === idx ? plugin : item))
      : [plugin, ...existing.catalog];
  return setCachedWorkshopSnapshot(serverHttp, communityId, {
    catalog: nextCatalog,
    installations: existing.installations,
  });
}

export function invalidateWorkshopSnapshot(
  serverHttp: string,
  communityId?: string | null,
): void {
  const key = workshopCacheKey(serverHttp, communityId);
  snapshots.delete(key);
  inflight.delete(key);
}

export function clearWorkshopSnapshotCache(): void {
  snapshots.clear();
  inflight.clear();
}

/**
 * Fetch and cache Workshop catalog + installations for a specific workspace key,
 * deduplicating concurrent in-flight requests for the same key.
 */
export function prefetchWorkshopSnapshot(
  serverHttp: string,
  communityId?: string | null,
  fetcher: WorkshopSnapshotFetcher = defaultFetcher,
): Promise<WorkshopSnapshot> {
  const key = workshopCacheKey(serverHttp, communityId);
  const existingRequest = inflight.get(key);
  if (existingRequest) return existingRequest;

  const request = Promise.all([
    fetcher.fetchCatalog(serverHttp),
    fetcher.fetchInstallations(serverHttp),
  ])
    .then(([catalog, installations]) =>
      setCachedWorkshopSnapshot(serverHttp, communityId, {
        catalog,
        installations,
      }),
    )
    .finally(() => {
      if (inflight.get(key) === request) {
        inflight.delete(key);
      }
    });

  inflight.set(key, request);
  return request;
}
