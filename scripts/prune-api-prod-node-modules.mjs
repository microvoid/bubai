#!/usr/bin/env node
/**
 * Prunes unused non-server optional peer dependency subtrees (React Native,
 * Expo, Prisma CLI/Studio/Dev, Drizzle, Vite/Vitest, TypeScript/esbuild) from a
 * production `@bubai/api` pnpm `node_modules` install, and ensures workspace
 * packages that declare runtime `peerDependencies` (e.g. `better-auth`, `zod`,
 * `@better-auth/api-key`) have version-matched symlinks in their own
 * `node_modules/` after `--prod` omits their `devDependencies`.
 *
 * Walks the real symlink graph starting from `apps/api` and its workspace
 * runtime packages so only verified unreachable `.pnpm/*` entries are removed.
 */
import fs from 'node:fs';
import path from 'node:path';

const WORKSPACE_ROOTS = [
  'apps/api',
  'packages/auth',
  'packages/better-auth-bot',
  'packages/better-auth-llm-gateway',
  'packages/db',
  'packages/bot-adapters',
  'packages/chat-client',
  'packages/i18n',
  'packages/telemetry',
];

const SKIP_EXACT = new Set([
  'react',
  'react-dom',
  'react-native',
  'react-devtools-core',
  'expo',
  'prisma',
  'drizzle-orm',
  'drizzle-kit',
  'vitest',
  'vite',
  'typescript',
  'tsx',
  'esbuild',
  '@better-auth/drizzle-adapter',
]);

const SKIP_PREFIXES = [
  'expo-',
  '@expo/',
  '@react-native/',
  '@prisma/studio-',
  '@prisma/dev',
  '@prisma/engines',
  '@prisma/config',
  '@esbuild/',
  '@vitest/',
];

export function shouldSkipOptionalPeer(pkgName) {
  if (SKIP_EXACT.has(pkgName)) return true;
  return SKIP_PREFIXES.some((prefix) => pkgName.startsWith(prefix));
}

function listPackageEntries(nodeModulesDir) {
  if (!fs.existsSync(nodeModulesDir)) return [];
  const results = [];
  for (const dirent of fs.readdirSync(nodeModulesDir, { withFileTypes: true })) {
    if (dirent.name.startsWith('.')) continue;
    const full = path.join(nodeModulesDir, dirent.name);
    if (dirent.name.startsWith('@')) {
      if (!dirent.isDirectory()) continue;
      for (const sub of fs.readdirSync(full, { withFileTypes: true })) {
        results.push({
          pkgName: `${dirent.name}/${sub.name}`,
          linkPath: path.join(full, sub.name),
        });
      }
    } else {
      results.push({ pkgName: dirent.name, linkPath: full });
    }
  }
  return results;
}

function resolvePnpmStoreEntry(linkPath, pnpmDirReal) {
  try {
    const resolved = fs.realpathSync(linkPath);
    if (!resolved.startsWith(pnpmDirReal + path.sep)) return null;
    const rel = resolved.slice(pnpmDirReal.length + 1);
    const entryName = rel.split(path.sep)[0];
    if (!entryName || entryName === 'node_modules') return null;
    return entryName;
  } catch {
    return null;
  }
}

function readPackageVersion(pkgDir) {
  try {
    const raw = fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8');
    return JSON.parse(raw).version ?? null;
  } catch {
    return null;
  }
}

function normalizeExactVersion(spec) {
  return String(spec || '').trim().replace(/^[\^~>=<=\s]+/, '');
}

function linkWorkspacePeerDependencies(rootDir, pnpmDirReal) {
  // Collect installed package targets from workspace node_modules:
  // pkgName -> Array<{ version: string | null, realDir: string }>
  const installedByName = new Map();
  for (const relWorkspace of WORKSPACE_ROOTS) {
    const nmDir = path.join(rootDir, relWorkspace, 'node_modules');
    for (const { pkgName, linkPath } of listPackageEntries(nmDir)) {
      if (shouldSkipOptionalPeer(pkgName)) continue;
      try {
        const realDir = fs.realpathSync(linkPath);
        if (!realDir.startsWith(pnpmDirReal + path.sep)) continue;
        const version = readPackageVersion(realDir);
        const list = installedByName.get(pkgName) ?? [];
        if (!list.some((item) => item.realDir === realDir)) {
          list.push({ version, realDir });
          installedByName.set(pkgName, list);
        }
      } catch {
        // ignore broken links
      }
    }
  }

  let linkedPeers = 0;
  for (const relWorkspace of WORKSPACE_ROOTS) {
    const pkgJsonPath = path.join(rootDir, relWorkspace, 'package.json');
    if (!fs.existsSync(pkgJsonPath)) continue;
    const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
    const peers = pkg.peerDependencies ?? {};
    const optionalPeers = pkg.peerDependenciesMeta ?? {};
    for (const [peerName, versionSpec] of Object.entries(peers)) {
      if (optionalPeers[peerName]?.optional) continue;
      if (shouldSkipOptionalPeer(peerName)) continue;
      const targetLink = path.join(rootDir, relWorkspace, 'node_modules', ...peerName.split('/'));
      if (fs.existsSync(targetLink)) continue;

      const candidates = installedByName.get(peerName) ?? [];
      if (candidates.length === 0) continue;
      const desired = normalizeExactVersion(versionSpec);
      const exact = candidates.find((c) => c.version === desired);
      const majorMatch =
        exact ??
        candidates.find(
          (c) => c.version && desired && c.version.split('.')[0] === desired.split('.')[0],
        );
      const chosen = majorMatch ?? candidates[0];
      fs.mkdirSync(path.dirname(targetLink), { recursive: true });
      const relTarget = path.relative(path.dirname(targetLink), chosen.realDir);
      fs.symlinkSync(relTarget, targetLink, 'dir');
      linkedPeers += 1;
    }
  }
  return linkedPeers;
}

