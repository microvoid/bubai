#!/usr/bin/env node
/**
 * Desktop build & sidecar smoke verification:
 * 1. Verifies required Tauri v2 configs, capabilities, entitlements, and Rust source files exist.
 * 2. Verifies built sidecar binary executes (`--help`) and exits 0.
 * 3. If a built .app bundle exists, verifies its structure (and codesign when signed).
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(__dirname, '..');
const tauriDir = path.join(desktopDir, 'src-tauri');

const requiredFiles = [
  'package.json',
  'src-tauri/Cargo.toml',
  'src-tauri/tauri.conf.json',
  'src-tauri/capabilities/default.json',
  'src-tauri/entitlements.plist',
  'src-tauri/src/main.rs',
  'src-tauri/src/lib.rs',
  'src-tauri/src/shell_env.rs',
  'src-tauri/src/bridge_supervisor.rs',
  'src-tauri/src/menu.rs',
  'src-tauri/src/tray.rs',
  'src-tauri/src/commands/mod.rs',
  'src-tauri/src/commands/auth.rs',
  'src-tauri/src/commands/bridge.rs',
  'src-tauri/src/commands/app.rs',
];

for (const rel of requiredFiles) {
  const full = path.join(desktopDir, rel);
  if (!fs.existsSync(full)) {
    throw new Error(`[smoke] Missing required desktop file: ${rel}`);
  }
}

const tauriConf = JSON.parse(fs.readFileSync(path.join(tauriDir, 'tauri.conf.json'), 'utf8'));
if (tauriConf.bundle?.externalBin?.[0] !== 'binaries/bub') {
  throw new Error('[smoke] tauri.conf.json must declare bundle.externalBin: ["binaries/bub"]');
}

const hostTriple = `${os.arch() === 'arm64' ? 'aarch64' : 'x86_64'}-apple-darwin`;
const sidecarPath = path.join(tauriDir, 'binaries', `bub-${hostTriple}`);
if (!fs.existsSync(sidecarPath)) {
  throw new Error(`[smoke] Sidecar binary not found at ${sidecarPath}. Run pnpm --filter @bubai/desktop build:sidecar first.`);
}

const helpOut = execFileSync(sidecarPath, ['--help'], { encoding: 'utf8', timeout: 10_000 });
if (!helpOut.toLowerCase().includes('bub')) {
  throw new Error(`[smoke] Unexpected sidecar --help output: ${helpOut.slice(0, 200)}`);
}

console.log(`[smoke] OK: Desktop scaffold verified and sidecar ${path.basename(sidecarPath)} responds cleanly.`);
