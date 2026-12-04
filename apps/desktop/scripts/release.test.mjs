import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createReleaseConfig, releaseVersion, createUpdateManifest, createMultiPlatformManifest } from './release.mjs';

test('release tags must agree with all application versions', () => {
  assert.equal(releaseVersion('desktop-v1.2.3', ['1.2.3', '1.2.3', '1.2.3']), '1.2.3');
  for (const tag of ['main', 'cli-v1.2.3', 'desktop-v1.2.3;echo bad', 'desktop-v1.2.3-beta']) {
    assert.throws(() => releaseVersion(tag, ['1.2.3']));
  }
  assert.throws(() => releaseVersion('desktop-v1.2.3', ['1.2.3', '1.2.2']));
});

test('release configuration enables signed updates and rejects incomplete or insecure inputs', () => {
  const config = createReleaseConfig({ publicKey: 'public-key', endpoint: 'https://updates.example.com/latest.json' });
  assert.equal(config.bundle.createUpdaterArtifacts, true);
  assert.deepEqual(config.plugins.updater, { pubkey: 'public-key', endpoints: ['https://updates.example.com/latest.json'] });
  for (const endpoint of ['', 'http://updates.example.com', 'https://user:pass@example.com', 'not a URL']) {
    assert.throws(() => createReleaseConfig({ publicKey: 'key', endpoint }));
  }
  assert.throws(() => createReleaseConfig({ publicKey: '', endpoint: 'https://example.com' }));
});

test('Universal update manifest serves the same signed asset to both actual macOS architectures', () => {
  const manifest = createUpdateManifest({
    version: '1.2.3', repository: 'microvoid/bubai', tag: 'desktop-v1.2.3',
    archiveName: 'BubAI.app.tar.gz', signature: 'c2lnbmF0dXJl\n', date: new Date('2026-12-01T00:00:00Z'),
  });
  assert.equal(manifest.version, '1.2.3');
  assert.deepEqual(Object.keys(manifest.platforms), ['darwin-aarch64', 'darwin-x86_64']);
  assert.deepEqual(manifest.platforms['darwin-aarch64'], manifest.platforms['darwin-x86_64']);
  assert.equal(manifest.platforms['darwin-aarch64'].url, 'https://github.com/microvoid/bubai/releases/download/desktop-v1.2.3/BubAI.app.tar.gz');
  assert.equal(manifest.platforms['darwin-aarch64'].signature, 'c2lnbmF0dXJl');
  assert.throws(() => createUpdateManifest({ version: '1.2.3', repository: '../bad', tag: 'desktop-v1.2.3', archiveName: 'BubAI.app.tar.gz', signature: 'sig' }));
  assert.throws(() => createUpdateManifest({ version: '1.2.3', repository: 'microvoid/bubai', tag: 'desktop-v1.2.3', archiveName: '../BubAI.app.tar.gz', signature: '' }));
});

test('release CLI writes build configuration and a manifest from the actual artifact signature', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-release-test-'));
  const script = fileURLToPath(new URL('./release.mjs', import.meta.url));
  const version = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
  const env = {
    ...process.env, RELEASE_TAG: `desktop-v${version}`, GITHUB_REPOSITORY: 'microvoid/bubai',
    BUBAI_UPDATER_PUBLIC_KEY: 'test-public-key', BUBAI_UPDATER_ENDPOINT: 'https://updates.example.com/latest.json',
  };
  try {
    const configPath = path.join(root, 'release.json');
    execFileSync(process.execPath, [script, 'config', configPath], { env });
    assert.equal(JSON.parse(fs.readFileSync(configPath, 'utf8')).bundle.createUpdaterArtifacts, true);
    fs.mkdirSync(path.join(root, 'macos'));
    fs.writeFileSync(path.join(root, 'macos/BubAI.app.tar.gz'), 'archive fixture');
    fs.writeFileSync(path.join(root, 'macos/BubAI.app.tar.gz.sig'), 'actual-signature\n');
    execFileSync(process.execPath, [script, 'manifest', root], { env });
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'latest.json'), 'utf8'));
    assert.equal(manifest.platforms['darwin-aarch64'].signature, 'actual-signature');
    assert.equal(manifest.version, version);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('multi-platform merge-manifest combines macOS, Windows and Linux signed updater assets', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-merge-manifest-'));
  const script = fileURLToPath(new URL('./release.mjs', import.meta.url));
  const version = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
  const env = {
    ...process.env, RELEASE_TAG: `desktop-v${version}`, GITHUB_REPOSITORY: 'microvoid/bubai',
  };
  try {
    fs.writeFileSync(path.join(root, 'BubAI.app.tar.gz'), 'mac');
    fs.writeFileSync(path.join(root, 'BubAI.app.tar.gz.sig'), 'mac-sig\n');
    fs.writeFileSync(path.join(root, `BubAI_${version}_x64-setup.exe`), 'win');
    fs.writeFileSync(path.join(root, `BubAI_${version}_x64-setup.exe.sig`), 'win-sig\n');
    fs.writeFileSync(path.join(root, `BubAI_${version}_amd64.AppImage`), 'linux');
    fs.writeFileSync(path.join(root, `BubAI_${version}_amd64.AppImage.sig`), 'linux-sig\n');
    const outPath = path.join(root, 'latest.json');
    execFileSync(process.execPath, [script, 'merge-manifest', root, outPath], { env });
    const manifest = JSON.parse(fs.readFileSync(outPath, 'utf8'));
    assert.deepEqual(
      Object.keys(manifest.platforms).sort(),
      ['darwin-aarch64', 'darwin-x86_64', 'linux-x86_64', 'windows-x86_64'],
    );
    assert.equal(manifest.platforms['windows-x86_64'].signature, 'win-sig');
    assert.equal(manifest.platforms['linux-x86_64'].signature, 'linux-sig');
    assert.throws(() => createMultiPlatformManifest({ version, repository: 'microvoid/bubai', tag: `desktop-v${version}`, assets: {} }));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
