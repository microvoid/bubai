#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const desktopDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function releaseVersion(tag, versions) {
  const match = /^desktop-v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(tag ?? '');
  if (!match) throw new Error('Release tag must be desktop-vX.Y.Z (a stable version).');
  const version = tag.slice('desktop-v'.length);
  if (!versions.length || versions.some(value => value !== version)) {
    throw new Error('Release tag must match desktop package.json, Cargo.toml and tauri.conf.json versions.');
  }
  return version;
}

export function createReleaseConfig({ publicKey, endpoint }) {
  if (!publicKey?.trim()) throw new Error('BUBAI_UPDATER_PUBLIC_KEY is required.');
  const url = new URL(endpoint);
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) {
    throw new Error('BUBAI_UPDATER_ENDPOINT must be an HTTPS URL without credentials or a fragment.');
  }
  return {
    bundle: { createUpdaterArtifacts: true },
    plugins: { updater: { pubkey: publicKey.trim(), endpoints: [endpoint.trim()] } },
  };
}

export function createUpdateManifest({ version, repository, tag, archiveName, signature, date = new Date() }) {
  releaseVersion(tag, [version]);
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository) || repository.includes('..')) {
    throw new Error('GITHUB_REPOSITORY must identify an owner/repository.');
  }
  if (!archiveName?.endsWith('.app.tar.gz') || path.basename(archiveName) !== archiveName || !signature?.trim()) {
    throw new Error('A signed .app.tar.gz updater archive is required.');
  }
  const asset = {
    signature: signature.trim(),
    url: `https://github.com/${repository}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(archiveName)}`,
  };
  return {
    version, notes: `BubAI Desktop ${version}`, pub_date: date.toISOString(),
    platforms: { 'darwin-aarch64': asset, 'darwin-x86_64': { ...asset } },
  };
}

function readVersion() {
  const pkg = JSON.parse(fs.readFileSync(path.join(desktopDir, 'package.json'), 'utf8'));
  const config = JSON.parse(fs.readFileSync(path.join(desktopDir, 'src-tauri/tauri.conf.json'), 'utf8'));
  const cargo = fs.readFileSync(path.join(desktopDir, 'src-tauri/Cargo.toml'), 'utf8');
  const cargoVersion = cargo.match(/^version\s*=\s*"([^"]+)"/m)?.[1];
  return releaseVersion(process.env.RELEASE_TAG, [pkg.version, config.version, cargoVersion]);
}

function main() {
  const [command, output] = process.argv.slice(2);
  const version = readVersion();
  if (command === 'config') {
    if (!output) throw new Error('Usage: release.mjs config <output.json>');
    const config = createReleaseConfig({
      publicKey: process.env.BUBAI_UPDATER_PUBLIC_KEY,
      endpoint: process.env.BUBAI_UPDATER_ENDPOINT,
    });
    fs.writeFileSync(output, JSON.stringify(config, null, 2) + '\n');
    console.log(`[release] Validated desktop ${version}; updater build configuration written.`);
    return;
  }
  if (command === 'manifest') {
    if (!output) throw new Error('Usage: release.mjs manifest <bundle-directory>');
    const macosDir = path.join(output, 'macos');
    const archives = fs.readdirSync(macosDir).filter(name => name.endsWith('.app.tar.gz'));
    if (archives.length !== 1) throw new Error('Expected exactly one Universal updater archive.');
    const signature = fs.readFileSync(path.join(macosDir, archives[0] + '.sig'), 'utf8');
    const manifest = createUpdateManifest({
      version, repository: process.env.GITHUB_REPOSITORY, tag: process.env.RELEASE_TAG,
      archiveName: archives[0], signature,
    });
    fs.writeFileSync(path.join(output, 'latest.json'), JSON.stringify(manifest, null, 2) + '\n');
    console.log(`[release] Generated latest.json for both macOS architectures (${version}).`);
    return;
  }
  throw new Error('Expected config or manifest command.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main();
