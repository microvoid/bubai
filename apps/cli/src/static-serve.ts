import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { MessageAttachment, MessageAttachmentPreviewKind } from '@bubai/chat-client';
import type { LocalStaticServeAllowedRoot } from '@bubx/bot-adapters/runtimes/cli';
import {
  deriveAllowedRoots,
  detectStaticMimeType,
  isHardBlacklistedPath,
  resolveBotStaticDir,
  type ResolvedAllowedRoot,
} from '@bubx/bot-adapters/transports/gateway';
import { getConfigPath, loadCliConfig, saveCliConfig, type DirectCliAgentConfig } from './config';
import { staticExposeViaDaemon } from './daemon';
import { formatTable } from './format';
import { resolveTurnPostToken } from './turn-context';

const RESERVED_ROOT_IDS = new Set(['bot_static_dir', 'workspace']);
const VALID_ROOT_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const INLINE_DOC_EXT_RE = /\.(?:md|markdown|mdx|txt|log|csv|tsv|json|yaml|yml|xml|toml)$/i;

export interface StaticExposeResult {
  ok: true;
  mount: string;
  relPath: string;
  openUrl: string;
  localPath: string;
  attachment: MessageAttachment;
}

function getStringFlag(flags: Record<string, string | boolean>, key: string): string | undefined {
  const val = flags[key];
  return typeof val === 'string' && val.trim() ? val.trim() : undefined;
}

function slugifySegment(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return cleaned || 'preview';
}

function isWithinDir(parentDir: string, candidatePath: string): boolean {
  const parent = path.resolve(parentDir);
  const candidate = path.resolve(candidatePath);
  return candidate === parent || candidate.startsWith(parent + path.sep);
}

function encodeRelPathSegments(relPosix: string): string {
  const trailingSlash = relPosix.endsWith('/');
  const encoded = relPosix
    .split('/')
    .filter(Boolean)
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  return trailingSlash && encoded ? `${encoded}/` : encoded;
}

function isSensitiveRootDir(resolvedDir: string, stateDir: string): boolean {
  const home = os.homedir();
  const blocked = [
    path.parse(resolvedDir).root,
    path.resolve(stateDir),
    path.join(home, '.ssh'),
    path.join(home, '.aws'),
    path.join(home, '.gnupg'),
  ];
  return blocked.some((b) => resolvedDir === b);
}

function findLocalAgent(
  agents: DirectCliAgentConfig[],
  selector?: string,
): { agent: DirectCliAgentConfig; index: number } {
  if (!agents.length) {
    throw new Error('No local agents configured. Add one first with "bub agent add".');
  }
  if (!selector) {
    const envExt = process.env.BUBAI_EXTERNAL_ID?.trim() || process.env.BUBAI_BOT_ID?.trim();
    if (envExt) {
      const idx = agents.findIndex((a) => a.externalId === envExt);
      if (idx !== -1) return { agent: agents[idx]!, index: idx };
    }
    if (agents.length === 1) return { agent: agents[0]!, index: 0 };
    throw new Error(
      `Multiple local agents configured; specify --agent <externalId|name> (${agents.map((a) => a.externalId).join(', ')})`,
    );
  }
  const trimmed = selector.trim();
  const idx = agents.findIndex((a) => a.externalId === trimmed || a.name === trimmed);
  if (idx === -1) {
    throw new Error(`Local agent "${trimmed}" not found in config.json`);
  }
  return { agent: agents[idx]!, index: idx };
}

function copySafeDirectoryRecursive(
  srcDir: string,
  destDir: string,
  stateDir: string,
  rootBase: string,
): number {
  fs.mkdirSync(destDir, { recursive: true, mode: 0o700 });
  let totalBytes = 0;
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    if (entry.name === 'node_modules') continue;
    const srcPath = path.join(srcDir, entry.name);
    const relSegments = path.relative(rootBase, srcPath).split(path.sep).filter(Boolean);
    if (isHardBlacklistedPath({ relSegments, absolutePath: srcPath, stateDir })) continue;
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      totalBytes += copySafeDirectoryRecursive(srcPath, destPath, stateDir, rootBase);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
      totalBytes += fs.statSync(destPath).size;
    }
  }
  return totalBytes;
}

