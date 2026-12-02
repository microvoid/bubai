import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const API_DIR = resolve(fileURLToPath(new URL('..', import.meta.url)));
const ESLINT_BIN = join(API_DIR, 'node_modules/.bin/eslint');
const DEPCRUISE_BIN = join(API_DIR, 'node_modules/.bin/depcruise');

function createFixtureDir(files) {
  const dir = mkdtempSync(join(tmpdir(), 'bubai-api-lint-test-'));
  for (const [relPath, content] of Object.entries(files)) {
    const fullPath = join(dir, relPath);
    mkdirSync(dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, content, 'utf8');
  }
  return dir;
}

function runEslintOnFixture(fixtureDir) {
  try {
    const out = execFileSync(
      ESLINT_BIN,
      ['--config', join(API_DIR, 'eslint.config.mjs'), '--no-error-on-unmatched-pattern', 'src'],
      { cwd: fixtureDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    return { ok: true, output: out };
  } catch (err) {
    return {
      ok: false,
      output: `${err.stdout ?? ''}\n${err.stderr ?? ''}`,
    };
  }
}

function runDepcruiseOnFixture(fixtureDir) {
  writeFileSync(
    join(fixtureDir, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        target: 'ES2022',
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        experimentalDecorators: true,
        emitDecoratorMetadata: true,
      },
      include: ['src/**/*.ts'],
    }),
    'utf8',
  );
  try {
    const out = execFileSync(
      DEPCRUISE_BIN,
      ['src', '--config', join(API_DIR, '.dependency-cruiser.cjs')],
      { cwd: fixtureDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    return { ok: true, output: out };
  } catch (err) {
    return {
      ok: false,
      output: `${err.stdout ?? ''}\n${err.stderr ?? ''}`,
    };
  }
}

test('ESLint passes valid NestJS Class-First code', () => {
  const dir = createFixtureDir({
    'src/config/app-config.service.ts': `
      import { Injectable } from '@nestjs/common';
      @Injectable()
      export class AppConfigService {
        get port() { return process.env.PORT ?? '3000'; }
      }
    `,
    'src/common/decorators/public.decorator.ts': `
      export function Public() { return () => {}; }
    `,
    'src/modules/health/health.service.ts': `
      import { Injectable } from '@nestjs/common';
      @Injectable()
      export class HealthService {
        check() { return { ok: true }; }
      }
    `,
    'src/modules/health/health.controller.ts': `
      import { Controller } from '@nestjs/common';
      import { HealthService } from './health.service.js';
      @Controller('health')
      export class HealthController {
        constructor(private readonly health: HealthService) {}
        ping() { return this.health.check(); }
      }
    `,
  });
  try {
    const result = runEslintOnFixture(dir);
    assert.equal(result.ok, true, result.output);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ESLint rejects top-level exported procedural functions, process.env, forwardRef, bun, and DB in controller', () => {
  const dir = createFixtureDir({
    'src/modules/bad/bad.service.ts': `
      import { forwardRef } from '@nestjs/common';
      import { S3Client } from 'bun';
      export function formatChannel(name: string) {
        return name + String(process.env.SECRET) + String(forwardRef) + String(S3Client);
      }
      export const helperArrow = () => 1;
    `,
    'src/modules/bad/bad.controller.ts': `
      import { db } from '@buzz-botmux/db';
      export class BadController {
        readonly x = db;
      }
    `,
  });
  try {
    const result = runEslintOnFixture(dir);
    assert.equal(result.ok, false);
    assert.match(result.output, /Class-First 铁律/);
    assert.match(result.output, /process\.env/);
    assert.match(result.output, /forwardRef/);
    assert.match(result.output, /bun/);
    assert.match(result.output, /@buzz-botmux\/db/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ESLint enforces 400-line ceiling on non-test files', () => {
  const lines = ['export class HugeService {'];
  for (let i = 0; i < 405; i += 1) {
    lines.push(`  method${i}() { return ${i}; }`);
  }
  lines.push('}');
  const dir = createFixtureDir({
    'src/modules/huge/huge.service.ts': lines.join('\n'),
  });
  try {
    const result = runEslintOnFixture(dir);
    assert.equal(result.ok, false);
    assert.match(result.output, /max-lines/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('dependency-cruiser rejects circular deps and common -> modules imports', () => {
  const dir = createFixtureDir({
    'src/modules/a/a.service.ts': `import { BService } from '../b/b.service.js';\nexport class AService { b = BService; }`,
    'src/modules/b/b.service.ts': `import { AService } from '../a/a.service.js';\nexport class BService { a = AService; }`,
    'src/common/bad-common.ts': `import { BService } from '../modules/b/b.service.js';\nexport const ref = BService;`,
  });
  try {
    const result = runDepcruiseOnFixture(dir);
    assert.equal(result.ok, false);
    assert.match(result.output, /no-circular/);
    assert.match(result.output, /common-no-feature-deps/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
