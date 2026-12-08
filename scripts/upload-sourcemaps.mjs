#!/usr/bin/env node
/**
 * Uploads hidden JS/Hermes SourceMap (*.map) files from a build directory
 * to BubAI Telemetry Gateway (`POST <TELEMETRY_URL>/v1/sourcemaps`) so they are
 * stored in private R2 and never exposed on public CDN.
 *
 * Usage:
 *   node scripts/upload-sourcemaps.mjs \
 *     --dir apps/web/dist \
 *     --release bubai-web@0.1.0 \
 *     --url https://telemetry.bubai.app \
 *     --token "$TELEMETRY_CI_TOKEN"
 *
 * Options:
 *   --dir <path>                 Directory to scan recursively for *.map (env: SOURCEMAP_DIR)
 *   --release <release>          Release identifier matching Sentry SDK release (env: TELEMETRY_RELEASE)
 *   --url <telemetryUrl>         Telemetry gateway base URL (env: TELEMETRY_URL)
 *   --token <ciToken>            Bearer token matching TELEMETRY_CI_TOKEN (env: TELEMETRY_CI_TOKEN)
 *   --dry-run                    Print files that would be uploaded without making HTTP calls
 *   --delete-after-upload        Delete local .map files after confirmed 201 upload
 */

import fs from 'node:fs/promises';
import path from 'node:path';

function parseArgs(argv) {
  const args = {
    dir: process.env.SOURCEMAP_DIR || '',
    release: process.env.TELEMETRY_RELEASE || '',
    url: process.env.TELEMETRY_URL || '',
    token: process.env.TELEMETRY_CI_TOKEN || '',
    dryRun: false,
    deleteAfterUpload: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dir' && argv[i + 1]) {
      args.dir = argv[++i];
    } else if (arg === '--release' && argv[i + 1]) {
      args.release = argv[++i];
    } else if (arg === '--url' && argv[i + 1]) {
      args.url = argv[++i];
    } else if (arg === '--token' && argv[i + 1]) {
      args.token = argv[++i];
    } else if (arg === '--dry-run') {
      args.dryRun = true;
    } else if (arg === '--delete-after-upload') {
      args.deleteAfterUpload = true;
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node scripts/upload-sourcemaps.mjs --dir <distDir> --release <release> --url <telemetryUrl> --token <ciToken> [--dry-run] [--delete-after-upload]',
      );
      process.exit(0);
    }
  }

  return args;
}

async function walkMapFiles(dir, baseDir = dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const results = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...(await walkMapFiles(full, baseDir)));
    } else if (entry.isFile() && entry.name.endsWith('.map')) {
      const rel = path.relative(baseDir, full).split(path.sep).join('/');
      results.push({ full, rel });
    }
  }
  return results;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.dir || !args.release) {
    console.error('Error: --dir and --release are required.');
    process.exit(1);
  }
  if (!args.dryRun && (!args.url || !args.token)) {
    console.error('Error: --url and --token (or TELEMETRY_URL / TELEMETRY_CI_TOKEN) are required.');
    process.exit(1);
  }

  const distDir = path.resolve(args.dir);
  const mapFiles = await walkMapFiles(distDir);
  if (mapFiles.length === 0) {
    console.error(`Error: no *.map files found under ${distDir}`);
    process.exit(1);
  }

  const endpoint = `${args.url.replace(/\/+$/, '')}/v1/sourcemaps`;
  let totalBytes = 0;
  let uploadedCount = 0;

  for (const file of mapFiles) {
    const body = await fs.readFile(file.full);
    totalBytes += body.byteLength;

    if (args.dryRun) {
      console.log(`[dry-run] ${args.release} :: ${file.rel} (${(body.byteLength / 1024).toFixed(1)} KiB)`);
      uploadedCount += 1;
      continue;
    }

    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${args.token}`,
        'Content-Type': 'application/json',
        'X-Telemetry-Release': args.release,
        'X-Telemetry-Filename': file.rel,
      },
      body,
    });

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`Upload failed for ${file.rel} (${res.status}): ${text}`);
    }

    const data = await res.json();
    console.log(`[uploaded] ${file.rel} -> ${data.key} (${(data.bytes / 1024).toFixed(1)} KiB)`);
    uploadedCount += 1;

    if (args.deleteAfterUpload) {
      await fs.unlink(file.full);
    }
  }

  console.log(
    `${args.dryRun ? '[dry-run] Found' : 'Successfully uploaded'} ${uploadedCount} sourcemap(s) (${(totalBytes / 1024).toFixed(1)} KiB) for release ${args.release}.`,
  );
}

main().catch((err) => {
  console.error('[upload-sourcemaps] Error:', err instanceof Error ? err.message : err);
  process.exit(1);
});