export function listStaticMounts(params: {
  agentSelector?: string;
  overrideConfigDir?: string;
}): { agent: DirectCliAgentConfig; allowedRoots: ResolvedAllowedRoot[] } {
  const stateDir = path.dirname(getConfigPath(params.overrideConfigDir));
  const cfg = loadCliConfig(params.overrideConfigDir);
  const { agent } = findLocalAgent(cfg.localAgents ?? [], params.agentSelector);
  const allowedRoots = deriveAllowedRoots({
    stateDir,
    externalId: agent.externalId,
    workingDir: agent.workingDir,
    configuredRoots: agent.staticServe?.allowedRoots,
    ensureStaticDir: true,
  });
  return { agent, allowedRoots };
}

export function addStaticMount(params: {
  dir: string;
  agentSelector?: string;
  rootId?: string;
  writable?: boolean;
  overrideConfigDir?: string;
}): { agent: DirectCliAgentConfig; added: LocalStaticServeAllowedRoot; allowedRoots: ResolvedAllowedRoot[] } {
  const stateDir = path.dirname(getConfigPath(params.overrideConfigDir));
  const resolvedInput = path.resolve(params.dir);
  if (!fs.existsSync(resolvedInput) || !fs.statSync(resolvedInput).isDirectory()) {
    throw new Error(`Directory does not exist: ${resolvedInput}`);
  }
  const realDir = fs.realpathSync(resolvedInput);
  if (isSensitiveRootDir(realDir, stateDir)) {
    throw new Error(`Refusing to add sensitive root directory: ${realDir}`);
  }

  const rootId = (params.rootId?.trim() || slugifySegment(path.basename(realDir))).trim();
  if (!VALID_ROOT_ID_RE.test(rootId)) {
    throw new Error(`Invalid mount root id "${rootId}". Use letters, digits, ., _, -.`);
  }
  if (RESERVED_ROOT_IDS.has(rootId)) {
    throw new Error(`Root id "${rootId}" is reserved for built-in default mounts`);
  }

  const cfg = loadCliConfig(params.overrideConfigDir);
  const localAgents = [...(cfg.localAgents ?? [])];
  const { agent, index } = findLocalAgent(localAgents, params.agentSelector);

  const existingRoots = [...(agent.staticServe?.allowedRoots ?? [])].filter((r) => r.id !== rootId);
  const added: LocalStaticServeAllowedRoot = {
    id: rootId,
    dir: realDir,
    writable: Boolean(params.writable),
  };
  existingRoots.push(added);

  const updated: DirectCliAgentConfig = {
    ...agent,
    staticServe: {
      ...(agent.staticServe ?? {}),
      allowedRoots: existingRoots,
    },
  };
  localAgents[index] = updated;
  saveCliConfig({ localAgents }, params.overrideConfigDir);

  const allowedRoots = deriveAllowedRoots({
    stateDir,
    externalId: updated.externalId,
    workingDir: updated.workingDir,
    configuredRoots: updated.staticServe?.allowedRoots,
    ensureStaticDir: true,
  });
  return { agent: updated, added, allowedRoots };
}

