#!/usr/bin/env node
/**
 * Pure Node (>= 22 ESM, zero external dependencies) CLI and helper library for
 * BubAI Mobile iOS TestFlight CI builds, signing configuration, IPA verification,
 * and App Store Connect API publishing.
 *
 * Subcommands:
 *   parse-tag <tag> [--github-output <path>]
 *   install-profile --base64-env <ENV> [--output-dir <dir>] [--expected-name <name>] [--expected-team <teamId>] [--github-output <path>]
 *   configure-ios --ios-dir <dir> --version <semver> --build <num> --team-id <teamId> --profile-name <name> --export-options <path> [--bundle-id com.bubai.app] [--signing-identity "Apple Distribution"]
 *   verify-ipa --ipa <path> --version <semver> --build <num> [--bundle-id com.bubai.app]
 *   asc-check --app-id <id> --version <semver> --build <num> [--fail-if-exists] [--github-output <path>]
 *   asc-publish --app-id <id> --version <semver> --build <num> [--group-id <uuid>] [--group-name "Bub AI Internal"] [--timeout-sec 1800] [--poll-sec 20] [--summary-file <path>]
 */

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ASC_BASE_URL = 'https://api.appstoreconnect.apple.com';
const DEFAULT_BUNDLE_ID = 'com.bubai.app';
const DEFAULT_SIGNING_IDENTITY = 'Apple Distribution';
const DEFAULT_GROUP_NAME = 'Bub AI Internal';
const DEFAULT_TIMEOUT_SEC = 1800;
const DEFAULT_POLL_SEC = 20;

const TAG_REGEX = /^ios-v(\d+\.\d+\.\d+)-(\d+)$/;
const SEMVER_REGEX = /^\d+\.\d+\.\d+$/;
const POSITIVE_INT_REGEX = /^[1-9]\d*$/;
const SAFE_UUID_REGEX = /^[0-9A-Za-z-]+$/;

// ---------------------------------------------------------------------------
// Tag & Value Validation
// ---------------------------------------------------------------------------

/**
 * Parses and validates an iOS TestFlight release tag (`ios-v<semver>-<build>`).
 * Requires `build` to be a canonical positive integer >= 1.
 */
export function parseTag(tag) {
  if (typeof tag !== 'string') {
    throw new Error(`Invalid iOS release tag: expected string, got ${typeof tag}`);
  }
  const match = TAG_REGEX.exec(tag);
  if (!match) {
    throw new Error(
      `Invalid iOS release tag "${tag}". Expected format: ios-v<major>.<minor>.<patch>-<build> (e.g. ios-v1.0.0-26).`,
    );
  }
  const [, version, build] = match;
  if (!POSITIVE_INT_REGEX.test(build)) {
    throw new Error(
      `Invalid build number "${build}" in tag "${tag}". Build number must be a positive integer >= 1 without leading zeros.`,
    );
  }
  const buildNumber = Number(build);
  if (!Number.isSafeInteger(buildNumber) || buildNumber < 1) {
    throw new Error(`Invalid build number "${build}" in tag "${tag}".`);
  }
  return {
    tag,
    version,
    build,
    buildNumber,
  };
}

function assertValidVersionAndBuild(version, build) {
  if (typeof version !== 'string' || !SEMVER_REGEX.test(version)) {
    throw new Error(`Invalid version "${version}". Expected semver X.Y.Z.`);
  }
  const buildStr = String(build ?? '');
  if (!POSITIVE_INT_REGEX.test(buildStr) || !Number.isSafeInteger(Number(buildStr))) {
    throw new Error(`Invalid build "${build}". Expected positive integer >= 1.`);
  }
  return { version, build: buildStr };
}

function appendGithubOutput(filePath, entries) {
  const lines = Object.entries(entries).map(([key, value]) => {
    const str = String(value ?? '');
    if (str.includes('\n') || str.includes('\r')) {
      throw new Error(`GitHub output value for "${key}" must not contain newlines.`);
    }
    return `${key}=${str}\n`;
  });
  fs.mkdirSync(path.dirname(path.resolve(filePath)), { recursive: true });
  fs.appendFileSync(filePath, lines.join(''), 'utf8');
}

// ---------------------------------------------------------------------------
// Pure JS XML Plist Parser & Surgical Editor
// ---------------------------------------------------------------------------

function decodeXmlEntities(text) {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_, entity) => {
    if (entity === 'amp') return '&';
    if (entity === 'lt') return '<';
    if (entity === 'gt') return '>';
    if (entity === 'quot') return '"';
    if (entity === 'apos') return "'";
    if (entity.startsWith('#x')) return String.fromCodePoint(Number.parseInt(entity.slice(2), 16));
    if (entity.startsWith('#')) return String.fromCodePoint(Number.parseInt(entity.slice(1), 10));
    return `&${entity};`;
  });
}

function escapeXml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Parses an Apple XML plist string into plain JavaScript values.
 */
export function parseXmlPlist(xmlText) {
  if (typeof xmlText !== 'string') {
    throw new Error('XML plist input must be a string.');
  }
  // Strip XML declaration, DOCTYPE, and comments before tokenizing
  const cleaned = xmlText
    .replace(/<\?xml[\s\S]*?\?>/gi, '')
    .replace(/<!DOCTYPE[\s\S]*?>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '');

  const plistOpen = /<plist\b[^>]*>/i.exec(cleaned);
  const plistCloseIdx = cleaned.lastIndexOf('</plist>');
  if (!plistOpen || plistCloseIdx === -1) {
    throw new Error('Invalid XML plist: missing <plist> root element.');
  }

  const body = cleaned.slice(plistOpen.index + plistOpen[0].length, plistCloseIdx);
  let pos = 0;

  function skipWs() {
    while (pos < body.length && /\s/.test(body[pos])) pos += 1;
  }

  function readTag() {
    skipWs();
    if (pos >= body.length || body[pos] !== '<') return null;
    const end = body.indexOf('>', pos);
    if (end === -1) throw new Error('Malformed XML plist: unclosed tag.');
    const raw = body.slice(pos + 1, end).trim();
    pos = end + 1;
    const isClosing = raw.startsWith('/');
    const isSelfClosing = raw.endsWith('/');
    const nameMatch = /^\/?\s*([A-Za-z0-9:_-]+)/.exec(raw);
    if (!nameMatch) throw new Error(`Malformed XML plist tag: <${raw}>`);
    return {
      name: nameMatch[1],
      isClosing,
      isSelfClosing,
    };
  }

  function readTextUntilClose(tagName) {
    const closeToken = `</${tagName}>`;
    const closeIdx = body.indexOf(closeToken, pos);
    if (closeIdx === -1) {
      throw new Error(`Malformed XML plist: missing ${closeToken}.`);
    }
    const text = body.slice(pos, closeIdx);
    pos = closeIdx + closeToken.length;
    return decodeXmlEntities(text);
  }

  function parseValue(tag) {
    if (!tag) throw new Error('Malformed XML plist: unexpected end of content.');
    if (tag.isClosing) {
      throw new Error(`Malformed XML plist: unexpected closing tag </${tag.name}>.`);
    }

    switch (tag.name) {
      case 'true':
        return true;
      case 'false':
        return false;
      case 'string':
        return tag.isSelfClosing ? '' : readTextUntilClose('string');
      case 'date':
        return tag.isSelfClosing ? '' : readTextUntilClose('date').trim();
      case 'data':
        return tag.isSelfClosing ? '' : readTextUntilClose('data').replace(/\s+/g, '');
      case 'integer': {
        const raw = tag.isSelfClosing ? '0' : readTextUntilClose('integer').trim();
        const num = Number(raw);
        return Number.isSafeInteger(num) ? num : raw;
      }
      case 'real': {
        const raw = tag.isSelfClosing ? '0' : readTextUntilClose('real').trim();
        return Number(raw);
      }
      case 'array': {
        if (tag.isSelfClosing) return [];
        const arr = [];
        while (true) {
          const next = readTag();
          if (!next) throw new Error('Malformed XML plist: unclosed <array>.');
          if (next.isClosing && next.name === 'array') break;
          arr.push(parseValue(next));
        }
        return arr;
      }
      case 'dict': {
        if (tag.isSelfClosing) return {};
        const obj = {};
        while (true) {
          const next = readTag();
          if (!next) throw new Error('Malformed XML plist: unclosed <dict>.');
          if (next.isClosing && next.name === 'dict') break;
          if (next.isClosing || next.name !== 'key') {
            throw new Error(`Malformed XML plist: expected <key> inside <dict>, got <${next.name}>.`);
          }
          const key = next.isSelfClosing ? '' : readTextUntilClose('key');
          const valTag = readTag();
          obj[key] = parseValue(valTag);
        }
        return obj;
      }
      default:
        throw new Error(`Unsupported XML plist element <${tag.name}>.`);
    }
  }

  const rootTag = readTag();
  if (!rootTag) {
    throw new Error('Invalid XML plist: empty <plist> element.');
  }
  return parseValue(rootTag);
}

