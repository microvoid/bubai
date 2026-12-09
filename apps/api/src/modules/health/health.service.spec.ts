import { afterEach, describe, expect, it } from 'vitest';
import { AppConfigService } from '../../config/app-config.service.js';
import type { UploadStorage } from '../../storage/upload-storage.interface.js';
import { InstanceResponseSchema } from './dto/health-response.dto.js';
import { HealthService } from './health.service.js';

const ORIGINAL_HOME_ENABLED = process.env.BUBAI_HOME_ENABLED;

function restoreHomeEnabledEnv(): void {
  if (ORIGINAL_HOME_ENABLED === undefined) {
    delete process.env.BUBAI_HOME_ENABLED;
  } else {
    process.env.BUBAI_HOME_ENABLED = ORIGINAL_HOME_ENABLED;
  }
}

function createStubStorage(): UploadStorage {
  return {
    driver: 'local',
    detail: '/tmp/uploads',
    put: async () => ({ url: '/api/uploads/test', objectKey: 'test' }),
    get: async () => null,
  };
}

function createHealthServiceWithHomeEnv(raw?: string): {
  config: AppConfigService;
  service: HealthService;
} {
  if (raw === undefined) {
    delete process.env.BUBAI_HOME_ENABLED;
  } else {
    process.env.BUBAI_HOME_ENABLED = raw;
  }
  const config = new AppConfigService();
  const service = new HealthService(config, 'pglite', createStubStorage());
  return { config, service };
}

describe('AppConfigService & HealthService homeEnabled', () => {
  afterEach(() => {
    restoreHomeEnabledEnv();
  });

  it('defaults homeEnabled to true when BUBAI_HOME_ENABLED is unset', async () => {
    const { config, service } = createHealthServiceWithHomeEnv(undefined);
    expect(config.homeEnabled).toBe(true);

    const authOnly = await service.getInstance(true);
    const full = await service.getInstance(false);

    expect(authOnly.homeEnabled).toBe(true);
    expect(full.homeEnabled).toBe(true);
    expect(InstanceResponseSchema.parse(authOnly).homeEnabled).toBe(true);
    expect(InstanceResponseSchema.parse(full).homeEnabled).toBe(true);
  });

  it('returns homeEnabled=false when BUBAI_HOME_ENABLED is false (including whitespace and case variations)', async () => {
    for (const raw of ['false', 'FALSE', ' False ', '\tfalse\n']) {
      const { config, service } = createHealthServiceWithHomeEnv(raw);
      expect(config.homeEnabled).toBe(false);

      const authOnly = await service.getInstance(true);
      const full = await service.getInstance(false);

      expect(authOnly.homeEnabled).toBe(false);
      expect(full.homeEnabled).toBe(false);
      expect(InstanceResponseSchema.parse(authOnly).homeEnabled).toBe(false);
      expect(InstanceResponseSchema.parse(full).homeEnabled).toBe(false);
    }
  });

  it('returns homeEnabled=true when BUBAI_HOME_ENABLED is true or any non-false value', async () => {
    for (const raw of ['true', 'TRUE', ' true ', '', '   ', '1', '0']) {
      const { config, service } = createHealthServiceWithHomeEnv(raw);
      expect(config.homeEnabled).toBe(true);

      const authOnly = await service.getInstance(true);
      const full = await service.getInstance(false);

      expect(authOnly.homeEnabled).toBe(true);
      expect(full.homeEnabled).toBe(true);
    }
  });
});