export function removeStaticMount(params: {
  rootId: string;
  agentSelector?: string;
  overrideConfigDir?: string;
}): { agent: DirectCliAgentConfig; removed: string; allowedRoots: ResolvedAllowedRoot[] } {
  const rootId = params.rootId.trim();
  if (!rootId) throw new Error('Expected rootId to remove');
  if (RESERVED_ROOT_IDS.has(rootId)) {
    throw new Error(`Cannot remove built-in default root "${rootId}"`);
  }

  const stateDir = path.dirname(getConfigPath(params.overrideConfigDir));
  const cfg = loadCliConfig(params.overrideConfigDir);
  const localAgents = [...(cfg.localAgents ?? [])];
  const { agent, index } = findLocalAgent(localAgents, params.agentSelector);

  const prevRoots = agent.staticServe?.allowedRoots ?? [];
  const nextRoots = prevRoots.filter((r) => r.id !== rootId);
  if (nextRoots.length === prevRoots.length) {
    throw new Error(`Custom static mount root "${rootId}" not found on agent ${agent.externalId}`);
  }

  const updated: DirectCliAgentConfig = {
    ...agent,
    staticServe: {
      ...(agent.staticServe ?? {}),
      allowedRoots: nextRoots,
    },
  };
  localAgents[index] = updated;
  saveCliConfig({ localAgents }, params.overrideConfigDir);

  const allowedRoots = deriveAllowedRoots({
    stateDir,
    externalId: updated.externalId,
    workingDir: updated.workingDir,
    configuredRoots: updated.staticServe?.allowedRoots,
    ensureStaticDir: true,
  });
  return { agent: updated, removed: rootId, allowedRoots };
}

