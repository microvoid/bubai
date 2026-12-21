import { afterEach, describe, expect, it } from 'vitest';
import { AppConfigService } from '../../config/app-config.service.js';
import type { UploadStorage } from '../../storage/upload-storage.interface.js';
import { InstanceResponseSchema } from './dto/health-response.dto.js';
import { HealthService } from './health.service.js';

const ORIGINAL_HOME_ENABLED = process.env.BUBAI_HOME_ENABLED;
const ORIGINAL_WAITLIST_ENABLED = process.env.BUBAI_WAITLIST_ENABLED;

function restoreHomeEnabledEnv(): void {
  if (ORIGINAL_HOME_ENABLED === undefined) {
    delete process.env.BUBAI_HOME_ENABLED;
  } else {
    process.env.BUBAI_HOME_ENABLED = ORIGINAL_HOME_ENABLED;
  }
  if (ORIGINAL_WAITLIST_ENABLED === undefined) {
    delete process.env.BUBAI_WAITLIST_ENABLED;
  } else {
    process.env.BUBAI_WAITLIST_ENABLED = ORIGINAL_WAITLIST_ENABLED;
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

describe('AppConfigService & HealthService waitlistEnabled', () => {
  afterEach(() => {
    restoreHomeEnabledEnv();
  });

  function createHealthServiceWithWaitlistEnv(raw?: string): {
    config: AppConfigService;
    service: HealthService;
  } {
    if (raw === undefined) {
      delete process.env.BUBAI_WAITLIST_ENABLED;
    } else {
      process.env.BUBAI_WAITLIST_ENABLED = raw;
    }
    const config = new AppConfigService();
    const service = new HealthService(config, 'pglite', createStubStorage());
    return { config, service };
  }

  it('defaults waitlistEnabled to false when BUBAI_WAITLIST_ENABLED is unset', async () => {
    const { config, service } = createHealthServiceWithWaitlistEnv(undefined);
    expect(config.waitlistEnabled).toBe(false);

    const authOnly = await service.getInstance(true);
    const full = await service.getInstance(false);

    expect(authOnly.waitlistEnabled).toBe(false);
    expect(full.waitlistEnabled).toBe(false);
    expect(InstanceResponseSchema.parse(authOnly).waitlistEnabled).toBe(false);
    expect(InstanceResponseSchema.parse(full).waitlistEnabled).toBe(false);
  });

  it('returns waitlistEnabled=true when BUBAI_WAITLIST_ENABLED is true or 1', async () => {
    for (const raw of ['true', 'TRUE', ' True ', '1', ' 1 ']) {
      const { config, service } = createHealthServiceWithWaitlistEnv(raw);
      expect(config.waitlistEnabled).toBe(true);

      const authOnly = await service.getInstance(true);
      const full = await service.getInstance(false);

      expect(authOnly.waitlistEnabled).toBe(true);
      expect(full.waitlistEnabled).toBe(true);
      expect(InstanceResponseSchema.parse(authOnly).waitlistEnabled).toBe(true);
      expect(InstanceResponseSchema.parse(full).waitlistEnabled).toBe(true);
    }
  });

  it('returns waitlistEnabled=false for false, 0, empty, or unrecognized values', async () => {
    for (const raw of ['false', 'FALSE', '0', '', '   ', 'yes']) {
      const { config, service } = createHealthServiceWithWaitlistEnv(raw);
      expect(config.waitlistEnabled).toBe(false);

      const authOnly = await service.getInstance(true);
      const full = await service.getInstance(false);

      expect(authOnly.waitlistEnabled).toBe(false);
      expect(full.waitlistEnabled).toBe(false);
      expect(InstanceResponseSchema.parse(authOnly).waitlistEnabled).toBe(false);
      expect(InstanceResponseSchema.parse(full).waitlistEnabled).toBe(false);
    }
  });
});

describe('AppConfigService & HealthService officialLlm capability', () => {
  const savedKeys = [
    'BUBAI_OFFICIAL_LLM_API_KEY',
    'BUBAI_OFFICIAL_LLM_BASE_URL',
    'BUBAI_OFFICIAL_LLM_MODEL',
    'BUBAI_OFFICIAL_LLM_DISPLAY_NAME',
    'BUBAI_OFFICIAL_LLM_ENABLED',
    'BUBAI_OFFICIAL_LLM_QUOTA_MODE',
  ] as const;
  const originals = Object.fromEntries(savedKeys.map((k) => [k, process.env[k]]));

  afterEach(() => {
    for (const k of savedKeys) {
      const v = originals[k];
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it('reports officialLlm.enabled=false by default when API key is unset', async () => {
    for (const k of savedKeys) delete process.env[k];
    const config = new AppConfigService();
    const service = new HealthService(config, 'pglite', createStubStorage());

    const authOnly = await service.getInstance(true);
    const full = await service.getInstance(false);

    expect(authOnly.officialLlm).toEqual({
      enabled: false,
      provider: 'bubai',
      defaultModel: 'bubai-default',
      displayName: 'BubAI Assistant',
      baseUrl: '/api/auth/llm/v1',
      vision: false,
    });
    expect(full.officialLlm).toEqual(authOnly.officialLlm);
    expect(InstanceResponseSchema.parse(authOnly).officialLlm.enabled).toBe(false);
    expect(InstanceResponseSchema.parse(full).officialLlm.enabled).toBe(false);
  });

  it('enables officialLlm automatically when API key is set and honors explicit false disable', async () => {
    process.env.BUBAI_OFFICIAL_LLM_API_KEY = 'sk-deepseek-prod';
    process.env.BUBAI_OFFICIAL_LLM_DISPLAY_NAME = 'BubAI Official';
    delete process.env.BUBAI_OFFICIAL_LLM_ENABLED;

    const enabledConfig = new AppConfigService();
    const enabledService = new HealthService(enabledConfig, 'pglite', createStubStorage());
    const authOnly = await enabledService.getInstance(true);
    const full = await enabledService.getInstance(false);
    expect(authOnly.officialLlm).toEqual({
      enabled: true,
      provider: 'bubai',
      defaultModel: 'bubai-default',
      displayName: 'BubAI Official',
      baseUrl: '/api/auth/llm/v1',
      vision: false,
    });
    expect(full.officialLlm).toEqual(authOnly.officialLlm);
    expect(InstanceResponseSchema.parse(authOnly).officialLlm.enabled).toBe(true);

    process.env.BUBAI_OFFICIAL_LLM_ENABLED = 'false';
    const disabledConfig = new AppConfigService();
    const disabledService = new HealthService(disabledConfig, 'pglite', createStubStorage());
    expect((await disabledService.getInstance(true)).officialLlm.enabled).toBe(false);
  });
});
