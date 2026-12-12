#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');
const i18nPkgRoot = join(repoRoot, 'packages', 'i18n');
const localesRoot = join(i18nPkgRoot, 'locales');

const STRICT_HARDCODED = process.argv.includes('--strict-hardcoded');
const STRICT_ALL_LOCALES = process.argv.includes('--strict-all-locales');

// Tier-1 locales are strictly enforced on every commit.
// Tier-2 locales inherit missing keys from fallback (zh-TW -> zh-CN -> en, others -> en)
// in build-locales.mjs and runtime i18next, unless --strict-all-locales is passed (pre-release).
const TIER1_LOCALES = new Set(['en', 'zh-CN']);

// Rust desktop (`apps/desktop/src-tauri/src/i18n.rs`) embeds `locales/*/desktop.json`
// directly into structs with required fields, so `desktop` stays strict across all 10 locales.
const STRICT_ALL_LOCALES_NAMESPACES = new Set(['desktop']);

const SUPPORTED_LOCALES = [
  'en',
  'zh-CN',
  'zh-TW',
  'ja',
  'ko',
  'es',
  'fr',
  'de',
  'pt-BR',
  'ru',
];

const I18N_NAMESPACES = [
  'common',
  'auth',
  'chat',
  'agents',
  'settings',
  'desktop',
  'server',
];

async function loadIntlMessageFormat() {
  const pkgRequire = createRequire(join(i18nPkgRoot, 'package.json'));
  const resolvedEntry = pkgRequire.resolve('intl-messageformat');
  const mod = await import(pathToFileURL(resolvedEntry).href);
  return mod.IntlMessageFormat ?? mod.default;
}

function flattenLeaves(obj, prefix = '', out = new Map(), errors = [], ctx = '') {
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) {
    errors.push(`${ctx}: expected JSON object at "${prefix || '<root>'}"`);
    return out;
  }

  for (const [key, value] of Object.entries(obj)) {
    const fullKey = prefix ? `${prefix}.${key}` : key;
    if (typeof value === 'string') {
      out.set(fullKey, value);
    } else if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      flattenLeaves(value, fullKey, out, errors, ctx);
    } else {
      errors.push(
        `${ctx}: invalid leaf type at "${fullKey}" (expected string or plain object)`,
      );
    }
  }
  return out;
}

function collectIcuVariables(astNodes, vars = new Set()) {
  if (!Array.isArray(astNodes)) return vars;
  for (const node of astNodes) {
    if (!node || typeof node !== 'object') continue;
    // @formatjs/icu-messageformat-parser TYPE enum:
    // 0: literal, 1: argument, 2: number, 3: date, 4: time,
    // 5: select, 6: plural, 7: pound, 8: tag
    if (
      node.type === 1 ||
      node.type === 2 ||
      node.type === 3 ||
      node.type === 4 ||
      node.type === 5 ||
      node.type === 6 ||
      node.type === 8
    ) {
      if (typeof node.value === 'string' && node.value.length > 0) {
        vars.add(node.value);
      }
    }
    if (node.options && typeof node.options === 'object') {
      for (const option of Object.values(node.options)) {
        if (option && Array.isArray(option.value)) {
          collectIcuVariables(option.value, vars);
        }
      }
    }
    if (Array.isArray(node.children)) {
      collectIcuVariables(node.children, vars);
    }
  }
  return vars;
}

function walkSourceFiles(dir, files = []) {
  if (!existsSync(dir)) return files;
  const entries = readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (
      entry.name === 'node_modules' ||
      entry.name === 'dist' ||
      entry.name === '.git' ||
      entry.name === 'generated'
    ) {
      continue;
    }
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkSourceFiles(fullPath, files);
    } else if (entry.isFile()) {
      const ext = extname(entry.name);
      if (['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'].includes(ext)) {
        files.push(fullPath);
      }
    }
  }
  return files;
}

