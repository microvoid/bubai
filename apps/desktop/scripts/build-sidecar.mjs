#!/usr/bin/env node
/**
 * Compile apps/cli/src/index.ts into standalone native sidecar binary(ies)
 * for Tauri v2 externalBin (`apps/desktop/src-tauri/binaries/bub-{target-triple}[.exe]`).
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
const platform = process.platform;
const hostArch = os.arch() === 'arm64' ? 'aarch64' : 'x86_64';
const windowsBun = platform === 'win32' ? process.env.BUBAI_BUN_COMPILE_EXECUTABLE_PATH : undefined;

if (universal && platform !== 'darwin') {
  throw new Error('--universal sidecar builds are only supported on macOS.');
}

function resolveTargets() {
  if (platform === 'darwin') {
    return universal
      ? [
          { bunTarget: 'bun-darwin-arm64', tauriTriple: 'aarch64-apple-darwin', ext: '' },
          { bunTarget: 'bun-darwin-x64-baseline', tauriTriple: 'x86_64-apple-darwin', ext: '' },
        ]
      : [
          {
            bunTarget: hostArch === 'aarch64' ? 'bun-darwin-arm64' : 'bun-darwin-x64-baseline',
            tauriTriple: `${hostArch}-apple-darwin`,
            ext: '',
          },
        ];
  }
  if (platform === 'win32') {
    return [{ bunTarget: 'bun-windows-x64-baseline', tauriTriple: 'x86_64-pc-windows-msvc', ext: '.exe' }];
  }
  if (platform === 'linux') {
    return [
      {
        bunTarget: hostArch === 'aarch64' ? 'bun-linux-arm64' : 'bun-linux-x64-baseline',
        tauriTriple: `${hostArch}-unknown-linux-gnu`,
        ext: '',
      },
    ];
  }
  throw new Error(`Unsupported sidecar build platform: ${platform}`);
}

const targets = resolveTargets();
fs.mkdirSync(outDir, { recursive: true });

const telemetryDefines = [
  ['__BUBAI_TELEMETRY_POSTHOG_KEY__', process.env.BUBAI_TELEMETRY_POSTHOG_KEY?.trim() || ''],
  ['__BUBAI_TELEMETRY_ENDPOINT__', process.env.BUBAI_TELEMETRY_ENDPOINT?.trim() || ''],
  ['__BUBAI_TELEMETRY_DIAGNOSTICS_TOKEN__', process.env.BUBAI_TELEMETRY_DIAGNOSTICS_TOKEN?.trim() || ''],
];

for (const { bunTarget, tauriTriple, ext } of targets) {
  const outfile = path.join(outDir, `bub-${tauriTriple}${ext}`);
  console.log(`[build-sidecar] Compiling ${cliEntry} -> ${outfile} (${bunTarget})`);
  // posthog-node references optional '@react-email/render' for email templates
  // (unused by the CLI); mark it external so Bun's standalone bundler succeeds.
  const args = [
    'build',
    cliEntry,
    '--compile',
    '--minify',
    `--target=${bunTarget}`,
    `--outfile=${outfile}`,
    '--external',
    '@react-email/render',
  ];
  for (const [name, value] of telemetryDefines) {
    args.push('--define', `${name}=${JSON.stringify(value)}`);
  }
  // Windows CI installs the baseline runtime directly, avoiding Bun's cross-target cache extraction.
  if (windowsBun) args.push(`--compile-executable-path=${windowsBun}`);
  execFileSync('bun', args, { cwd: repoRoot, stdio: 'inherit' });
  if (platform !== 'win32') fs.chmodSync(outfile, 0o755);
}

if (universal && platform === 'darwin') {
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