/**
 * Finds the root `<dict>` bounds and all top-level `<key>`/`<value>` spans inside an XML plist.
 */
function scanRootPlistDict(xml) {
  const plistOpen = /<plist\b[^>]*>/i.exec(xml);
  const plistCloseIdx = xml.lastIndexOf('</plist>');
  if (!plistOpen || plistCloseIdx === -1) {
    throw new Error('Invalid XML plist: missing <plist> root element.');
  }

  const afterPlist = plistOpen.index + plistOpen[0].length;
  const dictTagRe = /<dict\b[^>]*(\/?)>/g;
  dictTagRe.lastIndex = afterPlist;
  const dictOpen = dictTagRe.exec(xml);
  if (!dictOpen || dictOpen.index >= plistCloseIdx) {
    throw new Error('Invalid XML plist: missing root <dict> element.');
  }

  if (dictOpen[1] === '/') {
    return {
      isSelfClosing: true,
      dictStart: dictOpen.index,
      dictOpenEnd: dictOpen.index + dictOpen[0].length,
      dictCloseStart: dictOpen.index + dictOpen[0].length,
      dictEnd: dictOpen.index + dictOpen[0].length,
      indent: '\t',
      entries: [],
    };
  }

  const dictStart = dictOpen.index;
  const dictOpenEnd = dictOpen.index + dictOpen[0].length;
  const tagRe = /<!--[\s\S]*?-->|<(\/?)([A-Za-z0-9:_-]+)(?:\s[^>]*)?(\/?)>/g;
  tagRe.lastIndex = dictOpenEnd;

  let depth = 0;
  let dictCloseStart = -1;
  let dictEnd = -1;
  const entries = [];
  let pendingKey = null;
  let valueOpen = null;
  let detectedIndent = null;

  let m;
  while ((m = tagRe.exec(xml)) !== null) {
    if (m[0].startsWith('<!--')) continue;
    const isClosing = m[1] === '/';
    const name = m[2];
    const isSelfClosing = m[3] === '/';
    const tokStart = m.index;
    const tokEnd = m.index + m[0].length;

    if (!isClosing && !isSelfClosing) {
      if (depth === 0 && pendingKey === null && name === 'key') {
        // Capture indentation of this top-level <key>
        const lineStart = xml.lastIndexOf('\n', tokStart - 1) + 1;
        const prefix = xml.slice(lineStart, tokStart);
        if (detectedIndent === null && /^[ \t]*$/.test(prefix)) {
          detectedIndent = prefix;
        }
        pendingKey = {
          keyLineStart: /^[ \t]*$/.test(prefix) ? lineStart : tokStart,
          keyTagStart: tokStart,
          keyTextStart: tokEnd,
          keyText: null,
        };
      } else if (depth === 0 && pendingKey !== null && pendingKey.keyText !== null && valueOpen === null) {
        valueOpen = {
          name,
          start: tokStart,
          depthAtOpen: depth,
        };
      }
      depth += 1;
    } else if (isSelfClosing) {
      if (depth === 0 && pendingKey !== null && pendingKey.keyText !== null && valueOpen === null) {
        entries.push({
          key: pendingKey.keyText,
          entryStart: pendingKey.keyLineStart,
          valueStart: tokStart,
          valueEnd: tokEnd,
          entryEnd: tokEnd,
        });
        pendingKey = null;
      }
    } else if (isClosing) {
      if (depth === 0 && name === 'dict') {
        dictCloseStart = tokStart;
        dictEnd = tokEnd;
        break;
      }
      depth -= 1;
      if (depth === 0 && pendingKey !== null && pendingKey.keyText === null && name === 'key') {
        pendingKey.keyText = decodeXmlEntities(xml.slice(pendingKey.keyTextStart, tokStart));
      } else if (depth === 0 && valueOpen !== null && name === valueOpen.name) {
        entries.push({
          key: pendingKey.keyText,
          entryStart: pendingKey.keyLineStart,
          valueStart: valueOpen.start,
          valueEnd: tokEnd,
          entryEnd: tokEnd,
        });
        pendingKey = null;
        valueOpen = null;
      }
    }
  }

  if (dictCloseStart === -1) {
    throw new Error('Invalid XML plist: unclosed root <dict> element.');
  }

  return {
    isSelfClosing: false,
    dictStart,
    dictOpenEnd,
    dictCloseStart,
    dictEnd,
    indent: detectedIndent ?? '\t',
    entries,
  };
}

function upsertRootPlistKey(xml, key, valueXml) {
  const scanned = scanRootPlistDict(xml);
  const existing = scanned.entries.find((e) => e.key === key);
  if (existing) {
    return xml.slice(0, existing.valueStart) + valueXml + xml.slice(existing.valueEnd);
  }
  const escapedKey = escapeXml(key);
  if (scanned.isSelfClosing) {
    const replacement = `<dict>\n\t<key>${escapedKey}</key>\n\t${valueXml}\n</dict>`;
    return xml.slice(0, scanned.dictStart) + replacement + xml.slice(scanned.dictEnd);
  }
  const indent = scanned.indent;
  const insertion = `${indent}<key>${escapedKey}</key>\n${indent}${valueXml}\n`;
  // Insert right before the line containing </dict>
  const closeLineStart = xml.lastIndexOf('\n', scanned.dictCloseStart - 1) + 1;
  const beforeClosePrefix = xml.slice(closeLineStart, scanned.dictCloseStart);
  const insertAt = /^[ \t]*$/.test(beforeClosePrefix) ? closeLineStart : scanned.dictCloseStart;
  const needsLeadingNewline = insertAt > 0 && xml[insertAt - 1] !== '\n';
  return (
    xml.slice(0, insertAt) +
    (needsLeadingNewline ? '\n' : '') +
    insertion +
    xml.slice(insertAt)
  );
}

function removeRootPlistKey(xml, key) {
  const scanned = scanRootPlistDict(xml);
  const existing = scanned.entries.find((e) => e.key === key);
  if (!existing) {
    return xml;
  }

  let cutEnd = existing.entryEnd;
  if (xml[cutEnd] === '\r' && xml[cutEnd + 1] === '\n') {
    cutEnd += 2;
  } else if (xml[cutEnd] === '\n') {
    cutEnd += 1;
  }

  const updated = xml.slice(0, existing.entryStart) + xml.slice(cutEnd);
  // If no top-level entries remain, collapse empty dict to <dict/> cleanly
  if (scanned.entries.length === 1) {
    const rescanned = scanRootPlistDict(updated);
    if (!rescanned.isSelfClosing) {
      const inner = updated.slice(rescanned.dictOpenEnd, rescanned.dictCloseStart);
      if (inner.trim() === '') {
        return updated.slice(0, rescanned.dictStart) + '<dict/>' + updated.slice(rescanned.dictEnd);
      }
    }
  }
  return updated;
}

// ---------------------------------------------------------------------------
// Provisioning Profile Parsing & Installation (Zero External Commands)
// ---------------------------------------------------------------------------

