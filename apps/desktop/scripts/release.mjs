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

function validateAssetName(name) {
  if (!name || path.basename(name) !== name) {
    throw new Error(`Invalid updater asset filename: ${name}`);
  }
}

function downloadUrl(repository, tag, filename) {
  return `https://github.com/${repository}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(filename)}`;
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
    url: downloadUrl(repository, tag, archiveName),
  };
  return {
    version, notes: `BubAI Desktop ${version}`, pub_date: date.toISOString(),
    platforms: { 'darwin-aarch64': asset, 'darwin-x86_64': { ...asset } },
  };
}

export function createMultiPlatformManifest({ version, repository, tag, assets, date = new Date() }) {
  releaseVersion(tag, [version]);
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository) || repository.includes('..')) {
    throw new Error('GITHUB_REPOSITORY must identify an owner/repository.');
  }
  const platforms = {};
  if (assets.macos) {
    validateAssetName(assets.macos.filename);
    if (!assets.macos.signature?.trim()) throw new Error('macOS updater signature is required.');
    const entry = {
      signature: assets.macos.signature.trim(),
      url: downloadUrl(repository, tag, assets.macos.filename),
    };
    platforms['darwin-aarch64'] = entry;
    platforms['darwin-x86_64'] = { ...entry };
  }
  if (assets.windows) {
    validateAssetName(assets.windows.filename);
    if (!assets.windows.signature?.trim()) throw new Error('Windows updater signature is required.');
    platforms['windows-x86_64'] = {
      signature: assets.windows.signature.trim(),
      url: downloadUrl(repository, tag, assets.windows.filename),
    };
  }
  if (assets.linux) {
    validateAssetName(assets.linux.filename);
    if (!assets.linux.signature?.trim()) throw new Error('Linux updater signature is required.');
    platforms['linux-x86_64'] = {
      signature: assets.linux.signature.trim(),
      url: downloadUrl(repository, tag, assets.linux.filename),
    };
  }
  if (Object.keys(platforms).length === 0) {
    throw new Error('At least one signed updater platform asset is required.');
  }
  return {
    version,
    notes: `BubAI Desktop ${version}`,
    pub_date: date.toISOString(),
    platforms,
  };
}

function readVersion() {
  const pkg = JSON.parse(fs.readFileSync(path.join(desktopDir, 'package.json'), 'utf8'));
  const config = JSON.parse(fs.readFileSync(path.join(desktopDir, 'src-tauri/tauri.conf.json'), 'utf8'));
  const cargo = fs.readFileSync(path.join(desktopDir, 'src-tauri/Cargo.toml'), 'utf8');
  const cargoVersion = cargo.match(/^version\s*=\s*"([^"]+)"/m)?.[1];
  return releaseVersion(process.env.RELEASE_TAG, [pkg.version, config.version, cargoVersion]);
}

function findSignedAsset(dir, predicate) {
  const files = fs.readdirSync(dir);
  const match = files.find(name => predicate(name) && files.includes(`${name}.sig`));
  if (!match) return null;
  const signature = fs.readFileSync(path.join(dir, `${match}.sig`), 'utf8').trim();
  if (!signature) throw new Error(`Empty signature file for ${match}`);
  return { filename: match, signature };
}

function main() {
  const [command, output, extra] = process.argv.slice(2);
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
  if (command === 'merge-manifest') {
    if (!output || !extra) throw new Error('Usage: release.mjs merge-manifest <assets-dir> <output-latest.json>');
    const assets = {
      macos: findSignedAsset(output, name => name.endsWith('.app.tar.gz')),
      windows: findSignedAsset(output, name => name.endsWith('-setup.exe') || name.endsWith('.nsis.zip')),
      linux: findSignedAsset(output, name => name.endsWith('.AppImage')),
    };
    const manifest = createMultiPlatformManifest({
      version,
      repository: process.env.GITHUB_REPOSITORY,
      tag: process.env.RELEASE_TAG,
      assets,
    });
    fs.writeFileSync(extra, JSON.stringify(manifest, null, 2) + '\n');
    console.log(`[release] Generated multi-platform latest.json (${Object.keys(manifest.platforms).join(', ')}) for ${version}.`);
    return;
  }
  throw new Error('Expected config, manifest, or merge-manifest command.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main();
