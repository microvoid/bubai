import type { ChatPrismaClient } from '@buzz-botmux/db';
import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import {
  BUILTIN_WORKSHOP_PLUGINS,
  validateWorkshopManifest,
  type WorkshopPluginManifest,
} from '@bubx/bot-adapters/workshop';
import { PRISMA_CLIENT } from '../../common/constants/injection-tokens.js';
import type { ImportWorkshopPluginDto } from './workshop.dto.js';

function safeJsonParse<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

@Injectable()
export class WorkshopCatalogService {
  constructor(@Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient) {}

  async listCatalog(organizationId: string | null): Promise<{
    plugins: WorkshopPluginManifest[];
  }> {
    const customRows = await this.prisma.workshopPlugin.findMany({
      where: organizationId ? { organizationId } : { organizationId: null },
      orderBy: { createdAt: 'desc' },
    });
    const customManifests: WorkshopPluginManifest[] = [];
    for (const row of customRows) {
      const parsed = validateWorkshopManifest(safeJsonParse(row.manifestJson, null));
      if (parsed.ok) customManifests.push(parsed.manifest);
    }
    const seen = new Set(BUILTIN_WORKSHOP_PLUGINS.map((p) => p.id));
    return {
      plugins: [
        ...BUILTIN_WORKSHOP_PLUGINS,
        ...customManifests.filter((p) => !seen.has(p.id)),
      ],
    };
  }

  async resolvePlugin(
    organizationId: string | null,
    pluginId: string,
  ): Promise<WorkshopPluginManifest | null> {
    const builtin = BUILTIN_WORKSHOP_PLUGINS.find((p) => p.id === pluginId);
    if (builtin) return builtin;
    const custom = await this.prisma.workshopPlugin.findFirst({
      where: {
        pluginId,
        organizationId: organizationId ?? null,
      },
    });
    if (!custom) return null;
    const parsed = validateWorkshopManifest(safeJsonParse(custom.manifestJson, null));
    return parsed.ok ? parsed.manifest : null;
  }

  async importPlugin(
    organizationId: string | null,
    userId: string,
    dto: ImportWorkshopPluginDto,
  ) {
    const checked = validateWorkshopManifest(dto.manifest);
    if (!checked.ok) {
      throw new BadRequestException(checked.error);
    }
    const manifest: WorkshopPluginManifest = {
      ...checked.manifest,
      source: {
        ...checked.manifest.source,
        type: dto.sourceUrl ? 'git' : 'custom',
        repository: dto.sourceUrl ?? checked.manifest.source.repository,
      },
    };
    if (BUILTIN_WORKSHOP_PLUGINS.some((p) => p.id === manifest.id)) {
      throw new BadRequestException(`Plugin id "${manifest.id}" conflicts with a builtin plugin`);
    }

    const existing = await this.prisma.workshopPlugin.findFirst({
      where: { organizationId: organizationId ?? null, pluginId: manifest.id },
    });
    if (existing) {
      await this.prisma.workshopPlugin.update({
        where: { id: existing.id },
        data: {
          version: manifest.version,
          kind: manifest.kind,
          name: manifest.name,
          tagline: manifest.tagline,
          sourceType: manifest.source.type,
          sourceUrl: dto.sourceUrl ?? existing.sourceUrl,
          manifestJson: JSON.stringify(manifest),
          updatedAt: new Date(),
        },
      });
    } else {
      await this.prisma.workshopPlugin.create({
        data: {
          organizationId,
          pluginId: manifest.id,
          version: manifest.version,
          kind: manifest.kind,
          name: manifest.name,
          tagline: manifest.tagline,
          sourceType: manifest.source.type,
          sourceUrl: dto.sourceUrl ?? null,
          manifestJson: JSON.stringify(manifest),
          createdBy: userId,
        },
      });
    }
    return { ok: true, plugin: manifest };
  }
}