/**
 * Extracts metadata from a raw `.mobileprovision` CMS/DER buffer by slicing
 * its embedded `<?xml ... </plist>` payload directly.
 */
export function parseMobileProvision(bufferOrBytes, now = new Date()) {
  const buf = Buffer.isBuffer(bufferOrBytes) ? bufferOrBytes : Buffer.from(bufferOrBytes);
  if (buf.length === 0) {
    throw new Error('Provisioning profile buffer is empty.');
  }

  let xmlStart = buf.indexOf(Buffer.from('<?xml', 'ascii'));
  if (xmlStart === -1) {
    xmlStart = buf.indexOf(Buffer.from('<plist', 'ascii'));
  }
  const endMarker = Buffer.from('</plist>', 'ascii');
  const xmlEndMarkerIdx = xmlStart === -1 ? -1 : buf.indexOf(endMarker, xmlStart);
  if (xmlStart === -1 || xmlEndMarkerIdx === -1) {
    throw new Error('Could not locate embedded XML plist inside .mobileprovision file.');
  }

  const xmlText = buf.subarray(xmlStart, xmlEndMarkerIdx + endMarker.length).toString('utf8');
  const plist = parseXmlPlist(xmlText);
  if (!plist || typeof plist !== 'object' || Array.isArray(plist)) {
    throw new Error('Embedded .mobileprovision plist root is not a dictionary.');
  }

  const uuid = typeof plist.UUID === 'string' ? plist.UUID.trim() : '';
  const name = typeof plist.Name === 'string' ? plist.Name.trim() : '';
  const rawTeams = Array.isArray(plist.TeamIdentifier)
    ? plist.TeamIdentifier.map((t) => String(t).trim()).filter(Boolean)
    : typeof plist.TeamIdentifier === 'string' && plist.TeamIdentifier.trim()
      ? [plist.TeamIdentifier.trim()]
      : [];
  const expirationDate =
    typeof plist.ExpirationDate === 'string' ? plist.ExpirationDate.trim() : '';

  if (!uuid || !SAFE_UUID_REGEX.test(uuid)) {
    throw new Error(`Provisioning profile has missing or invalid UUID: "${uuid}".`);
  }
  if (!name) {
    throw new Error('Provisioning profile is missing Name.');
  }
  if (rawTeams.length === 0) {
    throw new Error('Provisioning profile is missing TeamIdentifier.');
  }
  if (!expirationDate) {
    throw new Error('Provisioning profile is missing ExpirationDate.');
  }

  const expTime = Date.parse(expirationDate);
  if (Number.isNaN(expTime)) {
    throw new Error(`Provisioning profile has invalid ExpirationDate: "${expirationDate}".`);
  }

  const expired = expTime <= now.getTime();
  const entitlements =
    plist.Entitlements && typeof plist.Entitlements === 'object' ? plist.Entitlements : null;
  const applicationIdentifier =
    entitlements && typeof entitlements['application-identifier'] === 'string'
      ? entitlements['application-identifier']
      : null;

  return {
    uuid,
    name,
    teamId: rawTeams[0],
    teamIdentifiers: rawTeams,
    expirationDate: new Date(expTime).toISOString(),
    expired,
    applicationIdentifier,
  };
}

/**
 * Decodes a base64 `.mobileprovision`, validates name/team/expiration, and
 * installs it with mode 0600.
 *
 * When `outputDir` is omitted, installs to both the Xcode 16+/26 primary path
 * (`~/Library/Developer/Xcode/UserData/Provisioning Profiles/<UUID>.mobileprovision`)
 * and the legacy compatibility path
 * (`~/Library/MobileDevice/Provisioning Profiles/<UUID>.mobileprovision`).
 * When a custom `outputDir` is provided, writes only to that directory.
 */
export function installProfile({
  base64Content,
  outputDir,
  homeDir = os.homedir(),
  expectedName,
  expectedTeam,
  now = new Date(),
}) {
  if (typeof base64Content !== 'string' || !base64Content.trim()) {
    throw new Error('Provisioning profile base64 content is empty.');
  }
  const cleaned = base64Content.replace(/\s+/g, '');
  const rawBuffer = Buffer.from(cleaned, 'base64');
  if (rawBuffer.length === 0) {
    throw new Error('Decoded provisioning profile is empty.');
  }

  const meta = parseMobileProvision(rawBuffer, now);

  if (expectedName && meta.name !== expectedName) {
    throw new Error(
      `Provisioning profile name mismatch: expected "${expectedName}", got "${meta.name}".`,
    );
  }
  if (expectedTeam && !meta.teamIdentifiers.includes(expectedTeam)) {
    throw new Error(
      `Provisioning profile TeamIdentifier mismatch: expected "${expectedTeam}", got [${meta.teamIdentifiers.join(', ')}].`,
    );
  }
  if (meta.expired) {
    throw new Error(
      `Provisioning profile "${meta.name}" (${meta.uuid}) expired on ${meta.expirationDate}.`,
    );
  }

  const hasCustomOutputDir = typeof outputDir === 'string' && outputDir.trim().length > 0;
  const targetDirs = hasCustomOutputDir
    ? [path.resolve(outputDir.trim())]
    : [
        path.resolve(homeDir, 'Library', 'Developer', 'Xcode', 'UserData', 'Provisioning Profiles'),
        path.resolve(homeDir, 'Library', 'MobileDevice', 'Provisioning Profiles'),
      ];

  const profilePaths = [];
  for (const dir of targetDirs) {
    fs.mkdirSync(dir, { recursive: true });
    const targetPath = path.join(dir, `${meta.uuid}.mobileprovision`);
    fs.writeFileSync(targetPath, rawBuffer, { mode: 0o600 });
    fs.chmodSync(targetPath, 0o600);
    profilePaths.push(targetPath);
  }

  const profilePath = profilePaths[0];
  const legacyProfilePath = profilePaths[1] ?? null;

  return {
    ...meta,
    profilePath,
    legacyProfilePath,
    profilePaths,
  };
}

// ---------------------------------------------------------------------------
// Xcode Project / Info.plist / Entitlements / ExportOptions Configuration
// ---------------------------------------------------------------------------

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function quotePbxString(value) {
  return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function formatPbxScalar(value) {
  const str = String(value);
  return /^[A-Za-z0-9._-]+$/.test(str) ? str : quotePbxString(str);
}

/**
 * Finds the matching closing `}` for an opening `{` in a pbxproj file,
 * ignoring braces inside double-quoted strings and C-style comments.
 */
function findMatchingBrace(text, openBraceIdx) {
  let depth = 0;
  let inString = false;
  let inBlockComment = false;
  let inLineComment = false;

  for (let i = openBraceIdx; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];

    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (inString) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === '"') inString = false;
      continue;
    }

    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '/') {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * Returns true if `text` contains any `{` outside double-quoted strings and
 * C-style comments. Used to ensure we only match leaf `XCBuildConfiguration`
 * blocks and never outer containers such as `objects = { ... }`.
 */
function hasNestedBrace(text) {
  let inString = false;
  let inBlockComment = false;
  let inLineComment = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];

    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (inString) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === '"') inString = false;
      continue;
    }

    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '/') {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') {
      return true;
    }
  }
  return false;
}