function cleanDanglingSymlinks(nodeModulesDir) {
  if (!fs.existsSync(nodeModulesDir)) return;
  for (const { linkPath } of listPackageEntries(nodeModulesDir)) {
    try {
      const stat = fs.lstatSync(linkPath);
      if (stat.isSymbolicLink() && !fs.existsSync(linkPath)) {
        fs.unlinkSync(linkPath);
      }
    } catch {
      // ignore
    }
  }
  // Clean empty @scope directories left behind
  for (const dirent of fs.readdirSync(nodeModulesDir, { withFileTypes: true })) {
    if (!dirent.name.startsWith('@') || !dirent.isDirectory()) continue;
    const scopeDir = path.join(nodeModulesDir, dirent.name);
    try {
      if (fs.readdirSync(scopeDir).length === 0) {
        fs.rmdirSync(scopeDir);
      }
    } catch {
      // ignore
    }
  }
}

export function pruneApiProdNodeModules(rootDir = process.cwd()) {
  const pnpmDir = path.join(rootDir, 'node_modules', '.pnpm');
  if (!fs.existsSync(pnpmDir)) {
    throw new Error(`Missing pnpm store directory: ${pnpmDir}`);
  }
  const pnpmDirReal = fs.realpathSync(pnpmDir);
  const linkedPeers = linkWorkspacePeerDependencies(rootDir, pnpmDirReal);
  const kept = new Set();
  const queue = [];

  const enqueue = (entryName) => {
    if (!entryName || kept.has(entryName)) return;
    kept.add(entryName);
    queue.push(entryName);
  };

  for (const relWorkspace of WORKSPACE_ROOTS) {
    const nmDir = path.join(rootDir, relWorkspace, 'node_modules');
    for (const { pkgName, linkPath } of listPackageEntries(nmDir)) {
      if (shouldSkipOptionalPeer(pkgName)) continue;
      enqueue(resolvePnpmStoreEntry(linkPath, pnpmDirReal));
    }
  }

  while (queue.length > 0) {
    const entryName = queue.shift();
    const nmDir = path.join(pnpmDirReal, entryName, 'node_modules');
    for (const { pkgName, linkPath } of listPackageEntries(nmDir)) {
      if (shouldSkipOptionalPeer(pkgName)) continue;
      enqueue(resolvePnpmStoreEntry(linkPath, pnpmDirReal));
    }
  }

  let total = 0;
  let removed = 0;
  for (const dirent of fs.readdirSync(pnpmDirReal, { withFileTypes: true })) {
    if (!dirent.isDirectory() || dirent.name === 'node_modules') continue;
    total += 1;
    if (!kept.has(dirent.name)) {
      fs.rmSync(path.join(pnpmDirReal, dirent.name), { recursive: true, force: true });
      removed += 1;
    }
  }

  // Remove any dangling symlinks pointing to pruned store entries
  cleanDanglingSymlinks(path.join(rootDir, 'node_modules'));
  cleanDanglingSymlinks(path.join(pnpmDirReal, 'node_modules'));
  for (const relWorkspace of WORKSPACE_ROOTS) {
    cleanDanglingSymlinks(path.join(rootDir, relWorkspace, 'node_modules'));
  }
  for (const entryName of kept) {
    cleanDanglingSymlinks(path.join(pnpmDirReal, entryName, 'node_modules'));
  }

  return { kept: kept.size, total, removed, linkedPeers };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const targetDir = process.argv[2] ? path.resolve(process.argv[2]) : process.cwd();
  const result = pruneApiProdNodeModules(targetDir);
  console.log(
    `[prune-api-prod] kept ${result.kept}/${result.total} .pnpm packages (removed ${result.removed}, linkedPeers ${result.linkedPeers}) in ${targetDir}`,
  );
}