function scanHardcodedLocaleFormats() {
  const targetDirs = [
    join(repoRoot, 'apps', 'web', 'src'),
    join(repoRoot, 'apps', 'mobile', 'app'),
    join(repoRoot, 'apps', 'mobile', 'src'),
    join(repoRoot, 'apps', 'api', 'src'),
    join(repoRoot, 'packages', 'chat-client', 'src'),
  ];

  const pattern =
    /(?:\.toLocale(?:Date|Time)?String|Intl\.(?:DateTimeFormat|NumberFormat|RelativeTimeFormat|Collator|ListFormat|PluralRules))\s*\(\s*['"]([a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*)['"]/g;

  const findings = [];

  for (const dir of targetDirs) {
    const files = walkSourceFiles(dir);
    for (const filePath of files) {
      const content = readFileSync(filePath, 'utf8');
      const lines = content.split('\n');
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        pattern.lastIndex = 0;
        let match;
        while ((match = pattern.exec(line)) !== null) {
          findings.push({
            file: relative(repoRoot, filePath),
            line: i + 1,
            snippet: match[0],
            locale: match[1],
          });
        }
      }
    }
  }

  return findings;
}

function scanMissingNamespacedKeys(enLeavesByNs) {
  const targetDirs = [
    join(repoRoot, 'apps', 'web', 'src'),
    join(repoRoot, 'apps', 'mobile', 'src'),
    join(repoRoot, 'apps', 'mobile', 'app'),
    join(repoRoot, 'apps', 'api', 'src'),
    join(repoRoot, 'packages', 'chat-client', 'src'),
  ];

  const nsPattern = I18N_NAMESPACES.join('|');
  const pattern = new RegExp(
    `(?:^|[^A-Za-z0-9_$.])(?:i18n\\.t|translate|tr|t)\\s*\\(\\s*(['"])(${nsPattern}):([A-Za-z0-9_.-]+)\\1`,
    'g',
  );

  const missing = [];
  let totalRefs = 0;

  for (const dir of targetDirs) {
    const files = walkSourceFiles(dir);
    for (const filePath of files) {
      const content = readFileSync(filePath, 'utf8');
      pattern.lastIndex = 0;
      let match;
      while ((match = pattern.exec(content)) !== null) {
        totalRefs += 1;
        const ns = match[2];
        const key = match[3];
        const enLeaves = enLeavesByNs.get(ns);
        if (!enLeaves || !enLeaves.has(key)) {
          const line = content.slice(0, match.index).split('\n').length;
          missing.push({
            file: relative(repoRoot, filePath),
            line,
            ns,
            key,
          });
        }
      }
    }
  }

  return { totalRefs, missing };
}

function collectDocSlugs(rootDir, currentDir = rootDir, slugs = new Set()) {
  if (!existsSync(currentDir)) return slugs;
  const entries = readdirSync(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = join(currentDir, entry.name);
    if (entry.isDirectory()) {
      collectDocSlugs(rootDir, fullPath, slugs);
    } else if (entry.isFile()) {
      const ext = extname(entry.name).toLowerCase();
      if (ext === '.md' || ext === '.mdx') {
        const rel = relative(rootDir, fullPath)
          .replace(/\\/g, '/')
          .replace(/\.(md|mdx)$/i, '');
        slugs.add(rel);
      }
    }
  }
  return slugs;
}

async function main() {
  const IntlMessageFormat = await loadIntlMessageFormat();
  const errors = [];
  const warnings = [];

  // 1 & 2. Validate 10 locales × 7 namespaces, key parity, non-empty, ICU syntax & variables
  const enLeavesByNs = new Map();
  const enVarsByNs = new Map();
  let totalEntriesChecked = 0;
  let totalFilesChecked = 0;

  // Load English baseline first
  for (const ns of I18N_NAMESPACES) {
    const enPath = join(localesRoot, 'en', `${ns}.json`);
    if (!existsSync(enPath)) {
      errors.push(`Missing baseline file: ${relative(repoRoot, enPath)}`);
      continue;
    }
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(enPath, 'utf8'));
    } catch (err) {
      errors.push(
        `Invalid JSON in ${relative(repoRoot, enPath)}: ${err.message}`,
      );
      continue;
    }

    const leaves = flattenLeaves(
      parsed,
      '',
      new Map(),
      errors,
      `en/${ns}.json`,
    );
    enLeavesByNs.set(ns, leaves);

    const varsMap = new Map();
    for (const [key, value] of leaves.entries()) {
      if (value.trim().length === 0) {
        errors.push(`Empty value at en/${ns}:${key}`);
      }
      try {
        const mf = new IntlMessageFormat(value, 'en');
        const vars = [...collectIcuVariables(mf.getAst())].sort();
        varsMap.set(key, vars);
      } catch (err) {
        errors.push(`Invalid ICU syntax at en/${ns}:${key}: ${err.message}`);
      }
    }
    enVarsByNs.set(ns, varsMap);
  }

  for (const locale of SUPPORTED_LOCALES) {
    for (const ns of I18N_NAMESPACES) {
      const filePath = join(localesRoot, locale, `${ns}.json`);
      if (!existsSync(filePath)) {
        errors.push(`Missing locale file: ${relative(repoRoot, filePath)}`);
        continue;
      }
      totalFilesChecked += 1;

      let parsed;
      try {
        parsed = JSON.parse(readFileSync(filePath, 'utf8'));
      } catch (err) {
        errors.push(
          `Invalid JSON in ${relative(repoRoot, filePath)}: ${err.message}`,
        );
        continue;
      }

      const leaves = flattenLeaves(
        parsed,
        '',
        new Map(),
        errors,
        `${locale}/${ns}.json`,
      );
      const enLeaves = enLeavesByNs.get(ns);
      const enVars = enVarsByNs.get(ns);

      if (enLeaves) {
        const enforceMissingKeys =
          STRICT_ALL_LOCALES ||
          TIER1_LOCALES.has(locale) ||
          STRICT_ALL_LOCALES_NAMESPACES.has(ns);
        const missingTier2Keys = [];
        for (const enKey of enLeaves.keys()) {
          if (!leaves.has(enKey)) {
            if (enforceMissingKeys) {
              errors.push(`Missing key in ${locale}/${ns}: "${enKey}"`);
            } else {
              missingTier2Keys.push(enKey);
            }
          }
        }
        if (missingTier2Keys.length > 0) {
          const sample = missingTier2Keys.slice(0, 5).join(', ');
          const extra =
            missingTier2Keys.length > 5
              ? ` (+${missingTier2Keys.length - 5} more)`
              : '';
          warnings.push(
            `Tier-2 fallback: ${locale}/${ns} missing ${missingTier2Keys.length} key(s) [${sample}${extra}] (inherits fallback at build/runtime; run --strict-all-locales before release)`,
          );
        }
        for (const key of leaves.keys()) {
          if (!enLeaves.has(key)) {
            errors.push(`Extra key in ${locale}/${ns}: "${key}"`);
          }
        }
      }

      for (const [key, value] of leaves.entries()) {
        totalEntriesChecked += 1;
        if (value.trim().length === 0) {
          errors.push(`Empty string at ${locale}/${ns}:${key}`);
          continue;
        }
        try {
          const mf = new IntlMessageFormat(value, locale);
          const vars = [...collectIcuVariables(mf.getAst())].sort();
          if (enVars && enVars.has(key)) {
            const expectedVars = enVars.get(key);
            if (
              vars.length !== expectedVars.length ||
              vars.some((v, idx) => v !== expectedVars[idx])
            ) {
              errors.push(
                `ICU variable mismatch at ${locale}/${ns}:${key}: expected [${expectedVars.join(', ')}], got [${vars.join(', ')}]`,
              );
            }
          }
        } catch (err) {
          errors.push(
            `Invalid ICU syntax at ${locale}/${ns}:${key}: ${err.message}`,
          );
        }
      }
    }
  }

  // 3. Scan hardcoded locale formatting
  const hardcodedFindings = scanHardcodedLocaleFormats();
  if (hardcodedFindings.length > 0) {
    const header = `Found ${hardcodedFindings.length} hardcoded locale format call(s) across app/package sources:`;
    const sampleLines = hardcodedFindings
      .slice(0, 20)
      .map((f) => `  - ${f.file}:${f.line} (${f.snippet})`);
    const more =
      hardcodedFindings.length > 20
        ? `\n  ... and ${hardcodedFindings.length - 20} more`
        : '';
    const detail = `${header}\n${sampleLines.join('\n')}${more}`;
    if (STRICT_HARDCODED) {
      errors.push(detail);
    } else {
      warnings.push(detail);
    }
  }

  // 4. Scan static namespaced translation calls against en baseline
  const { totalRefs: totalStaticKeyRefs, missing: missingStaticKeys } =
    scanMissingNamespacedKeys(enLeavesByNs);
  for (const item of missingStaticKeys) {
    errors.push(
      `Missing i18n key referenced at ${item.file}:${item.line} -> "${item.ns}:${item.key}" (not found in en/${item.ns}.json)`,
    );
  }

  // 5. Optional docs / docs-zh slug symmetry check (read-only)
  const docsEnDir = join(repoRoot, 'apps', 'docs', 'src', 'content', 'docs');
  const docsZhDir = join(repoRoot, 'apps', 'docs', 'src', 'content', 'docs-zh');
  if (existsSync(docsZhDir) && statSync(docsZhDir).isDirectory()) {
    const enSlugs = collectDocSlugs(docsEnDir);
    const zhSlugs = collectDocSlugs(docsZhDir);
    const missingInZh = [...enSlugs].filter((s) => !zhSlugs.has(s)).sort();
    const extraInZh = [...zhSlugs].filter((s) => !enSlugs.has(s)).sort();
    if (missingInZh.length > 0) {
      errors.push(
        `Docs slug mismatch: ${missingInZh.length} page(s) missing in docs-zh: ${missingInZh.slice(0, 10).join(', ')}`,
      );
    }
    if (extraInZh.length > 0) {
      errors.push(
        `Docs slug mismatch: ${extraInZh.length} extra page(s) in docs-zh: ${extraInZh.slice(0, 10).join(', ')}`,
      );
    }
  }

  // Output summary
  const modeLabel = STRICT_ALL_LOCALES ? 'strict-all-locales' : 'tier-1-fast-path (en, zh-CN + desktop 10-locale)';
  console.log(
    `[i18n:check] Checked ${totalFilesChecked} locale files (${SUPPORTED_LOCALES.length} locales × ${I18N_NAMESPACES.length} namespaces, mode=${modeLabel}), ${totalEntriesChecked} ICU entries, ${totalStaticKeyRefs} static ns:key references.`,
  );

  if (warnings.length > 0) {
    console.warn('\n[i18n:check] Warnings:');
    for (const warning of warnings) {
      console.warn(warning);
    }
  }

  if (errors.length > 0) {
    console.error(`\n[i18n:check] Failed with ${errors.length} error(s):`);
    for (const error of errors.slice(0, 50)) {
      console.error(`  ✗ ${error}`);
    }
    if (errors.length > 50) {
      console.error(`  ... and ${errors.length - 50} more error(s).`);
    }
    process.exit(1);
  }

  console.log('[i18n:check] All i18n checks passed.');
}

main().catch((err) => {
  console.error('[i18n:check] Unexpected error:', err);
  process.exit(1);
});