function upsertBuildSettings(buildSettingsBody, updates) {
  // Detect indentation of existing build settings lines
  const indentMatch = /\n([ \t]+)(?:"?[A-Z0-9_[\]*=.-]+"?\s*=)/.exec(buildSettingsBody);
  const indent = indentMatch ? indentMatch[1] : '\t\t\t\t';

  let body = buildSettingsBody;
  for (const { key, formattedKey, formattedValue } of updates) {
    const keyPattern = new RegExp(
      `^([ \\t]*)"?${escapeRegex(key)}"?[ \\t]*=[ \\t]*[^;]*;[ \\t]*$`,
      'm',
    );
    const replacementLine = `${formattedKey} = ${formattedValue};`;
    if (keyPattern.test(body)) {
      body = body.replace(keyPattern, (_, lineIndent) => `${lineIndent}${replacementLine}`);
    } else {
      // Insert before the trailing whitespace leading to the closing brace
      const trailingWsMatch = /(\n[ \t]*)$/.exec(body);
      if (trailingWsMatch) {
        const insertPos = body.length - trailingWsMatch[1].length;
        body = `${body.slice(0, insertPos)}\n${indent}${replacementLine}${trailingWsMatch[1]}`;
      } else {
        const prefix = body.endsWith('\n') ? '' : '\n';
        body = `${body}${prefix}${indent}${replacementLine}\n`;
      }
    }
  }
  return body;
}

/**
 * Updates only the `XCBuildConfiguration` block(s) with `name = Release;` and
 * matching `PRODUCT_BUNDLE_IDENTIFIER = <bundleId>` (quoted or unquoted).
 * Leaves Debug configs, project-level configs, and other targets untouched.
 */
