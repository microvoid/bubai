#!/usr/bin/env node
/**
 * Uploads Vite web build static assets (apps/web/dist, excluding index.html)
 * to S3 / Cloudflare R2 under `<S3_PREFIX>/public/web/` (default `bubai/public/web/`).
 *
 * - Hashed files under `assets/` get `public, max-age=31536000, immutable`.
 * - Non-hashed public files get `public, max-age=3600`.
 * - `index.html` is intentionally skipped so the app container continues serving it
 *   (same-origin cookies, SPA fallback, instant version cutover).
 * - `*.map` hidden SourceMaps are intentionally skipped so they are never exposed
 *   on public CDN (uploaded to private R2 via `scripts/upload-sourcemaps.mjs`).
 *
 * Required env:
 *   S3_BUCKET, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY
 * Optional env:
 *   S3_ENDPOINT, S3_REGION (default "auto"), S3_PREFIX (default "bubai"),
 *   WEB_DIST_DIR (default "apps/web/dist"), WEB_CDN_SUBPREFIX (default "public/web")
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
// Resolve @aws-sdk/client-s3 from workspace apps/api dependencies (zero extra root deps)
const { PutObjectCommand, S3Client } = require(
  require.resolve('@aws-sdk/client-s3', { paths: [path.resolve('apps/api'), process.cwd()] }),
);

const MIME_BY_EXT = {
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.sh': 'text/x-shellscript; charset=utf-8',
  '.wasm': 'application/wasm',
};

function getContentType(filePath) {
  return MIME_BY_EXT[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
}

async function walk(dir, baseDir = dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await walk(full, baseDir)));
    } else if (entry.isFile()) {
      const rel = path.relative(baseDir, full).split(path.sep).join('/');
      files.push({ full, rel });
    }
  }
  return files;
}

async function main() {
  const bucket = process.env.S3_BUCKET?.trim();
  const accessKeyId = process.env.S3_ACCESS_KEY_ID?.trim();
  const secretAccessKey = process.env.S3_SECRET_ACCESS_KEY?.trim();
  const endpoint = process.env.S3_ENDPOINT?.trim() || undefined;
  const region = process.env.S3_REGION?.trim() || 'auto';
  const rootPrefix = (process.env.S3_PREFIX ?? 'bubai').trim().replace(/^\/+|\/+$/g, '');
  const subPrefix = (process.env.WEB_CDN_SUBPREFIX ?? 'public/web').trim().replace(/^\/+|\/+$/g, '');
  const distDir = path.resolve(process.env.WEB_DIST_DIR || 'apps/web/dist');
  const dryRun = process.argv.includes('--dry-run');

  if (!dryRun && (!bucket || !accessKeyId || !secretAccessKey)) {
    console.error('Error: S3_BUCKET, S3_ACCESS_KEY_ID, and S3_SECRET_ACCESS_KEY are required.');
    process.exit(1);
  }

  const allFiles = await walk(distDir);
  const uploadFiles = allFiles.filter((f) => f.rel !== 'index.html' && !f.rel.endsWith('.map'));
  if (uploadFiles.length === 0) {
    console.error(`Error: no static assets found under ${distDir}`);
    process.exit(1);
  }

  const keyPrefix = [rootPrefix, subPrefix].filter(Boolean).join('/');
  const client = dryRun
    ? null
    : new S3Client({
        region,
        endpoint,
        forcePathStyle: Boolean(endpoint),
        requestChecksumCalculation: 'WHEN_REQUIRED',
        responseChecksumValidation: 'WHEN_REQUIRED',
        credentials: { accessKeyId, secretAccessKey },
      });

  let totalBytes = 0;
  let uploadedCount = 0;
  const concurrency = Math.max(1, Number.parseInt(process.env.UPLOAD_CONCURRENCY || '16', 10) || 16);

  async function uploadOne(file) {
    const key = keyPrefix ? `${keyPrefix}/${file.rel}` : file.rel;
    const isHashedAsset = file.rel.startsWith('assets/');
    const cacheControl = isHashedAsset
      ? 'public, max-age=31536000, immutable'
      : file.rel.toLowerCase().endsWith('.sh')
        ? 'no-cache'
        : 'public, max-age=3600';
    const contentType = getContentType(file.rel);
    const body = await fs.readFile(file.full);
    totalBytes += body.length;

    if (dryRun) {
      if (uploadedCount < 10 || !isHashedAsset) {
        console.log(`[dry-run] ${key} (${body.length} B, ${contentType}, ${cacheControl})`);
      }
      uploadedCount++;
      return;
    }

    await client.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
        CacheControl: cacheControl,
      }),
    );
    uploadedCount++;
  }

  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, uploadFiles.length) }, async () => {
    while (cursor < uploadFiles.length) {
      const idx = cursor++;
      await uploadOne(uploadFiles[idx]);
    }
  });
  await Promise.all(workers);

  console.log(
    `${dryRun ? '[dry-run] Would upload' : 'Uploaded'} ${uploadedCount} file(s) (${(totalBytes / 1024).toFixed(1)} KiB) to ${keyPrefix}/`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