export function exposeStaticTarget(params: {
  targetPath: string;
  mount?: string;
  entry?: string;
  name?: string;
  agentSelector?: string;
  installationId?: string;
  openBaseUrl?: string;
  overrideConfigDir?: string;
}): StaticExposeResult {
  const stateDir = path.dirname(getConfigPath(params.overrideConfigDir));
  const resolvedInput = path.resolve(params.targetPath);
  if (!fs.existsSync(resolvedInput)) {
    throw new Error(`Path does not exist: ${resolvedInput}`);
  }
  const targetReal = fs.realpathSync(resolvedInput);
  const targetStat = fs.statSync(targetReal);
  const isDir = targetStat.isDirectory();
  if (!isDir && !targetStat.isFile()) {
    throw new Error(`Only regular files or directories can be exposed: ${targetReal}`);
  }

  const targetLeafSegs = [path.basename(targetReal)];
  if (isHardBlacklistedPath({ relSegments: targetLeafSegs, absolutePath: targetReal, stateDir })) {
    throw new Error(`Refusing to expose sensitive path: ${targetReal}`);
  }

  const cfg = loadCliConfig(params.overrideConfigDir);
  const localAgents = cfg.localAgents ?? [];
  let matchedAgent: DirectCliAgentConfig | undefined;
  try {
    if (params.agentSelector || localAgents.length > 0) {
      matchedAgent = findLocalAgent(localAgents, params.agentSelector).agent;
    }
  } catch {
    matchedAgent = undefined;
  }

  const explicitAgent = Boolean(params.agentSelector?.trim() || params.overrideConfigDir);
  const externalId =
    (explicitAgent ? matchedAgent?.externalId : process.env.BUBAI_EXTERNAL_ID?.trim() || matchedAgent?.externalId) ||
    process.env.BUBAI_BOT_ID?.trim() ||
    'default';
  const botId =
    (explicitAgent ? matchedAgent?.externalId : process.env.BUBAI_BOT_ID?.trim() || matchedAgent?.externalId);
  const workspaceDirRaw = explicitAgent
    ? matchedAgent?.workingDir
    : process.env.BUBAI_ACTIVE_WORKDIR?.trim() || matchedAgent?.workingDir;
  const workspaceReal =
    workspaceDirRaw && fs.existsSync(workspaceDirRaw) ? fs.realpathSync(workspaceDirRaw) : null;
  const botStaticDir = explicitAgent
    ? resolveBotStaticDir(stateDir, externalId)
    : process.env.BUBAI_STATIC_SERVE_BOT_STATIC_DIR?.trim() || resolveBotStaticDir(stateDir, externalId);
  fs.mkdirSync(botStaticDir, { recursive: true, mode: 0o700 });
  const botStaticReal = fs.realpathSync(botStaticDir);

  const requestedMount = params.mount?.trim();
  if (requestedMount && requestedMount !== 'out' && requestedMount !== 'workspace') {
    throw new Error(`Unsupported --mount "${requestedMount}". Expected "out" or "workspace".`);
  }

  const entryFile = (params.entry?.trim() || 'index.html').replace(/^\/+/, '');
  if (entryFile.includes('..') || entryFile.includes('\\') || entryFile.includes('/')) {
    throw new Error(`Invalid --entry filename "${entryFile}"`);
  }

  const insideWorkspace = Boolean(workspaceReal && isWithinDir(workspaceReal, targetReal));
  const insideBotStatic = isWithinDir(botStaticReal, targetReal);

  let effectiveMount: 'out' | 'workspace';
  let relPath: string;
  let finalLocalPath: string;
  let totalBytes: number;

  if (requestedMount === 'workspace' || (!requestedMount && insideWorkspace && !insideBotStatic)) {
    if (!workspaceReal || !insideWorkspace) {
      throw new Error(`Path "${targetReal}" is outside the workspace directory`);
    }
    effectiveMount = 'workspace';
    const relFromWs = path.relative(workspaceReal, targetReal).split(path.sep).filter(Boolean);
    if (isHardBlacklistedPath({ relSegments: relFromWs, absolutePath: targetReal, stateDir })) {
      throw new Error(`Refusing to expose sensitive workspace path: ${relFromWs.join('/')}`);
    }
    const baseRel = relFromWs.join('/');
    if (isDir) {
      const entryCandidate = path.join(targetReal, entryFile);
      const hasEntry = fs.existsSync(entryCandidate) && fs.statSync(entryCandidate).isFile();
      relPath = hasEntry ? (baseRel ? `${baseRel}/${entryFile}` : entryFile) : baseRel ? `${baseRel}/` : '';
      totalBytes = hasEntry ? fs.statSync(entryCandidate).size : 0;
    } else {
      relPath = baseRel;
      totalBytes = targetStat.size;
    }
    finalLocalPath = targetReal;
  } else {
    effectiveMount = 'out';
    if (insideBotStatic) {
      const relFromOut = path.relative(botStaticReal, targetReal).split(path.sep).filter(Boolean);
      const baseRel = relFromOut.join('/');
      if (isDir) {
        const entryCandidate = path.join(targetReal, entryFile);
        const hasEntry = fs.existsSync(entryCandidate) && fs.statSync(entryCandidate).isFile();
        relPath = hasEntry ? (baseRel ? `${baseRel}/${entryFile}` : entryFile) : baseRel ? `${baseRel}/` : '';
        totalBytes = hasEntry ? fs.statSync(entryCandidate).size : 0;
      } else {
        relPath = baseRel;
        totalBytes = targetStat.size;
      }
      finalLocalPath = targetReal;
    } else {
      const baseLabel = params.name?.trim() || path.basename(targetReal, path.extname(targetReal));
      const slug = `${slugifySegment(baseLabel)}-${randomBytes(3).toString('hex')}`;
      const destDir = path.join(botStaticReal, slug);
      fs.mkdirSync(destDir, { recursive: true, mode: 0o700 });
      if (isDir) {
        totalBytes = copySafeDirectoryRecursive(targetReal, destDir, stateDir, targetReal);
        const entryCandidate = path.join(destDir, entryFile);
        const hasEntry = fs.existsSync(entryCandidate) && fs.statSync(entryCandidate).isFile();
        relPath = hasEntry ? `${slug}/${entryFile}` : `${slug}/`;
        finalLocalPath = destDir;
      } else {
        const safeName = path.basename(targetReal).replace(/[^a-zA-Z0-9._\u4e00-\u9fa5-]+/g, '_') || 'file';
        const destFile = path.join(destDir, safeName);
        fs.copyFileSync(targetReal, destFile);
        totalBytes = fs.statSync(destFile).size;
        relPath = `${slug}/${safeName}`;
        finalLocalPath = destFile;
      }
    }
  }

  const installationId =
    params.installationId?.trim() || process.env.BUBAI_STATIC_SERVE_INSTALLATION_ID?.trim() || undefined;
  const openBaseUrl =
    params.openBaseUrl?.trim() ||
    process.env.BUBAI_STATIC_SERVE_OPEN_BASE_URL?.trim() ||
    (installationId ? `/api/static/open/${installationId}` : '/api/static/open/default');

  const encodedRel = encodeRelPathSegments(relPath);
  const openUrl = `${openBaseUrl.replace(/\/+$/, '')}/${encodeURIComponent(effectiveMount)}${encodedRel ? `/${encodedRel}` : '/'}`;
  let attachmentUrl = openUrl;
  try {
    const parsedOpen = new URL(openUrl);
    if (parsedOpen.pathname.startsWith('/api/static/open/')) {
      attachmentUrl = `${parsedOpen.pathname}${parsedOpen.search}`;
    }
  } catch {
    // openUrl is already a relative path
  }
  const displayName = params.name?.trim() || path.basename(targetReal);
  const previewKind: MessageAttachmentPreviewKind = isDir
    ? 'static-site'
    : INLINE_DOC_EXT_RE.test(displayName)
      ? 'inline-doc'
      : 'static-file';

  const attachment: MessageAttachment = {
    id: randomUUID(),
    name: displayName,
    mimeType: isDir ? 'text/html' : detectStaticMimeType(targetReal),
    size: totalBytes,
    url: attachmentUrl,
    kind: 'live_mount',
    previewUrl: attachmentUrl,
    previewKind,
    staticMeta: {
      ...(installationId ? { installationId } : {}),
      ...(botId ? { botId } : {}),
      mount: effectiveMount,
      relPath,
      ...(isDir ? { entryFile } : {}),
      mode: 'gateway_tunnel',
    },
  };

  return {
    ok: true,
    mount: effectiveMount,
    relPath,
    openUrl,
    localPath: finalLocalPath,
    attachment,
  };
}

