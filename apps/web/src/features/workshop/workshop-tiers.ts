import type { WorkshopPluginManifest } from './types';

export interface WorkshopTierPartition<T extends Pick<WorkshopPluginManifest, 'id' | 'supportTier'>> {
  primary: T[];
  community: T[];
}

export function partitionWorkshopPluginsByTier<
  T extends Pick<WorkshopPluginManifest, 'id' | 'supportTier'>,
>(plugins: readonly T[]): WorkshopTierPartition<T> {
  const primary: T[] = [];
  const community: T[] = [];
  for (const plugin of plugins) {
    if (plugin.supportTier === 'community') {
      community.push(plugin);
    } else {
      primary.push(plugin);
    }
  }
  return { primary, community };
}

export function shouldAutoExpandCommunityTier<
  T extends Pick<WorkshopPluginManifest, 'id' | 'supportTier'>,
>(
  normalizedQuery: string,
  communityPlugins: readonly T[],
  selectedPluginId: string | null,
): boolean {
  if (communityPlugins.length === 0) return false;
  if (normalizedQuery.trim().length > 0) return true;
  if (selectedPluginId && communityPlugins.some((p) => p.id === selectedPluginId)) return true;
  return false;
}