export function patchPbxprojReleaseConfig(
  pbxprojContent,
  {
    version,
    build,
    teamId,
    profileName,
    bundleId = DEFAULT_BUNDLE_ID,
    signingIdentity = DEFAULT_SIGNING_IDENTITY,
  },
) {
  assertValidVersionAndBuild(version, build);
  if (!teamId || !String(teamId).trim()) {
    throw new Error('teamId is required to patch project.pbxproj.');
  }
  if (!profileName || !String(profileName).trim()) {
    throw new Error('profileName is required to patch project.pbxproj.');
  }

  const updates = [
    {
      key: 'DEVELOPMENT_TEAM',
      formattedKey: 'DEVELOPMENT_TEAM',
      formattedValue: formatPbxScalar(teamId),
    },
    {
      key: 'CODE_SIGN_STYLE',
      formattedKey: 'CODE_SIGN_STYLE',
      formattedValue: 'Manual',
    },
    {
      key: 'CODE_SIGN_IDENTITY',
      formattedKey: 'CODE_SIGN_IDENTITY',
      formattedValue: quotePbxString(signingIdentity),
    },
    {
      key: 'CODE_SIGN_IDENTITY[sdk=iphoneos*]',
      formattedKey: '"CODE_SIGN_IDENTITY[sdk=iphoneos*]"',
      formattedValue: quotePbxString(signingIdentity),
    },
    {
      key: 'PROVISIONING_PROFILE_SPECIFIER',
      formattedKey: 'PROVISIONING_PROFILE_SPECIFIER',
      formattedValue: quotePbxString(profileName),
    },
    {
      key: 'MARKETING_VERSION',
      formattedKey: 'MARKETING_VERSION',
      formattedValue: formatPbxScalar(version),
    },
    {
      key: 'CURRENT_PROJECT_VERSION',
      formattedKey: 'CURRENT_PROJECT_VERSION',
      formattedValue: formatPbxScalar(String(build)),
    },
  ];

  const bundleIdRegex = new RegExp(
    `^[ \\t]*PRODUCT_BUNDLE_IDENTIFIER[ \\t]*=[ \\t]*"?${escapeRegex(bundleId)}"?[ \\t]*;`,
    'm',
  );
  const releaseNameRegex = /^[ \t]*name[ \t]*=[ \t]*"?Release"?[ \t]*;/m;
  const isaRegex = /^[ \t]*isa[ \t]*=[ \t]*XCBuildConfiguration[ \t]*;/m;

  const beginMarker = '/* Begin XCBuildConfiguration section */';
  const endMarker = '/* End XCBuildConfiguration section */';
  let scanStart = 0;
  let scanEnd = pbxprojContent.length;
  const beginIdx = pbxprojContent.indexOf(beginMarker);
  if (beginIdx !== -1) {
    const afterBegin = beginIdx + beginMarker.length;
    const endIdx = pbxprojContent.indexOf(endMarker, afterBegin);
    if (endIdx !== -1) {
      scanStart = afterBegin;
      scanEnd = endIdx;
    }
  }

  const scanText = pbxprojContent.slice(scanStart, scanEnd);

  // Locate leaf XCBuildConfiguration entries via brace-balanced scanning
  const entryHeaderRe = /^[ \t]*[0-9A-Za-z_]+(?:[ \t]*\/\*[^*\r\n]*\*\/)?[ \t]*=[ \t]*\{/gm;
  const replacements = [];

  let match;
  while ((match = entryHeaderRe.exec(scanText)) !== null) {
    const openBraceIdx = match.index + match[0].length - 1;
    const closeBraceIdx = findMatchingBrace(scanText, openBraceIdx);
    if (closeBraceIdx === -1) continue;

    const blockText = scanText.slice(openBraceIdx + 1, closeBraceIdx);

    // Locate inner buildSettings = { ... };
    const bsHeaderMatch = /^[ \t]*buildSettings[ \t]*=[ \t]*\{/m.exec(blockText);
    if (!bsHeaderMatch) continue;
    const bsOpenRel = bsHeaderMatch.index + bsHeaderMatch[0].length - 1;
    const bsCloseRel = findMatchingBrace(blockText, bsOpenRel);
    if (bsCloseRel === -1) continue;

    const outerOnly = blockText.slice(0, bsOpenRel) + blockText.slice(bsCloseRel + 1);
    // Reject outer containers such as `objects = { ... }` that enclose nested blocks
    if (hasNestedBrace(outerOnly)) continue;
    if (!isaRegex.test(outerOnly)) continue;
    if (!releaseNameRegex.test(outerOnly)) continue;

    const bsBody = blockText.slice(bsOpenRel + 1, bsCloseRel);
    if (!bundleIdRegex.test(bsBody)) continue;

    const patchedBsBody = upsertBuildSettings(bsBody, updates);
    const absStart = scanStart + openBraceIdx + 1 + bsOpenRel + 1;
    const absEnd = scanStart + openBraceIdx + 1 + bsCloseRel;
    replacements.push({ start: absStart, end: absEnd, text: patchedBsBody });
    entryHeaderRe.lastIndex = closeBraceIdx + 1;
  }

  if (replacements.length === 0) {
    throw new Error(
      `No Release XCBuildConfiguration found with PRODUCT_BUNDLE_IDENTIFIER = ${bundleId}.`,
    );
  }

  let result = pbxprojContent;
  for (let i = replacements.length - 1; i >= 0; i -= 1) {
    const { start, end, text } = replacements[i];
    result = result.slice(0, start) + text + result.slice(end);
  }
  return result;
}

/**
 * Updates `CFBundleShortVersionString`, `CFBundleVersion`, and
 * `ITSAppUsesNonExemptEncryption=false` in an XML `Info.plist`.
 */
export function patchInfoPlist(infoPlistContent, { version, build }) {
  const checked = assertValidVersionAndBuild(version, build);
  let updated = infoPlistContent;
  updated = upsertRootPlistKey(
    updated,
    'CFBundleShortVersionString',
    `<string>${escapeXml(checked.version)}</string>`,
  );
  updated = upsertRootPlistKey(
    updated,
    'CFBundleVersion',
    `<string>${escapeXml(checked.build)}</string>`,
  );
  updated = upsertRootPlistKey(updated, 'ITSAppUsesNonExemptEncryption', '<false/>');
  return updated;
}

/**
 * Removes `aps-environment` from a `.entitlements` XML plist while preserving
 * all other entitlements. Idempotent when `aps-environment` is absent.
 */
export function stripApsEntitlement(entitlementsContent) {
  return removeRootPlistKey(entitlementsContent, 'aps-environment');
}

/**
 * Builds the `ExportOptions.plist` XML for manual App Store Connect export.
 */
export function buildExportOptionsPlist({
  teamId,
  profileName,
  bundleId = DEFAULT_BUNDLE_ID,
  signingIdentity = DEFAULT_SIGNING_IDENTITY,
}) {
  if (!teamId || !String(teamId).trim()) {
    throw new Error('teamId is required to generate ExportOptions.plist.');
  }
  if (!profileName || !String(profileName).trim()) {
    throw new Error('profileName is required to generate ExportOptions.plist.');
  }
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '\t<key>destination</key>',
    '\t<string>export</string>',
    '\t<key>generateAppStoreInformation</key>',
    '\t<false/>',
    '\t<key>manageAppVersionAndBuildNumber</key>',
    '\t<false/>',
    '\t<key>method</key>',
    '\t<string>app-store-connect</string>',
    '\t<key>provisioningProfiles</key>',
    '\t<dict>',
    `\t\t<key>${escapeXml(bundleId)}</key>`,
    `\t\t<string>${escapeXml(profileName)}</string>`,
    '\t</dict>',
    '\t<key>signingCertificate</key>',
    `\t<string>${escapeXml(signingIdentity)}</string>`,
    '\t<key>signingStyle</key>',
    '\t<string>manual</string>',
    '\t<key>stripSwiftSymbols</key>',
    '\t<true/>',
    '\t<key>teamID</key>',
    `\t<string>${escapeXml(teamId)}</string>`,
    '\t<key>testFlightInternalTestingOnly</key>',
    '\t<false/>',
    '\t<key>uploadSymbols</key>',
    '\t<true/>',
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

/**
 * Runs all `configure-ios` file mutations on disk.
 */
export function configureIosProject({
  iosDir,
  version,
  build,
  teamId,
  profileName,
  exportOptionsPath,
  bundleId = DEFAULT_BUNDLE_ID,
  signingIdentity = DEFAULT_SIGNING_IDENTITY,
}) {
  const checked = assertValidVersionAndBuild(version, build);
  const resolvedIosDir = path.resolve(iosDir);
  const pbxprojPath = path.join(resolvedIosDir, 'Bubai.xcodeproj', 'project.pbxproj');
  const infoPlistPath = path.join(resolvedIosDir, 'Bubai', 'Info.plist');
  const entitlementsPath = path.join(resolvedIosDir, 'Bubai', 'Bubai.entitlements');
  const resolvedExportPath = path.resolve(exportOptionsPath);

  if (!fs.existsSync(pbxprojPath)) {
    throw new Error(`Missing Xcode project file: ${pbxprojPath}`);
  }
  if (!fs.existsSync(infoPlistPath)) {
    throw new Error(`Missing Info.plist: ${infoPlistPath}`);
  }

  const pbxContent = fs.readFileSync(pbxprojPath, 'utf8');
  const patchedPbx = patchPbxprojReleaseConfig(pbxContent, {
    version: checked.version,
    build: checked.build,
    teamId,
    profileName,
    bundleId,
    signingIdentity,
  });
  fs.writeFileSync(pbxprojPath, patchedPbx, 'utf8');

  const infoContent = fs.readFileSync(infoPlistPath, 'utf8');
  const patchedInfo = patchInfoPlist(infoContent, checked);
  fs.writeFileSync(infoPlistPath, patchedInfo, 'utf8');

  let apsEntitlementRemoved = false;
  if (fs.existsSync(entitlementsPath)) {
    const entContent = fs.readFileSync(entitlementsPath, 'utf8');
    const patchedEnt = stripApsEntitlement(entContent);
    if (patchedEnt !== entContent) {
      fs.writeFileSync(entitlementsPath, patchedEnt, 'utf8');
      apsEntitlementRemoved = true;
    }
  }

  const exportPlist = buildExportOptionsPlist({
    teamId,
    profileName,
    bundleId,
    signingIdentity,
  });
  fs.mkdirSync(path.dirname(resolvedExportPath), { recursive: true });
  fs.writeFileSync(resolvedExportPath, exportPlist, 'utf8');

  return {
    ok: true,
    pbxprojPath,
    infoPlistPath,
    entitlementsPath: fs.existsSync(entitlementsPath) ? entitlementsPath : null,
    apsEntitlementRemoved,
    exportOptionsPath: resolvedExportPath,
    bundleId,
    version: checked.version,
    build: checked.build,
    teamId,
    profileName,
    signingIdentity,
  };
}

// ---------------------------------------------------------------------------
// Signed IPA Verification
// ---------------------------------------------------------------------------

function parseUnzipList(stdout) {
  const entries = [];
  for (const line of stdout.split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+\S+\s+\d{2}:\d{2}\s+(.+)$/.exec(line);
    if (!m) continue;
    entries.push({
      size: Number(m[1]),
      name: m[2].trim(),
    });
  }
  return entries;
}

/**
 * Verifies that an exported `.ipa` contains exactly one top-level
 * `Payload/*.app/Info.plist` with matching bundle ID / version / build,
 * and a non-empty `Payload/*.app/main.jsbundle`.
 */
export function verifyIpa({ ipaPath, version, build, bundleId = DEFAULT_BUNDLE_ID }) {
  const checked = assertValidVersionAndBuild(version, build);
  const resolvedIpa = path.resolve(ipaPath);
  if (!fs.existsSync(resolvedIpa)) {
    throw new Error(`IPA file not found: ${resolvedIpa}`);
  }
  const ipaStat = fs.statSync(resolvedIpa);
  if (ipaStat.size <= 0) {
    throw new Error(`IPA file is empty: ${resolvedIpa}`);
  }

  const listOut = execFileSync('unzip', ['-l', resolvedIpa], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  const entries = parseUnzipList(listOut);

  const topLevelInfoPlists = entries.filter((entry) =>
    /^Payload\/[^/]+\.app\/Info\.plist$/.test(entry.name),
  );
  if (topLevelInfoPlists.length !== 1) {
    throw new Error(
      `Expected exactly 1 top-level Payload/*.app/Info.plist in IPA, found ${topLevelInfoPlists.length}: ${topLevelInfoPlists.map((e) => e.name).join(', ')}`,
    );
  }

  const infoPlistEntry = topLevelInfoPlists[0].name;
  const appBundle = infoPlistEntry.split('/')[1];
  const jsBundleEntry = `Payload/${appBundle}/main.jsbundle`;
  const jsBundle = entries.find((entry) => entry.name === jsBundleEntry);
  if (!jsBundle || jsBundle.size <= 0) {
    throw new Error(`Missing or empty Hermes/JS bundle at ${jsBundleEntry}.`);
  }

  const infoPlistBuf = execFileSync('unzip', ['-p', resolvedIpa, infoPlistEntry], {
    maxBuffer: 16 * 1024 * 1024,
  });

  let info;
  if (process.platform === 'darwin') {
    const jsonOut = execFileSync('plutil', ['-convert', 'json', '-o', '-', '-'], {
      input: infoPlistBuf,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    });
    info = JSON.parse(jsonOut);
  } else {
    info = parseXmlPlist(infoPlistBuf.toString('utf8'));
  }

  const actualBundleId = String(info.CFBundleIdentifier ?? '');
  const actualVersion = String(info.CFBundleShortVersionString ?? '');
  const actualBuild = String(info.CFBundleVersion ?? '');

  if (actualBundleId !== bundleId) {
    throw new Error(
      `IPA CFBundleIdentifier mismatch: expected "${bundleId}", got "${actualBundleId}".`,
    );
  }
  if (actualVersion !== checked.version) {
    throw new Error(
      `IPA CFBundleShortVersionString mismatch: expected "${checked.version}", got "${actualVersion}".`,
    );
  }
  if (actualBuild !== checked.build) {
    throw new Error(
      `IPA CFBundleVersion mismatch: expected "${checked.build}", got "${actualBuild}".`,
    );
  }

  return {
    ok: true,
    ipaPath: resolvedIpa,
    ipaBytes: ipaStat.size,
    appBundle,
    bundleId: actualBundleId,
    version: actualVersion,
    build: actualBuild,
    jsBundleEntry,
    jsBundleBytes: jsBundle.size,
  };
}

// ---------------------------------------------------------------------------
// App Store Connect API (ES256 JWT + Build Check + TestFlight Publish)
// ---------------------------------------------------------------------------

function normalizePrivateKeyPem(raw) {
  let text = String(raw ?? '').trim();
  if (!text) {
    throw new Error('App Store Connect private key (.p8) is empty.');
  }
  if (!text.includes('\n') && text.includes('\\n')) {
    text = text.replace(/\\n/g, '\n').trim();
  }
  if (!text.includes('-----BEGIN')) {
    const decoded = Buffer.from(text.replace(/\s+/g, ''), 'base64').toString('utf8').trim();
    if (decoded.includes('-----BEGIN')) {
      text = decoded;
    }
  }
  if (!text.includes('-----BEGIN') || !text.includes('-----END')) {
    throw new Error('App Store Connect private key is not a valid PEM document.');
  }
  return text;
}

/**
 * Generates an ES256 JWT for App Store Connect API using Node's native
 * `crypto.sign` with IEEE P1363 encoding (raw 64-byte r||s signature).
 */
export function createAscJwt({
  keyId,
  issuerId,
  privateKeyPem,
  nowSec = Math.floor(Date.now() / 1000),
  ttlSec = 900,
}) {
  if (!keyId || !String(keyId).trim()) {
    throw new Error('ASC_API_KEY_ID is required to generate an App Store Connect JWT.');
  }
  if (!issuerId || !String(issuerId).trim()) {
    throw new Error('ASC_API_ISSUER_ID is required to generate an App Store Connect JWT.');
  }
  if (!Number.isFinite(ttlSec) || ttlSec <= 0 || ttlSec > 1200) {
    throw new Error(`Invalid ASC JWT ttlSec "${ttlSec}" (Apple allows 1..1200 seconds).`);
  }

  const normalizedKey = normalizePrivateKeyPem(privateKeyPem);
  const header = {
    alg: 'ES256',
    kid: String(keyId).trim(),
    typ: 'JWT',
  };
  const payload = {
    iss: String(issuerId).trim(),
    iat: Math.floor(nowSec),
    exp: Math.floor(nowSec) + Math.floor(ttlSec),
    aud: 'appstoreconnect-v1',
  };

  const encodedHeader = Buffer.from(JSON.stringify(header), 'utf8').toString('base64url');
  const encodedPayload = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signingInput = `${encodedHeader}.${encodedPayload}`;

  const signature = crypto.sign('sha256', Buffer.from(signingInput, 'utf8'), {
    key: normalizedKey,
    dsaEncoding: 'ieee-p1363',
  });

  return `${signingInput}.${signature.toString('base64url')}`;
}

function loadAscCredentials(env = process.env) {
  const keyId = env.ASC_API_KEY_ID?.trim() || '';
  const issuerId = env.ASC_API_ISSUER_ID?.trim() || '';
  let privateKeyPem = env.ASC_API_KEY_P8?.trim() || '';
  if (!privateKeyPem && env.ASC_API_KEY_PATH?.trim()) {
    const keyPath = path.resolve(env.ASC_API_KEY_PATH.trim());
    if (!fs.existsSync(keyPath)) {
      throw new Error(`ASC_API_KEY_PATH does not exist: ${keyPath}`);
    }
    privateKeyPem = fs.readFileSync(keyPath, 'utf8');
  }
  if (!keyId || !issuerId || !privateKeyPem) {
    const missing = [];
    if (!keyId) missing.push('ASC_API_KEY_ID');
    if (!issuerId) missing.push('ASC_API_ISSUER_ID');
    if (!privateKeyPem) missing.push('ASC_API_KEY_P8 (or ASC_API_KEY_PATH)');
    throw new Error(`Missing App Store Connect credentials: ${missing.join(', ')}.`);
  }
  return { keyId, issuerId, privateKeyPem };
}

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatAscErrors(status, bodyText) {
  try {
    const parsed = JSON.parse(bodyText);
    if (Array.isArray(parsed?.errors) && parsed.errors.length > 0) {
      const details = parsed.errors
        .map((e) => [e.code, e.title, e.detail].filter(Boolean).join(': '))
        .join(' | ');
      return `ASC API HTTP ${status}: ${details}`;
    }
  } catch {
    // Fall through to raw text
  }
  return `ASC API HTTP ${status}: ${bodyText.slice(0, 500)}`;
}

function createAscClient(creds, fetchImpl = globalThis.fetch) {
  let cachedToken = null;
  let cachedTokenExp = 0;

  function getToken() {
    const nowSec = Math.floor(Date.now() / 1000);
    if (!cachedToken || nowSec >= cachedTokenExp - 120) {
      const ttlSec = 900;
      cachedToken = createAscJwt({ ...creds, nowSec, ttlSec });
      cachedTokenExp = nowSec + ttlSec;
    }
    return cachedToken;
  }

  async function request(method, urlOrPath, { body, maxRetries = 3 } = {}) {
    const url = urlOrPath.startsWith('http') ? urlOrPath : `${ASC_BASE_URL}${urlOrPath}`;
    let lastError = null;

    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      const headers = {
        Authorization: `Bearer ${getToken()}`,
        Accept: 'application/json',
      };
      const init = { method, headers };
      if (body !== undefined) {
        headers['Content-Type'] = 'application/json';
        init.body = JSON.stringify(body);
      }

      let res;
      try {
        res = await fetchImpl(url, init);
      } catch (err) {
        lastError = err;
        if (attempt < maxRetries) {
          await sleepMs(1000 * 2 ** attempt);
          continue;
        }
        throw err;
      }

      if (res.status === 204) {
        return { status: 204, data: null };
      }

      const text = await res.text();
      if (res.ok) {
        return { status: res.status, data: text ? JSON.parse(text) : null };
      }

      // Retry transient 429 / 5xx errors
      if ((res.status === 429 || res.status >= 500) && attempt < maxRetries) {
        const retryAfter = Number(res.headers.get('retry-after'));
        const delayMs =
          Number.isFinite(retryAfter) && retryAfter > 0
            ? Math.min(retryAfter * 1000, 30000)
            : 1000 * 2 ** attempt;
        await sleepMs(delayMs);
        continue;
      }

      const err = new Error(formatAscErrors(res.status, text));
      err.status = res.status;
      throw err;
    }

    throw lastError ?? new Error(`ASC request failed: ${method} ${url}`);
  }

  return { request };
}

/**
 * Looks up a specific iOS build matching `appId`, marketing `version`, and `build` number.
 */
export async function findAscBuild({ client, appId, version, build }) {
  const checked = assertValidVersionAndBuild(version, build);
  const query = new URLSearchParams({
    'filter[app]': String(appId),
    'filter[version]': checked.build,
    include: 'preReleaseVersion',
    limit: '200',
  });
  let nextUrl = `/v1/builds?${query.toString()}`;

  while (nextUrl) {
    const { data: page } = await client.request('GET', nextUrl);
    const builds = Array.isArray(page?.data) ? page.data : [];
    const included = Array.isArray(page?.included) ? page.included : [];
    const preReleaseById = new Map();
    for (const item of included) {
      if (item?.type === 'preReleaseVersions' && item?.id) {
        preReleaseById.set(item.id, item);
      }
    }

    for (const b of builds) {
      const attrs = b?.attributes ?? {};
      if (String(attrs.version ?? '') !== checked.build) continue;
      const preRelId = b?.relationships?.preReleaseVersion?.data?.id;
      const preRel = preRelId ? preReleaseById.get(preRelId) : null;
      const preAttrs = preRel?.attributes ?? {};
      if (preAttrs.platform !== 'IOS') continue;
      if (String(preAttrs.version ?? '') !== checked.version) continue;

      return {
        exists: true,
        appId: String(appId),
        version: checked.version,
        build: checked.build,
        buildId: b.id,
        processingState: attrs.processingState ?? null,
        expired: Boolean(attrs.expired),
        uploadedDate: attrs.uploadedDate ?? null,
      };
    }

    nextUrl = page?.links?.next ?? null;
  }

  return {
    exists: false,
    appId: String(appId),
    version: checked.version,
    build: checked.build,
    buildId: null,
    processingState: null,
    expired: null,
    uploadedDate: null,
  };
}

async function isBuildInBetaGroup(client, groupId, buildId) {
  let nextUrl = `/v1/betaGroups/${encodeURIComponent(groupId)}/relationships/builds?limit=200`;
  while (nextUrl) {
    const { data: page } = await client.request('GET', nextUrl);
    const items = Array.isArray(page?.data) ? page.data : [];
    if (items.some((item) => item?.id === buildId)) {
      return true;
    }
    nextUrl = page?.links?.next ?? null;
  }
  return false;
}

async function fetchBuildBetaDetail(client, buildId) {
  const { data: res } = await client.request(
    'GET',
    `/v1/builds/${encodeURIComponent(buildId)}/buildBetaDetail`,
  );
  return res?.data?.attributes ?? {};
}

export function formatPublishSummaryMarkdown(summary) {
  const lines = [
    '### iOS TestFlight Release Summary',
    '',
    '| Field | Value |',
    '| --- | --- |',
    `| **Version (Build)** | \`${summary.version} (${summary.build})\` |`,
    `| **App ID** | \`${summary.appId}\` |`,
    `| **Build ID** | \`${summary.buildId}\` |`,
    `| **Processing State** | \`${summary.processingState}\` |`,
    `| **Expired** | \`${summary.expired}\` |`,
  ];
  if (summary.groupId) {
    lines.push(`| **Beta Group** | ${summary.groupName} (\`${summary.groupId}\`) |`);
    lines.push(`| **In Group** | \`${summary.inGroup}\` |`);
    lines.push(`| **Internal Build State** | \`${summary.internalBuildState ?? 'UNKNOWN'}\` |`);
  }
  lines.push('');
  return lines.join('\n');
}

/**
 * Polls App Store Connect until the exact build reaches `processingState === 'VALID'`,
 * then verifies and assigns it to the target internal TestFlight beta group.
 */
export async function ascPublish({
  creds,
  appId,
  version,
  build,
  groupId,
  groupName = DEFAULT_GROUP_NAME,
  timeoutSec = DEFAULT_TIMEOUT_SEC,
  pollSec = DEFAULT_POLL_SEC,
  fetchImpl = globalThis.fetch,
}) {
  const checked = assertValidVersionAndBuild(version, build);
  const client = createAscClient(creds, fetchImpl);
  const deadline = Date.now() + timeoutSec * 1000;
  const pollMs = Math.max(1, pollSec) * 1000;

  let matchedBuild = null;
  while (true) {
    const found = await findAscBuild({
      client,
      appId,
      version: checked.version,
      build: checked.build,
    });

    if (found.exists) {
      if (found.expired) {
        throw new Error(
          `Build ${checked.version} (${checked.build}) [${found.buildId}] is marked expired in App Store Connect.`,
        );
      }
      if (found.processingState === 'INVALID' || found.processingState === 'FAILED') {
        throw new Error(
          `Build ${checked.version} (${checked.build}) [${found.buildId}] failed Apple processing with state ${found.processingState}.`,
        );
      }
      if (found.processingState === 'VALID') {
        matchedBuild = found;
        break;
      }
      console.error(
        `[asc-publish] Build ${checked.version} (${checked.build}) [${found.buildId}] processingState=${found.processingState}; waiting...`,
      );
    } else {
      console.error(
        `[asc-publish] Waiting for iOS build ${checked.version} (${checked.build}) to appear in App Store Connect...`,
      );
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new Error(
        `Timed out after ${timeoutSec}s waiting for iOS build ${checked.version} (${checked.build}) to become VALID.`,
      );
    }
    await sleepMs(Math.min(pollMs, remaining));
  }

  const summary = {
    ok: true,
    appId: String(appId),
    version: checked.version,
    build: checked.build,
    buildId: matchedBuild.buildId,
    processingState: matchedBuild.processingState,
    expired: matchedBuild.expired,
    uploadedDate: matchedBuild.uploadedDate,
    groupId: groupId || null,
    groupName: null,
    isInternalGroup: null,
    inGroup: null,
    addedToGroup: false,
    internalBuildState: null,
    externalBuildState: null,
  };

  if (groupId) {
    const { data: groupRes } = await client.request(
      'GET',
      `/v1/betaGroups/${encodeURIComponent(groupId)}`,
    );
    const groupAttrs = groupRes?.data?.attributes ?? {};
    if (!groupAttrs.isInternalGroup) {
      throw new Error(
        `Beta group "${groupAttrs.name}" (${groupId}) is not an internal TestFlight group (isInternalGroup=${groupAttrs.isInternalGroup}).`,
      );
    }
    if (groupName && groupAttrs.name !== groupName) {
      throw new Error(
        `Beta group name mismatch for ${groupId}: expected "${groupName}", got "${groupAttrs.name}".`,
      );
    }

    summary.groupName = groupAttrs.name;
    summary.isInternalGroup = Boolean(groupAttrs.isInternalGroup);

    let inGroup = await isBuildInBetaGroup(client, groupId, matchedBuild.buildId);
    let betaDetail = await fetchBuildBetaDetail(client, matchedBuild.buildId);
    const readyStates = new Set(['READY_FOR_BETA_TESTING', 'IN_BETA_TESTING']);
    const terminalBetaStates = new Set(['EXPIRED', 'PROCESSING_EXCEPTION', 'BETA_REJECTED']);

    if (!inGroup) {
      // Wait for buildBetaDetail internalBuildState to become bindable
      while (!readyStates.has(betaDetail.internalBuildState)) {
        if (terminalBetaStates.has(betaDetail.internalBuildState)) {
          throw new Error(
            `Build ${checked.version} (${checked.build}) [${matchedBuild.buildId}] has terminal internalBuildState=${betaDetail.internalBuildState}.`,
          );
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new Error(
            `Timed out waiting for internalBuildState to reach READY_FOR_BETA_TESTING/IN_BETA_TESTING (last state: ${betaDetail.internalBuildState}).`,
          );
        }
        console.error(
          `[asc-publish] Build ${matchedBuild.buildId} internalBuildState=${betaDetail.internalBuildState}; waiting before assigning group...`,
        );
        await sleepMs(Math.min(pollMs, remaining));
        inGroup = await isBuildInBetaGroup(client, groupId, matchedBuild.buildId);
        if (inGroup) break;
        betaDetail = await fetchBuildBetaDetail(client, matchedBuild.buildId);
      }

      if (!inGroup) {
        try {
          await client.request(
            'POST',
            `/v1/betaGroups/${encodeURIComponent(groupId)}/relationships/builds`,
            {
              body: {
                data: [{ type: 'builds', id: matchedBuild.buildId }],
              },
            },
          );
          summary.addedToGroup = true;
        } catch (err) {
          // Handle race condition where the build was auto-added concurrently
          if (err?.status === 409) {
            const nowInGroup = await isBuildInBetaGroup(client, groupId, matchedBuild.buildId);
            if (!nowInGroup) throw err;
          } else {
            throw err;
          }
        }
      }
    }

    // Re-verify group membership and internalBuildState
    inGroup = await isBuildInBetaGroup(client, groupId, matchedBuild.buildId);
    if (!inGroup) {
      throw new Error(
        `Build ${matchedBuild.buildId} was not found in beta group "${groupAttrs.name}" (${groupId}) after assignment.`,
      );
    }

    betaDetail = await fetchBuildBetaDetail(client, matchedBuild.buildId);
    // Allow a brief transition window to IN_BETA_TESTING after group binding
    let confirmChecks = 0;
    while (
      betaDetail.internalBuildState !== 'IN_BETA_TESTING' &&
      confirmChecks < 3 &&
      Date.now() < deadline
    ) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await sleepMs(Math.min(Math.min(pollMs, 10000), remaining));
      betaDetail = await fetchBuildBetaDetail(client, matchedBuild.buildId);
      confirmChecks += 1;
    }

    if (!readyStates.has(betaDetail.internalBuildState)) {
      throw new Error(
        `Build ${matchedBuild.buildId} is in group "${groupAttrs.name}" but has unexpected internalBuildState=${betaDetail.internalBuildState}.`,
      );
    }

    summary.inGroup = true;
    summary.internalBuildState = betaDetail.internalBuildState ?? null;
    summary.externalBuildState = betaDetail.externalBuildState ?? null;
  }

  return summary;
}

// ---------------------------------------------------------------------------
// CLI Argument Parser & Entrypoint
// ---------------------------------------------------------------------------

function parseFlags(argv) {
  const positionals = [];
  const flags = {};

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=');
      if (eqIdx !== -1) {
        flags[token.slice(2, eqIdx)] = token.slice(eqIdx + 1);
      } else {
        const key = token.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(token);
    }
  }
  return { positionals, flags };
}

function requireFlag(flags, name) {
  const val = flags[name];
  if (typeof val !== 'string' || !val.trim()) {
    throw new Error(`Missing required option --${name}.`);
  }
  return val.trim();
}

function printUsage() {
  console.log(`Usage: node scripts/ios-testflight.mjs <command> [options]

Commands:
  parse-tag <tag> [--github-output <path>]
  install-profile --base64-env <ENV_NAME> [--output-dir <dir>] [--expected-name <name>] [--expected-team <teamId>] [--github-output <path>]
  configure-ios --ios-dir <dir> --version <semver> --build <num> --team-id <teamId> --profile-name <name> --export-options <path> [--bundle-id com.bubai.app] [--signing-identity "Apple Distribution"]
  verify-ipa --ipa <path> --version <semver> --build <num> [--bundle-id com.bubai.app]
  asc-check --app-id <id> --version <semver> --build <num> [--fail-if-exists] [--github-output <path>]
  asc-publish --app-id <id> --version <semver> --build <num> [--group-id <uuid>] [--group-name "Bub AI Internal"] [--timeout-sec 1800] [--poll-sec 20] [--summary-file <path>]`);
}

async function main(argv) {
  const [command, ...rest] = argv;
  if (!command || command === '--help' || command === '-h') {
    printUsage();
    return;
  }

  const { positionals, flags } = parseFlags(rest);

  switch (command) {
    case 'parse-tag': {
      const tag = positionals[0] ?? (typeof flags.tag === 'string' ? flags.tag : '');
      if (!tag) {
        throw new Error('Usage: parse-tag <tag> [--github-output <path>]');
      }
      const parsed = parseTag(tag);
      if (typeof flags['github-output'] === 'string' && flags['github-output'].trim()) {
        appendGithubOutput(flags['github-output'], {
          version: parsed.version,
          build: parsed.build,
        });
      }
      console.log(JSON.stringify(parsed, null, 2));
      return;
    }

    case 'install-profile': {
      const envName = requireFlag(flags, 'base64-env');
      const base64Content = process.env[envName];
      if (!base64Content || !base64Content.trim()) {
        throw new Error(`Environment variable ${envName} is empty or unset.`);
      }
      const installed = installProfile({
        base64Content,
        outputDir:
          typeof flags['output-dir'] === 'string' && flags['output-dir'].trim()
            ? flags['output-dir'].trim()
            : undefined,
        expectedName:
          typeof flags['expected-name'] === 'string' ? flags['expected-name'] : undefined,
        expectedTeam:
          typeof flags['expected-team'] === 'string' ? flags['expected-team'] : undefined,
      });
      if (typeof flags['github-output'] === 'string' && flags['github-output'].trim()) {
        const githubOutputs = {
          profile_uuid: installed.uuid,
          profile_name: installed.name,
          profile_path: installed.profilePath,
          team_id: installed.teamId,
        };
        if (installed.legacyProfilePath) {
          githubOutputs.legacy_profile_path = installed.legacyProfilePath;
        }
        appendGithubOutput(flags['github-output'], githubOutputs);
      }
      console.log(JSON.stringify(installed, null, 2));
      return;
    }

    case 'configure-ios': {
      const result = configureIosProject({
        iosDir: requireFlag(flags, 'ios-dir'),
        version: requireFlag(flags, 'version'),
        build: requireFlag(flags, 'build'),
        teamId: requireFlag(flags, 'team-id'),
        profileName: requireFlag(flags, 'profile-name'),
        exportOptionsPath: requireFlag(flags, 'export-options'),
        bundleId:
          typeof flags['bundle-id'] === 'string' ? flags['bundle-id'].trim() : DEFAULT_BUNDLE_ID,
        signingIdentity:
          typeof flags['signing-identity'] === 'string'
            ? flags['signing-identity'].trim()
            : DEFAULT_SIGNING_IDENTITY,
      });
      console.log(JSON.stringify(result, null, 2));
      return;
    }

    case 'verify-ipa': {
      const report = verifyIpa({
        ipaPath: requireFlag(flags, 'ipa'),
        version: requireFlag(flags, 'version'),
        build: requireFlag(flags, 'build'),
        bundleId:
          typeof flags['bundle-id'] === 'string' ? flags['bundle-id'].trim() : DEFAULT_BUNDLE_ID,
      });
      console.log(JSON.stringify(report, null, 2));
      return;
    }

    case 'asc-check': {
      const creds = loadAscCredentials();
      const client = createAscClient(creds);
      const result = await findAscBuild({
        client,
        appId: requireFlag(flags, 'app-id'),
        version: requireFlag(flags, 'version'),
        build: requireFlag(flags, 'build'),
      });
      if (typeof flags['github-output'] === 'string' && flags['github-output'].trim()) {
        appendGithubOutput(flags['github-output'], {
          exists: String(result.exists),
          already_uploaded: String(result.exists),
          build_id: result.buildId ?? '',
          processing_state: result.processingState ?? '',
          expired: result.expired === null ? '' : String(result.expired),
        });
      }
      console.log(JSON.stringify(result, null, 2));
      if (result.exists && flags['fail-if-exists']) {
        throw new Error(
          `Build ${result.version} (${result.build}) already exists on App Store Connect (buildId=${result.buildId}, processingState=${result.processingState}, expired=${result.expired}).`,
        );
      }
      return;
    }

    case 'asc-publish': {
      const creds = loadAscCredentials();
      const timeoutSec =
        typeof flags['timeout-sec'] === 'string'
          ? Number(flags['timeout-sec'])
          : DEFAULT_TIMEOUT_SEC;
      const pollSec =
        typeof flags['poll-sec'] === 'string' ? Number(flags['poll-sec']) : DEFAULT_POLL_SEC;
      if (!Number.isFinite(timeoutSec) || timeoutSec <= 0) {
        throw new Error(`Invalid --timeout-sec value: ${flags['timeout-sec']}`);
      }
      if (!Number.isFinite(pollSec) || pollSec <= 0) {
        throw new Error(`Invalid --poll-sec value: ${flags['poll-sec']}`);
      }

      const summary = await ascPublish({
        creds,
        appId: requireFlag(flags, 'app-id'),
        version: requireFlag(flags, 'version'),
        build: requireFlag(flags, 'build'),
        groupId: typeof flags['group-id'] === 'string' ? flags['group-id'].trim() : undefined,
        groupName:
          typeof flags['group-name'] === 'string'
            ? flags['group-name'].trim()
            : DEFAULT_GROUP_NAME,
        timeoutSec,
        pollSec,
      });

      if (typeof flags['summary-file'] === 'string' && flags['summary-file'].trim()) {
        const md = formatPublishSummaryMarkdown(summary);
        fs.mkdirSync(path.dirname(path.resolve(flags['summary-file'])), { recursive: true });
        fs.appendFileSync(flags['summary-file'], md, 'utf8');
      }
      console.log(JSON.stringify(summary, null, 2));
      return;
    }

    default:
      throw new Error(`Unknown command "${command}". Run with --help for usage.`);
  }
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

if (isMainModule()) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(`[ios-testflight] Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