export async function runStaticCommand(params: {
  sub: string | undefined;
  rest: string[];
  flags: Record<string, string | boolean>;
  onRefreshAgent?: (externalId: string) => Promise<void>;
}): Promise<void> {
  const { sub, rest, flags, onRefreshAgent } = params;
  const asJson = Boolean(flags.json);
  const agentSelector = getStringFlag(flags, 'agent');

  if (sub === 'mount') {
    const action = rest[0];
    if (!action || action === 'list' || action === 'ls') {
      const res = listStaticMounts({ agentSelector });
      if (asJson) {
        console.log(JSON.stringify({ ok: true, agent: { externalId: res.agent.externalId, name: res.agent.name }, allowedRoots: res.allowedRoots }, null, 2));
      } else {
        console.log(
          formatTable(
            ['ROOT ID', 'DIRECTORY', 'MODE', 'EXISTS'],
            res.allowedRoots.map((r) => [r.id, r.dir, r.writable ? 'read-write' : 'read-only', r.exists ? 'yes' : 'no']),
          ),
        );
      }
      return;
    }

    if (action === 'add') {
      const dir = rest[1] || getStringFlag(flags, 'dir');
      if (!dir) {
        throw new Error('Usage: bub static mount add <dir> --agent <id> [--id <rootId>] [--writable] [--json]');
      }
      const res = addStaticMount({
        dir,
        agentSelector,
        rootId: getStringFlag(flags, 'id'),
        writable: Boolean(flags.writable),
      });
      await onRefreshAgent?.(res.agent.externalId).catch(() => {});
      if (asJson) {
        console.log(JSON.stringify({ ok: true, agent: { externalId: res.agent.externalId, name: res.agent.name }, added: res.added, allowedRoots: res.allowedRoots }, null, 2));
      } else {
        console.log(`Added static mount root "${res.added.id}" (${res.added.dir}) to ${res.agent.name} (${res.agent.externalId}).`);
      }
      return;
    }

    if (action === 'remove' || action === 'rm') {
      const rootId = rest[1] || getStringFlag(flags, 'id');
      if (!rootId) {
        throw new Error('Usage: bub static mount remove <rootId> --agent <id> [--json]');
      }
      const res = removeStaticMount({ rootId, agentSelector });
      await onRefreshAgent?.(res.agent.externalId).catch(() => {});
      if (asJson) {
        console.log(JSON.stringify({ ok: true, agent: { externalId: res.agent.externalId, name: res.agent.name }, removed: res.removed, allowedRoots: res.allowedRoots }, null, 2));
      } else {
        console.log(`Removed static mount root "${res.removed}" from ${res.agent.name} (${res.agent.externalId}).`);
      }
      return;
    }

    throw new Error('Usage: bub static mount <list|add|remove> --agent <id>');
  }

  if (sub === 'expose') {
    const targetPath = rest[0] || getStringFlag(flags, 'path');
    if (!targetPath) {
      throw new Error(
        'Usage: bub static expose <file-or-dir> [--live | --snapshot] [--mount out|workspace] [--entry index.html] [--name <label>] [--no-attach] [--json]',
      );
    }
    const token = resolveTurnPostToken();
    const ipcSocket = process.env.BUBAI_IPC_SOCKET?.trim() || undefined;
    const requestedMount = getStringFlag(flags, 'mount');
    const forceLive = Boolean(flags.live);
    const forceSnapshot = Boolean(flags.snapshot);
    const shouldAttach = !Boolean(flags['no-attach']);
    const useLiveTunnel = forceLive || (requestedMount === 'workspace' && !forceSnapshot);

    if (token && !useLiveTunnel) {
      try {
        const snap = await staticExposeViaDaemon(
          {
            token,
            action: 'snapshot',
            targetPath: path.resolve(targetPath),
            name: getStringFlag(flags, 'name'),
            entry: getStringFlag(flags, 'entry'),
            attach: shouldAttach,
          },
          ipcSocket,
        );
        if (asJson) {
          console.log(JSON.stringify(snap, null, 2));
        } else {
          if (snap.mode === 'upload') {
            console.log(
              `Exposed unified file attachment (${snap.totalBytes ?? 0} bytes, file: ${snap.entryFile ?? path.basename(targetPath)})`,
            );
          } else {
            console.log(
              `Exposed hosted snapshot (${snap.fileCount ?? 1} files, ${snap.totalBytes ?? 0} bytes, entry: ${snap.entryFile ?? 'index.html'})`,
            );
          }
          console.log(`Preview URL: ${snap.openUrl}`);
          if (snap.attached) {
            console.log('Attached as interactive preview card to this turn.');
          }
        }
        return;
      } catch (err) {
        const status = (err as { status?: number } | null)?.status;
        if (forceSnapshot || status !== 404) {
          throw err;
        }
        // Older server without /api/static/bundles — fall through cleanly to gateway_tunnel.
      }
    }

    const res = exposeStaticTarget({
      targetPath,
      mount: requestedMount,
      entry: getStringFlag(flags, 'entry'),
      name: getStringFlag(flags, 'name'),
      agentSelector,
      installationId: getStringFlag(flags, 'installation-id'),
      openBaseUrl: getStringFlag(flags, 'open-base-url'),
    });

    let attached = false;
    if (token && shouldAttach) {
      await staticExposeViaDaemon(
        {
          token,
          action: 'stage',
          attachment: res.attachment,
          openUrl: res.openUrl,
        },
        ipcSocket,
      );
      attached = true;
    }

    if (asJson) {
      console.log(JSON.stringify({ ...res, mode: 'gateway_tunnel', attached }, null, 2));
    } else {
      console.log(`Exposed /${res.mount}/${res.relPath}`);
      console.log(`Preview URL: ${res.openUrl}`);
      if (attached) {
        console.log('Attached as interactive preview card to this turn.');
      }
    }
    return;
  }

  throw new Error(
    'Usage: bub static mount <list|add|remove> --agent <id> | bub static expose <file-or-dir> [--live | --snapshot] [--mount out|workspace] [--entry index.html] [--name <label>] [--no-attach] [--json]',
  );
}
