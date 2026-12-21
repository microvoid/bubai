import { afterEach, describe, expect, it } from 'bun:test';
import type { WorkshopInstallation, WorkshopPluginManifest } from './types';
import {
  clearWorkshopSnapshotCache,
  getCachedWorkshopSnapshot,
  invalidateWorkshopSnapshot,
  prefetchWorkshopSnapshot,
  setCachedWorkshopSnapshot,
  updateCachedWorkshopInstallations,
  upsertCachedWorkshopPlugin,
  workshopCacheKey,
  type WorkshopSnapshotFetcher,
} from './workshop-cache';

function makePlugin(id: string, name: string): WorkshopPluginManifest {
  return {
    schemaVersion: '1',
    id,
    name,
    version: '1.0.0',
    kind: 'remote_bot',
    tagline: `${name} tagline`,
    category: 'Automation',
  };
}

function makeInstallation(
  id: string,
  pluginId: string,
  name: string,
): WorkshopInstallation {
  return {
    id,
    pluginId,
    kind: 'remote_bot',
    name,
    enabled: true,
    config: {},
    secretStatus: {},
    createdAt: 1,
    updatedAt: 1,
  };
}

describe('workshop-cache', () => {
  afterEach(() => {
    clearWorkshopSnapshotCache();
  });

  it('builds workspace-scoped keys with __default__ fallback', () => {
    expect(workshopCacheKey('http://localhost:3001', null)).toBe(
      'http://localhost:3001::__default__',
    );
    expect(workshopCacheKey('http://localhost:3001', undefined)).toBe(
      'http://localhost:3001::__default__',
    );
    expect(workshopCacheKey('http://localhost:3001', '   ')).toBe(
      'http://localhost:3001::__default__',
    );
    expect(workshopCacheKey('http://localhost:3001', 'org-a')).toBe(
      'http://localhost:3001::org-a',
    );
    expect(workshopCacheKey('http://localhost:3001', 'org-b')).toBe(
      'http://localhost:3001::org-b',
    );
  });

  it('isolates cached catalog and installations across organizations (counter-example: cross-tenant leak)', () => {
    const server = 'http://127.0.0.1:4100';
    setCachedWorkshopSnapshot(server, 'org-a', {
      catalog: [makePlugin('plugin.alpha', 'Alpha Plugin')],
      installations: [makeInstallation('inst-a', 'plugin.alpha', 'Alpha Inst')],
    });
    setCachedWorkshopSnapshot(server, 'org-b', {
      catalog: [makePlugin('plugin.beta', 'Beta Plugin')],
      installations: [makeInstallation('inst-b', 'plugin.beta', 'Beta Inst')],
    });

    const snapA = getCachedWorkshopSnapshot(server, 'org-a');
    const snapB = getCachedWorkshopSnapshot(server, 'org-b');
    const snapDefault = getCachedWorkshopSnapshot(server, null);

    expect(snapA?.catalog.map((p) => p.id)).toEqual(['plugin.alpha']);
    expect(snapA?.installations.map((i) => i.id)).toEqual(['inst-a']);
    expect(snapB?.catalog.map((p) => p.id)).toEqual(['plugin.beta']);
    expect(snapB?.installations.map((i) => i.id)).toEqual(['inst-b']);
    expect(snapDefault).toBeNull();

    // Mutating Org A must not affect Org B
    updateCachedWorkshopInstallations(server, 'org-a', []);
    upsertCachedWorkshopPlugin(server, 'org-a', makePlugin('plugin.gamma', 'Gamma'));

    expect(getCachedWorkshopSnapshot(server, 'org-a')?.installations).toEqual([]);
    expect(getCachedWorkshopSnapshot(server, 'org-a')?.catalog.map((p) => p.id)).toEqual([
      'plugin.gamma',
      'plugin.alpha',
    ]);
    expect(getCachedWorkshopSnapshot(server, 'org-b')?.catalog.map((p) => p.id)).toEqual([
      'plugin.beta',
    ]);
    expect(getCachedWorkshopSnapshot(server, 'org-b')?.installations.map((i) => i.id)).toEqual([
      'inst-b',
    ]);
  });

  it('deduplicates concurrent prefetch calls for the same workspace while keeping different orgs independent', async () => {
    const server = 'http://127.0.0.1:4100';
    let catalogCalls = 0;
    let instCalls = 0;
    const gateA = Promise.withResolvers<WorkshopPluginManifest[]>();
    const gateB = Promise.withResolvers<WorkshopPluginManifest[]>();

    const fetcherA: WorkshopSnapshotFetcher = {
      fetchCatalog: async () => {
        catalogCalls += 1;
        return gateA.promise;
      },
      fetchInstallations: async () => {
        instCalls += 1;
        return [makeInstallation('inst-a', 'plugin.a', 'Inst A')];
      },
    };
    const fetcherB: WorkshopSnapshotFetcher = {
      fetchCatalog: async () => {
        catalogCalls += 1;
        return gateB.promise;
      },
      fetchInstallations: async () => {
        instCalls += 1;
        return [makeInstallation('inst-b', 'plugin.b', 'Inst B')];
      },
    };

    const p1 = prefetchWorkshopSnapshot(server, 'org-a', fetcherA);
    const p2 = prefetchWorkshopSnapshot(server, 'org-a', fetcherA);
    const p3 = prefetchWorkshopSnapshot(server, 'org-b', fetcherB);

    expect(p1).toBe(p2);
    expect(p1).not.toBe(p3);
    expect(catalogCalls).toBe(2);
    expect(instCalls).toBe(2);

    gateA.resolve([makePlugin('plugin.a', 'Plugin A')]);
    gateB.resolve([makePlugin('plugin.b', 'Plugin B')]);

    const [resA, resA2, resB] = await Promise.all([p1, p2, p3]);
    expect(resA).toBe(resA2);
    expect(resA.catalog.map((p) => p.id)).toEqual(['plugin.a']);
    expect(resB.catalog.map((p) => p.id)).toEqual(['plugin.b']);
  });

  it('preserves existing cached snapshot when background refresh fails and clears inflight lock', async () => {
    const server = 'http://127.0.0.1:4100';
    setCachedWorkshopSnapshot(server, 'org-a', {
      catalog: [makePlugin('plugin.keep', 'Kept Plugin')],
      installations: [makeInstallation('inst-keep', 'plugin.keep', 'Kept Inst')],
    });

    const failingFetcher: WorkshopSnapshotFetcher = {
      fetchCatalog: async () => {
        throw new Error('Request failed (500)');
      },
      fetchInstallations: async () => [],
    };

    await expect(
      prefetchWorkshopSnapshot(server, 'org-a', failingFetcher),
    ).rejects.toThrow('Request failed (500)');

    const afterFailure = getCachedWorkshopSnapshot(server, 'org-a');
    expect(afterFailure?.catalog.map((p) => p.id)).toEqual(['plugin.keep']);
    expect(afterFailure?.installations.map((i) => i.id)).toEqual(['inst-keep']);

    // Subsequent retry should NOT remain stuck on rejected promise
    const recoveryFetcher: WorkshopSnapshotFetcher = {
      fetchCatalog: async () => [makePlugin('plugin.fresh', 'Fresh Plugin')],
      fetchInstallations: async () => [],
    };
    const recovered = await prefetchWorkshopSnapshot(server, 'org-a', recoveryFetcher);
    expect(recovered.catalog.map((p) => p.id)).toEqual(['plugin.fresh']);
  });

  it('syncs plugin imports, installation edits/deletes, invalidation, and bounds LRU size', () => {
    const server = 'http://127.0.0.1:4100';
    // Uncached updates return null without creating partial records
    expect(updateCachedWorkshopInstallations(server, 'missing', [])).toBeNull();
    expect(
      upsertCachedWorkshopPlugin(server, 'missing', makePlugin('p1', 'P1')),
    ).toBeNull();

    setCachedWorkshopSnapshot(server, 'org-1', {
      catalog: [makePlugin('p1', 'Plugin One')],
      installations: [makeInstallation('i1', 'p1', 'Install One')],
    });

    // Replace existing plugin in-place
    upsertCachedWorkshopPlugin(server, 'org-1', makePlugin('p1', 'Plugin One v2'));
    expect(getCachedWorkshopSnapshot(server, 'org-1')?.catalog).toHaveLength(1);
    expect(getCachedWorkshopSnapshot(server, 'org-1')?.catalog[0]?.name).toBe(
      'Plugin One v2',
    );

    // Update & delete installation
    updateCachedWorkshopInstallations(server, 'org-1', (prev) =>
      prev.filter((i) => i.id !== 'i1'),
    );
    expect(getCachedWorkshopSnapshot(server, 'org-1')?.installations).toEqual([]);

    // Invalidate only org-1
    setCachedWorkshopSnapshot(server, 'org-2', {
      catalog: [makePlugin('p2', 'Plugin Two')],
      installations: [],
    });
    invalidateWorkshopSnapshot(server, 'org-1');
    expect(getCachedWorkshopSnapshot(server, 'org-1')).toBeNull();
    expect(getCachedWorkshopSnapshot(server, 'org-2')?.catalog[0]?.id).toBe('p2');

    // LRU cap (16 workspaces)
    clearWorkshopSnapshotCache();
    for (let i = 0; i < 20; i += 1) {
      setCachedWorkshopSnapshot(server, `org-${i}`, {
        catalog: [makePlugin(`p-${i}`, `Plugin ${i}`)],
        installations: [],
      });
    }
    expect(getCachedWorkshopSnapshot(server, 'org-0')).toBeNull();
    expect(getCachedWorkshopSnapshot(server, 'org-3')).toBeNull();
    expect(getCachedWorkshopSnapshot(server, 'org-4')?.catalog[0]?.id).toBe('p-4');
    expect(getCachedWorkshopSnapshot(server, 'org-19')?.catalog[0]?.id).toBe('p-19');
  });
});
