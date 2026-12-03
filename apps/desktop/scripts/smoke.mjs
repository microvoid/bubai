#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const desktopDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tauriDir = path.join(desktopDir, 'src-tauri');
const args = process.argv.slice(2);
const universal = args.includes('--universal');
const release = args.includes('--release');
const bundleIndex = args.indexOf('--bundle-dir');
const bundleDir = bundleIndex < 0 ? undefined : args[bundleIndex + 1];
if (bundleIndex >= 0 && (!bundleDir || bundleDir.startsWith('--'))) throw new Error('--bundle-dir needs a path.');
if (release && (!universal || !bundleDir)) throw new Error('--release requires --universal and --bundle-dir.');
if (process.platform !== 'darwin') throw new Error('Desktop smoke checks require macOS.');

function run(command, commandArgs, options = {}) {
  return execFileSync(command, commandArgs, { encoding: 'utf8', timeout: 30_000, ...options });
}

function requireFile(filename) {
  if (!fs.statSync(filename, { throwIfNoEntry: false })?.isFile()) throw new Error(`Missing file: ${filename}`);
}

function checkArchitectures(binary) {
  if (universal) run('lipo', [binary, '-verify_arch', 'arm64', 'x86_64']);
}

// Smoke checks must never activate or inspect the user's agents/credentials.
function checkSidecar(binary) {
  requireFile(binary);
  checkArchitectures(binary);
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'bubai-desktop-smoke-'));
  try {
    const env = { ...process.env, BUBAI_CONFIG_DIR: temp };
    const help = run(binary, ['--help'], { env });
    if (!help.includes('BubaiCLI')) throw new Error('Sidecar --help did not execute the bundled CLI.');
    const expected = JSON.parse(fs.readFileSync(path.join(desktopDir, '../cli/package.json'), 'utf8')).version;
    if (run(binary, ['--version'], { env }).trim() !== expected) throw new Error('Packaged sidecar version does not match apps/cli.');
    const statusRaw = run(binary, ['_desktop', 'status'], { env }).trim();
    if (JSON.parse(statusRaw) !== null) throw new Error(`Expected null _desktop status for empty dir, got: ${statusRaw}`);
    const listRaw = run(binary, ['_desktop', 'list'], { env }).trim();
    if (!Array.isArray(JSON.parse(listRaw))) throw new Error(`Expected JSON array from _desktop list, got: ${listRaw}`);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

for (const filename of [
  'Cargo.toml', 'tauri.conf.json', 'capabilities/default.json', 'entitlements.plist',
  'src/lib.rs', 'src/bridge_supervisor.rs', 'src/commands/auth.rs', 'src/commands/bridge.rs',
]) requireFile(path.join(tauriDir, filename));
const config = JSON.parse(fs.readFileSync(path.join(tauriDir, 'tauri.conf.json'), 'utf8'));
if (config.bundle?.externalBin?.[0] !== 'binaries/bub') throw new Error('Desktop bundle must include binaries/bub.');

const triple = universal ? 'universal-apple-darwin' : `${os.arch() === 'arm64' ? 'aarch64' : 'x86_64'}-apple-darwin`;
checkSidecar(path.join(tauriDir, 'binaries', `bub-${triple}`));
console.log(`[smoke] Sidecar ${triple}: CLI help/version${universal ? ' and both architectures' : ''} verified.`);

if (!bundleDir) {
  console.log('[smoke] No --bundle-dir supplied; application signing/notarization was not checked.');
} else {
  const app = path.join(bundleDir, 'macos', `${config.productName}.app`);
  const plist = path.join(app, 'Contents/Info.plist');
  requireFile(plist);
  const executable = run('plutil', ['-extract', 'CFBundleExecutable', 'raw', '-o', '-', plist]).trim();
  if (!executable || path.basename(executable) !== executable) throw new Error('Invalid bundle executable.');
  const main = path.join(app, 'Contents/MacOS', executable);
  requireFile(main);
  checkArchitectures(main);
  checkSidecar(path.join(app, 'Contents/MacOS/bub'));
  const smokeOut = run(main, ['--smoke-sidecar']).trim();
  if (!smokeOut.includes('[smoke-sidecar] OK')) {
    throw new Error(`Bundled app --smoke-sidecar failed: ${smokeOut}`);
  }
  run('codesign', ['--verify', '--deep', '--strict', app]);
  console.log('[smoke] Application structure, main->sidecar launch, packaged sidecar and code signature verified.');
  if (release) {
    // codesign writes metadata to stderr; the filename remains a positional argument.
    const metadata = run('sh', ['-c', 'exec codesign -d --verbose=4 "$1" 2>&1', 'codesign-metadata', app]);
    if (!metadata.includes('Authority=Developer ID Application:') || !/TeamIdentifier=[A-Z0-9]+/.test(metadata)) {
      throw new Error('Release app must be signed with Developer ID Application.');
    }
    run('spctl', ['--assess', '--type', 'execute', '--verbose=2', app]);
    run('xcrun', ['stapler', 'validate', app]);
    const dmgs = fs.readdirSync(path.join(bundleDir, 'dmg')).filter(name => name.endsWith('.dmg'));
    if (dmgs.length !== 1) throw new Error('Expected exactly one Universal DMG.');
    run('hdiutil', ['verify', path.join(bundleDir, 'dmg', dmgs[0])], { timeout: 60_000 });
    const archive = path.join(bundleDir, 'macos', `${config.productName}.app.tar.gz`);
    requireFile(archive);
    const signature = fs.readFileSync(archive + '.sig', 'utf8').trim();
    if (!signature) throw new Error('Updater signature is empty.');
    const manifest = JSON.parse(fs.readFileSync(path.join(bundleDir, 'latest.json'), 'utf8'));
    if (manifest.version !== config.version) throw new Error('Updater manifest version differs from app version.');
    for (const target of ['darwin-aarch64', 'darwin-x86_64']) {
      const asset = manifest.platforms?.[target];
      if (asset?.signature !== signature || !asset.url?.endsWith(`/${encodeURIComponent(path.basename(archive))}`)) {
        throw new Error(`Updater manifest is missing the signed Universal archive for ${target}.`);
      }
    }
    console.log('[smoke] Developer ID, Gatekeeper, notarization, DMG and signed update manifest verified.');
  }
}
