#!/usr/bin/env node
/**
 * Compile apps/cli/src/index.ts into standalone native macOS sidecar binary(ies)
 * for Tauri v2 externalBin (`apps/desktop/src-tauri/binaries/bub-{target-triple}`).
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(__dirname, '..');
const repoRoot = path.resolve(desktopDir, '../..');
const cliEntry = path.join(repoRoot, 'apps/cli/src/index.ts');
const outDir = path.join(desktopDir, 'src-tauri/binaries');

const universal = process.argv.includes('--universal');
if (process.platform !== 'darwin') throw new Error('Build the macOS sidecar on a macOS host.');
const hostArch = os.arch() === 'arm64' ? 'aarch64' : 'x86_64';

const targets = universal
  ? [
      { bunTarget: 'bun-darwin-arm64', tauriTriple: 'aarch64-apple-darwin' },
      { bunTarget: 'bun-darwin-x64-baseline', tauriTriple: 'x86_64-apple-darwin' },
    ]
  : [
      {
        bunTarget: hostArch === 'aarch64' ? 'bun-darwin-arm64' : 'bun-darwin-x64-baseline',
        tauriTriple: `${hostArch}-apple-darwin`,
      },
    ];

fs.mkdirSync(outDir, { recursive: true });

for (const { bunTarget, tauriTriple } of targets) {
  const outfile = path.join(outDir, `bub-${tauriTriple}`);
  console.log(`[build-sidecar] Compiling ${cliEntry} -> ${outfile} (${bunTarget})`);
  execFileSync(
    'bun',
    ['build', cliEntry, '--compile', '--minify', `--target=${bunTarget}`, `--outfile=${outfile}`],
    { cwd: repoRoot, stdio: 'inherit' },
  );
  fs.chmodSync(outfile, 0o755);
}

if (universal) {
  // Tauri's Universal bundle resolves externalBin with the universal target
  // suffix. Compiling two thin binaries alone does not provide that file.
  const outfile = path.join(outDir, 'bub-universal-apple-darwin');
  execFileSync('lipo', [
    '-create', ...targets.map(({ tauriTriple }) => path.join(outDir, `bub-${tauriTriple}`)),
    '-output', outfile,
  ], { stdio: 'inherit' });
  fs.chmodSync(outfile, 0o755);
  execFileSync('lipo', [outfile, '-verify_arch', 'arm64', 'x86_64'], { stdio: 'inherit' });
  // lipo invalidates the thin binaries' ad-hoc signatures. Developer ID signing
  // happens later inside Tauri's bundle, before notarization.
  execFileSync('codesign', ['--force', '--sign', '-', outfile], { stdio: 'inherit' });
}

console.log(`[build-sidecar] Done (${targets.length} binary target(s) built).`);
