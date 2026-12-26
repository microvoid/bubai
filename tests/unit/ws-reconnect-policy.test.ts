import { describe, expect, test } from 'bun:test';
import { classifyWsSessionProbeResult } from '../../apps/web/src/features/realtime/ws-reconnect.policy';
import { shouldSkipOptionalPeer } from '../../scripts/prune-api-prod-node-modules.mjs';

describe('classifyWsSessionProbeResult', () => {
  test('marks explicit 401 and empty 200 session as unauthorized', () => {
    expect(classifyWsSessionProbeResult({ status: 401, hasUser: false })).toBe('unauthorized');
    expect(classifyWsSessionProbeResult({ status: 401, hasUser: true })).toBe('unauthorized');
    expect(classifyWsSessionProbeResult({ status: 200, hasUser: false })).toBe('unauthorized');
  });

  test('keeps retrying on transient 5xx / 429 / 408 / 403 proxy responses and network errors', () => {
    expect(classifyWsSessionProbeResult({ status: 502, hasUser: false })).toBe('retry');
    expect(classifyWsSessionProbeResult({ status: 503, hasUser: false })).toBe('retry');
    expect(classifyWsSessionProbeResult({ status: 504, hasUser: false })).toBe('retry');
    expect(classifyWsSessionProbeResult({ status: 500, hasUser: false })).toBe('retry');
    expect(classifyWsSessionProbeResult({ status: 429, hasUser: false })).toBe('retry');
    expect(classifyWsSessionProbeResult({ status: 408, hasUser: false })).toBe('retry');
    expect(classifyWsSessionProbeResult({ status: 403, hasUser: false })).toBe('retry');
    expect(classifyWsSessionProbeResult({ status: 200, hasUser: true })).toBe('retry');
    expect(classifyWsSessionProbeResult({ networkError: true })).toBe('retry');
  });
});

describe('prune-api-prod-node-modules optional peer filter', () => {
  test('skips mobile, CLI, and build-only optional peer packages', () => {
    for (const pkg of [
      'react-native',
      '@react-native/debugger-frontend',
      'expo',
      'expo-sqlite',
      '@expo/cli',
      'prisma',
      '@prisma/studio-core',
      '@prisma/dev',
      '@prisma/engines',
      '@prisma/config',
      'drizzle-orm',
      'drizzle-kit',
      '@better-auth/drizzle-adapter',
      'vitest',
      'vite',
      'typescript',
      'tsx',
      'esbuild',
      '@esbuild/linux-x64',
    ]) {
      expect(shouldSkipOptionalPeer(pkg)).toBe(true);
    }
  });

  test('retains real API runtime packages including Prisma client and Better Auth adapters', () => {
    for (const pkg of [
      '@prisma/client',
      '@prisma/adapter-pg',
      '@prisma/driver-adapter-utils',
      '@better-auth/prisma-adapter',
      '@better-auth/expo',
      '@better-auth/api-key',
      '@electric-sql/pglite',
      '@larksuiteoapi/node-sdk',
      '@aws-sdk/client-s3',
      '@google-cloud/logging',
      '@nestjs/core',
      'better-auth',
      'ws',
      'pg',
    ]) {
      expect(shouldSkipOptionalPeer(pkg)).toBe(false);
    }
  });
});
