import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { physicalPath } from '../../core/process/index.js';
import { writeJson } from '../../transports/gateway/state-file.js';
import { isValidWorktreeBaseRef, type WorkspaceMode } from './options.js';
import type { CliAgent, CliDiagnosticEvent } from './types.js';

export interface GitRepoInfo {
  repoRoot: string;
  commonGitDir: string;
  repoHash: string;
}

export interface ManagedWorktreeRecord {
  id: string;
  repoHash: string;
  scopeHash: string;
  repoRoot: string;
  commonGitDir: string;
  worktreePath: string;
  branch: string;
  baseRef: string;
  scopeKey: string;
  agentExternalId?: string;
  agentName?: string;
  createdAt: number;
  lastUsedAt: number;
}

export interface ManagedWorktreeStatus extends ManagedWorktreeRecord {
  exists: boolean;
  dirty: boolean;
  merged: boolean;
  unmergedCommits: number;
}

export interface ResolveTurnWorkspaceParams {
  agent: Pick<CliAgent, 'workingDir' | 'runtime'> & {
    externalId?: string;
    name?: string;
  };
  modeOverride?: 'inherit' | WorkspaceMode;
  worktreeBaseOverride?: string;
  inheritedWorkdir?: string;
  scopeKey: string;
  stateDir: string;
  tracker?: WorkspaceTracker;
  onDiagnostic?: (event: CliDiagnosticEvent) => void;
}

export interface ResolvedTurnWorkspace {
  workingDir: string;
  mode: WorkspaceMode;
  isWorktree: boolean;
  inherited?: boolean;
  branch?: string;
  baseRef?: string;
  repoRoot?: string;
  commonGitDir?: string;
  repoHash?: string;
  scopeHash?: string;
  fallbackReason?: 'not-git-repo';
}

export interface PruneManagedWorktreesOptions {
  dryRun?: boolean;
  maxAgeHours?: number;
  force?: boolean;
  activePaths?: Set<string>;
  now?: number;
}

export interface PruneManagedWorktreesResult {
  dryRun: boolean;
  removed: Array<{
    id: string;
    worktreePath: string;
    branch: string;
    reason: 'missing' | 'pruned' | 'forced';
    branchDeleted: boolean;
  }>;
  skipped: Array<{
    id: string;
    worktreePath: string;
    branch: string;
    reason: 'active' | 'dirty' | 'unmerged' | 'recent' | 'unsafe-path' | 'error';
    error?: string;
  }>;
}

interface WorktreeIndexFile {
  version: 1;
  worktrees: Record<string, ManagedWorktreeRecord>;
}

const ENV_TEMPLATE_NAMES = new Set(['.env.example', '.env.sample', '.env.template']);
const GIT_SYNC_TIMEOUT_MS = 3_000;
const GIT_ASYNC_TIMEOUT_MS = 30_000;

const scopeLocks = new Map<string, Promise<void>>();
const indexLocks = new Map<string, Promise<void>>();

function gitEnv(): NodeJS.ProcessEnv {
  return { ...process.env, GIT_TERMINAL_PROMPT: '0' };
}

function normalizePath(input: string): string {
  try {
    return physicalPath(path.resolve(input));
  } catch {
    return path.resolve(input);
  }
}

function isPathInside(child: string, parent: string): boolean {
  const normParent = normalizePath(parent);
  const normChild = normalizePath(child);
  const rel = path.relative(normParent, normChild);
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function gitSync(cwd: string, args: readonly string[], timeoutMs = GIT_SYNC_TIMEOUT_MS): string {
  return execFileSync('git', args, {
    cwd,
    env: gitEnv(),
    encoding: 'utf8',
    timeout: timeoutMs,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
}

function gitAsync(
  cwd: string,
  args: readonly string[],
  timeoutMs = GIT_ASYNC_TIMEOUT_MS,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      'git',
      args,
      {
        cwd,
        env: gitEnv(),
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
      },
      (err, stdout, stderr) => {
        if (err) {
          const detail = stderr?.trim() || stdout?.trim() || err.message;
          reject(new Error(`git ${args[0] ?? ''} failed: ${detail}`, { cause: err }));
          return;
        }
        resolve({ stdout: stdout ?? '', stderr: stderr ?? '' });
      },
    );
    child.stdin?.end();
  });
}

async function withKeyLock<T>(
  locks: Map<string, Promise<void>>,
  key: string,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = locks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => gate, () => gate);
  locks.set(key, tail);
  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (locks.get(key) === tail) {
      locks.delete(key);
    }
  }
}

export function detectGitRepoRoot(dir: string): GitRepoInfo | null {
  if (!dir || typeof dir !== 'string') return null;
  try {
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return null;
    const rawTopLevel = gitSync(dir, ['rev-parse', '--show-toplevel']).trim();
    if (!rawTopLevel) return null;
    const rawCommonDir = gitSync(dir, ['rev-parse', '--git-common-dir']).trim();
    if (!rawCommonDir) return null;
    const repoRoot = normalizePath(rawTopLevel);
    const commonGitDir = normalizePath(path.resolve(dir, rawCommonDir));
    const repoHash = createHash('sha256').update(commonGitDir).digest('hex').slice(0, 12);
    return { repoRoot, commonGitDir, repoHash };
  } catch {
    return null;
  }
}

export async function isWorktreeDirty(dir: string): Promise<boolean> {
  const { stdout } = await gitAsync(dir, ['status', '--porcelain']);
  return stdout.trim().length > 0;
}

export class WorkspaceTracker {
  private readonly counts = new Map<string, number>();

  acquire(commonGitDir: string): () => void {
    const key = normalizePath(commonGitDir);
    this.counts.set(key, (this.counts.get(key) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = (this.counts.get(key) ?? 1) - 1;
      if (next <= 0) this.counts.delete(key);
      else this.counts.set(key, next);
    };
  }

  activeCount(commonGitDir: string): number {
    return this.counts.get(normalizePath(commonGitDir)) ?? 0;
  }
}

export function worktreesIndexPath(stateDir: string): string {
  return path.join(path.resolve(stateDir), 'worktrees', 'index.json');
}

function readWorktreeIndex(indexPath: string): WorktreeIndexFile {
  try {
    const parsed = JSON.parse(fs.readFileSync(indexPath, 'utf8')) as Partial<WorktreeIndexFile>;
    if (parsed && typeof parsed === 'object' && parsed.worktrees && typeof parsed.worktrees === 'object') {
      return { version: 1, worktrees: { ...parsed.worktrees } };
    }
  } catch {
    // Missing or unreadable index starts empty.
  }
  return { version: 1, worktrees: {} };
}

async function updateWorktreeIndex<T>(
  stateDir: string,
  mutator: (index: WorktreeIndexFile) => T | Promise<T>,
): Promise<T> {
  const indexPath = worktreesIndexPath(stateDir);
  const lockKey = normalizePath(indexPath);
  return withKeyLock(indexLocks, lockKey, async () => {
    const index = readWorktreeIndex(indexPath);
    const result = await mutator(index);
    writeJson(indexPath, index);
    return result;
  });
}

function currentGitBranchSync(dir: string): string | undefined {
  try {
    const out = gitSync(dir, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
    return out || undefined;
  } catch {
    return undefined;
  }
}

async function gitRefExistsAsCommit(cwd: string, ref: string): Promise<boolean> {
  try {
    await gitAsync(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
    return true;
  } catch {
    return false;
  }
}

async function gitBranchExists(cwd: string, branch: string): Promise<boolean> {
  try {
    await gitAsync(cwd, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]);
    return true;
  } catch {
    return false;
  }
}

async function isBranchCheckedOutElsewhere(
  repoRoot: string,
  branch: string,
  expectedPath: string,
): Promise<boolean> {
  try {
    const { stdout } = await gitAsync(repoRoot, ['worktree', 'list', '--porcelain']);
    const targetRef = `refs/heads/${branch}`;
    const normExpected = normalizePath(expectedPath);
    let currentWorktree: string | undefined;
    for (const rawLine of stdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) {
        currentWorktree = undefined;
        continue;
      }
      if (line.startsWith('worktree ')) {
        currentWorktree = normalizePath(line.slice('worktree '.length).trim());
      } else if (line.startsWith('branch ')) {
        const ref = line.slice('branch '.length).trim();
        if (ref === targetRef && currentWorktree && currentWorktree !== normExpected) {
          return true;
        }
      }
    }
  } catch {
    // Fall through; git worktree add will report if checked out.
  }
  return false;
}

async function isGitIgnored(repoRoot: string, name: string): Promise<boolean> {
  try {
    await gitAsync(repoRoot, ['check-ignore', '-q', '--', name]);
    return true;
  } catch {
    return false;
  }
}

async function linkIgnoredEnvFiles(repoRoot: string, worktreePath: string): Promise<void> {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(repoRoot, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (!/^\.env(?:\..+)?$/.test(entry.name)) continue;
    if (ENV_TEMPLATE_NAMES.has(entry.name.toLowerCase())) continue;
    if (!(await isGitIgnored(repoRoot, entry.name))) continue;
    const target = path.join(worktreePath, entry.name);
    if (fs.lstatSync(target, { throwIfNoEntry: false })) continue;
    try {
      fs.symlinkSync(path.join(repoRoot, entry.name), target);
    } catch {
      // Ignore concurrent symlink races or unsupported platforms.
    }
  }
}

function resolveSubdirInWorktree(repoRoot: string, agentWorkingDir: string, wtRoot: string): string {
  const rel = path.relative(repoRoot, normalizePath(agentWorkingDir));
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return wtRoot;
  const candidate = path.join(wtRoot, rel);
  try {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
      return normalizePath(candidate);
    }
  } catch {
    // Fallback to worktree root.
  }
  return wtRoot;
}

export async function resolveTurnWorkspace(
  params: ResolveTurnWorkspaceParams,
): Promise<ResolvedTurnWorkspace> {
  const {
    agent,
    modeOverride,
    worktreeBaseOverride,
    inheritedWorkdir,
    scopeKey,
    stateDir,
    tracker,
    onDiagnostic,
  } = params;

  if (modeOverride === 'inherit' && typeof inheritedWorkdir === 'string' && inheritedWorkdir.trim()) {
    const candidate = inheritedWorkdir.trim();
    const inheritedGit = detectGitRepoRoot(candidate);
    const agentGit = detectGitRepoRoot(agent.workingDir);
    if (inheritedGit && agentGit && inheritedGit.commonGitDir === agentGit.commonGitDir) {
      const resolvedInherited = normalizePath(candidate);
      let isWorktree = false;
      try {
        isWorktree = fs.statSync(path.join(inheritedGit.repoRoot, '.git')).isFile();
      } catch {
        isWorktree = false;
      }
      const workingDir =
        inheritedGit.repoRoot !== agentGit.repoRoot
          ? resolveSubdirInWorktree(agentGit.repoRoot, agent.workingDir, inheritedGit.repoRoot)
          : resolvedInherited;
      const branch = currentGitBranchSync(workingDir);
      return {
        workingDir,
        mode: isWorktree ? 'worktree' : 'local',
        isWorktree,
        inherited: true,
        ...(branch ? { branch } : {}),
        repoRoot: agentGit.repoRoot,
        commonGitDir: agentGit.commonGitDir,
        repoHash: agentGit.repoHash,
      };
    }
  }

  const effectiveMode: WorkspaceMode =
    modeOverride && modeOverride !== 'inherit'
      ? modeOverride
      : (agent.runtime?.workspaceMode ?? 'local');

  if (effectiveMode === 'local') {
    const gitInfo = detectGitRepoRoot(agent.workingDir);
    return {
      workingDir: agent.workingDir,
      mode: 'local',
      isWorktree: false,
      ...(gitInfo
        ? {
            repoRoot: gitInfo.repoRoot,
            commonGitDir: gitInfo.commonGitDir,
            repoHash: gitInfo.repoHash,
          }
        : {}),
    };
  }

  const gitInfo = detectGitRepoRoot(agent.workingDir);
  if (!gitInfo) {
    onDiagnostic?.({
      code: 'workspace.not_git_repo',
      level: 'warn',
      message: `Working directory "${agent.workingDir}" is not a git repository; falling back to local mode`,
      timestamp: Date.now(),
    });
    return {
      workingDir: agent.workingDir,
      mode: 'local',
      isWorktree: false,
      fallbackReason: 'not-git-repo',
    };
  }

  const scopeHash = createHash('sha256').update(scopeKey).digest('hex').slice(0, 10);
  const id = `${gitInfo.repoHash}/${scopeHash}`;
  const defaultBranch = `bub/${scopeHash}`;
  const managedRoot = path.join(path.resolve(stateDir), 'worktrees');
  const worktreePath = path.join(managedRoot, gitInfo.repoHash, scopeHash);

  return withKeyLock(scopeLocks, id, async () => {
    // 1. Sticky reuse: if a valid managed worktree already exists for (repoHash, scopeHash), ALWAYS reuse it.
    if (fs.existsSync(worktreePath)) {
      const existingGit = detectGitRepoRoot(worktreePath);
      const physWt = normalizePath(worktreePath);
      if (
        existingGit &&
        existingGit.commonGitDir === gitInfo.commonGitDir &&
        existingGit.repoRoot === physWt
      ) {
        await linkIgnoredEnvFiles(gitInfo.repoRoot, physWt);
        const currentBranch = currentGitBranchSync(physWt) ?? defaultBranch;
        const now = Date.now();
        const record = await updateWorktreeIndex(stateDir, (index) => {
          const prev = index.worktrees[id];
          const next: ManagedWorktreeRecord = {
            id,
            repoHash: gitInfo.repoHash,
            scopeHash,
            repoRoot: gitInfo.repoRoot,
            commonGitDir: gitInfo.commonGitDir,
            worktreePath: physWt,
            branch: currentBranch,
            baseRef: prev?.baseRef ?? (worktreeBaseOverride?.trim() || agent.runtime?.worktreeBase?.trim() || 'HEAD'),
            scopeKey: prev?.scopeKey ?? scopeKey,
            ...(agent.externalId ? { agentExternalId: agent.externalId } : prev?.agentExternalId ? { agentExternalId: prev.agentExternalId } : {}),
            ...(agent.name ? { agentName: agent.name } : prev?.agentName ? { agentName: prev.agentName } : {}),
            createdAt: prev?.createdAt ?? now,
            lastUsedAt: now,
          };
          index.worktrees[id] = next;
          return next;
        });
        return {
          workingDir: resolveSubdirInWorktree(gitInfo.repoRoot, agent.workingDir, physWt),
          mode: effectiveMode,
          isWorktree: true,
          branch: currentBranch,
          baseRef: record.baseRef,
          repoRoot: gitInfo.repoRoot,
          commonGitDir: gitInfo.commonGitDir,
          repoHash: gitInfo.repoHash,
          scopeHash,
        };
      }
      // Clean up empty leftover directory from a previously aborted creation.
      try {
        if (fs.statSync(worktreePath).isDirectory() && fs.readdirSync(worktreePath).length === 0) {
          fs.rmdirSync(worktreePath);
        }
      } catch {
        // Let git worktree add handle or report error.
      }
    }

    // 2. worktree-auto: use local ONLY when main working tree is clean AND no concurrent turn is active on this repo.
    if (effectiveMode === 'worktree-auto') {
      const active = tracker?.activeCount(gitInfo.commonGitDir) ?? 0;
      const dirty = active === 0 ? await isWorktreeDirty(gitInfo.repoRoot) : true;
      if (!dirty && active === 0) {
        return {
          workingDir: agent.workingDir,
          mode: 'local',
          isWorktree: false,
          repoRoot: gitInfo.repoRoot,
          commonGitDir: gitInfo.commonGitDir,
          repoHash: gitInfo.repoHash,
          scopeHash,
        };
      }
    }

    // 3. Resolve & verify base ref, falling back to HEAD with diagnostic warning if configured ref is absent.
    const requestedBase =
      worktreeBaseOverride?.trim() || agent.runtime?.worktreeBase?.trim() || 'HEAD';
    let effectiveBaseRef = requestedBase;
    if (!isValidWorktreeBaseRef(requestedBase)) {
      onDiagnostic?.({
        code: 'workspace.invalid_base_ref',
        level: 'warn',
        message: `Invalid worktree base ref "${requestedBase}"; falling back to HEAD`,
        timestamp: Date.now(),
      });
      effectiveBaseRef = 'HEAD';
    } else if (!(await gitRefExistsAsCommit(gitInfo.repoRoot, requestedBase))) {
      if (requestedBase !== 'HEAD') {
        onDiagnostic?.({
          code: 'workspace.base_ref_fallback',
          level: 'warn',
          message: `Worktree base ref "${requestedBase}" not found in ${gitInfo.repoRoot}; falling back to HEAD`,
          timestamp: Date.now(),
        });
        effectiveBaseRef = 'HEAD';
      }
    }

    // 4. Create managed git worktree.
    fs.mkdirSync(path.dirname(worktreePath), { recursive: true, mode: 0o700 });
    await gitAsync(gitInfo.repoRoot, ['worktree', 'prune']).catch(() => {});

    let actualBranch = defaultBranch;
    const branchExists = await gitBranchExists(gitInfo.repoRoot, defaultBranch);
    if (branchExists) {
      const checkedOutElsewhere = await isBranchCheckedOutElsewhere(
        gitInfo.repoRoot,
        defaultBranch,
        worktreePath,
      );
      if (!checkedOutElsewhere) {
        await gitAsync(gitInfo.repoRoot, ['worktree', 'add', worktreePath, defaultBranch]);
      } else {
        actualBranch = `${defaultBranch}-${Date.now().toString(36)}`;
        await gitAsync(gitInfo.repoRoot, [
          'worktree',
          'add',
          '-b',
          actualBranch,
          worktreePath,
          effectiveBaseRef,
        ]);
      }
    } else {
      await gitAsync(gitInfo.repoRoot, [
        'worktree',
        'add',
        '-b',
        actualBranch,
        worktreePath,
        effectiveBaseRef,
      ]);
    }

    const physWt = normalizePath(worktreePath);
    await linkIgnoredEnvFiles(gitInfo.repoRoot, physWt);

    const now = Date.now();
    await updateWorktreeIndex(stateDir, (index) => {
      const prev = index.worktrees[id];
      index.worktrees[id] = {
        id,
        repoHash: gitInfo.repoHash,
        scopeHash,
        repoRoot: gitInfo.repoRoot,
        commonGitDir: gitInfo.commonGitDir,
        worktreePath: physWt,
        branch: actualBranch,
        baseRef: effectiveBaseRef,
        scopeKey,
        ...(agent.externalId ? { agentExternalId: agent.externalId } : {}),
        ...(agent.name ? { agentName: agent.name } : {}),
        createdAt: prev?.createdAt ?? now,
        lastUsedAt: now,
      };
    });

    return {
      workingDir: resolveSubdirInWorktree(gitInfo.repoRoot, agent.workingDir, physWt),
      mode: effectiveMode,
      isWorktree: true,
      branch: actualBranch,
      baseRef: effectiveBaseRef,
      repoRoot: gitInfo.repoRoot,
      commonGitDir: gitInfo.commonGitDir,
      repoHash: gitInfo.repoHash,
      scopeHash,
    };
  });
}

async function revListCount(cwd: string, range: string): Promise<number | null> {
  try {
    const { stdout } = await gitAsync(cwd, ['rev-list', '--count', range]);
    const count = Number(stdout.trim());
    return Number.isFinite(count) ? count : null;
  } catch {
    return null;
  }
}

async function computeUnmergedCommits(
  record: ManagedWorktreeRecord,
  exists: boolean,
): Promise<{ unmergedCommits: number; merged: boolean }> {
  const repoExists = Boolean(record.repoRoot && fs.existsSync(record.repoRoot));
  if (!exists && !repoExists) {
    return { unmergedCommits: 0, merged: true };
  }

  // Resolve the tip commit of this worktree/branch.
  let tipSha: string | null = null;
  if (exists) {
    try {
      const { stdout } = await gitAsync(record.worktreePath, ['rev-parse', '--verify', 'HEAD^{commit}']);
      tipSha = stdout.trim() || null;
    } catch {
      return { unmergedCommits: 1, merged: false };
    }
  } else if (repoExists) {
    try {
      const { stdout } = await gitAsync(record.repoRoot, [
        'rev-parse',
        '--verify',
        '--quiet',
        `refs/heads/${record.branch}^{commit}`,
      ]);
      tipSha = stdout.trim() || null;
    } catch {
      return { unmergedCommits: 0, merged: true };
    }
  }

  if (!tipSha) return { unmergedCommits: 0, merged: true };
  if (!repoExists) {
    return { unmergedCommits: 1, merged: false };
  }

  const preferredBase = record.baseRef && isValidWorktreeBaseRef(record.baseRef) ? record.baseRef : 'HEAD';
  const baseExists = await gitRefExistsAsCommit(record.repoRoot, preferredBase);
  const effectiveBase = baseExists ? preferredBase : 'HEAD';

  const countVsBase = await revListCount(record.repoRoot, `${effectiveBase}..${tipSha}`);
  if (countVsBase === null) {
    return { unmergedCommits: 1, merged: false };
  }
  if (countVsBase === 0) {
    return { unmergedCommits: 0, merged: true };
  }
  if (effectiveBase !== 'HEAD') {
    const countVsHead = await revListCount(record.repoRoot, `HEAD..${tipSha}`);
    if (countVsHead === 0) {
      return { unmergedCommits: 0, merged: true };
    }
  }
  return { unmergedCommits: countVsBase, merged: false };
}

export async function listManagedWorktrees(stateDir: string): Promise<ManagedWorktreeStatus[]> {
  const index = readWorktreeIndex(worktreesIndexPath(stateDir));
  const records = Object.values(index.worktrees).sort((a, b) => b.lastUsedAt - a.lastUsedAt);
  const results: ManagedWorktreeStatus[] = [];

  for (const record of records) {
    let exists = false;
    try {
      exists = fs.existsSync(record.worktreePath) && fs.statSync(record.worktreePath).isDirectory();
    } catch {
      exists = false;
    }

    let dirty = false;
    if (exists) {
      try {
        dirty = await isWorktreeDirty(record.worktreePath);
      } catch {
        // Fail-safe: unreadable/corrupt worktree is treated as dirty so default prune never destroys it.
        dirty = true;
      }
    }

    const { unmergedCommits, merged } = await computeUnmergedCommits(record, exists);
    results.push({
      ...record,
      exists,
      dirty,
      merged,
      unmergedCommits,
    });
  }

  return results;
}

export async function pruneManagedWorktrees(
  stateDir: string,
  opts: PruneManagedWorktreesOptions = {},
): Promise<PruneManagedWorktreesResult> {
  const dryRun = Boolean(opts.dryRun);
  const force = Boolean(opts.force);
  const now = opts.now ?? Date.now();
  const maxAgeMs =
    opts.maxAgeHours !== undefined && Number.isFinite(opts.maxAgeHours) && opts.maxAgeHours > 0
      ? opts.maxAgeHours * 3_600_000
      : 0;
  const activeSet = new Set<string>();
  if (opts.activePaths) {
    for (const p of opts.activePaths) {
      if (p) activeSet.add(normalizePath(p));
    }
  }

  const managedRoot = path.join(path.resolve(stateDir), 'worktrees');
  const items = await listManagedWorktrees(stateDir);
  const removed: PruneManagedWorktreesResult['removed'] = [];
  const skipped: PruneManagedWorktreesResult['skipped'] = [];
  const idsToRemove = new Set<string>();
  const reposToPrune = new Set<string>();

  for (const item of items) {
    const normWt = normalizePath(item.worktreePath);
    const normRepo = item.repoRoot ? normalizePath(item.repoRoot) : '';

    // Hard safety guard: never operate outside <stateDir>/worktrees/ or on repoRoot itself.
    if (!isPathInside(normWt, managedRoot) || (normRepo && normWt === normRepo)) {
      skipped.push({
        id: item.id,
        worktreePath: item.worktreePath,
        branch: item.branch,
        reason: 'unsafe-path',
      });
      continue;
    }

    if (activeSet.has(normWt)) {
      skipped.push({
        id: item.id,
        worktreePath: item.worktreePath,
        branch: item.branch,
        reason: 'active',
      });
      continue;
    }

    const repoExists = Boolean(item.repoRoot && fs.existsSync(item.repoRoot));

    // Missing directory: always clean up stale metadata; delete bub/* branch only if safe or forced.
    if (!item.exists) {
      let branchDeleted = false;
      if (!dryRun) {
        if (repoExists) {
          reposToPrune.add(item.repoRoot);
          await gitAsync(item.repoRoot, ['worktree', 'prune']).catch(() => {});
          if (item.branch.startsWith('bub/') && (force || item.unmergedCommits === 0)) {
            const existsBranch = await gitBranchExists(item.repoRoot, item.branch);
            if (existsBranch) {
              try {
                await gitAsync(item.repoRoot, ['branch', force ? '-D' : '-d', item.branch]);
                branchDeleted = true;
              } catch {
                branchDeleted = false;
              }
            }
          }
        }
        idsToRemove.add(item.id);
      }
      removed.push({
        id: item.id,
        worktreePath: item.worktreePath,
        branch: item.branch,
        reason: 'missing',
        branchDeleted,
      });
      continue;
    }

    // Age threshold check (applies to existing worktrees).
    if (maxAgeMs > 0 && now - item.lastUsedAt < maxAgeMs) {
      skipped.push({
        id: item.id,
        worktreePath: item.worktreePath,
        branch: item.branch,
        reason: 'recent',
      });
      continue;
    }

    // Iron-clad safety rules: default (!force) NEVER deletes dirty or unmerged worktrees.
    if (!force && item.dirty) {
      skipped.push({
        id: item.id,
        worktreePath: item.worktreePath,
        branch: item.branch,
        reason: 'dirty',
      });
      continue;
    }
    if (!force && item.unmergedCommits > 0) {
      skipped.push({
        id: item.id,
        worktreePath: item.worktreePath,
        branch: item.branch,
        reason: 'unmerged',
      });
      continue;
    }

    const reason: 'pruned' | 'forced' =
      force && (item.dirty || item.unmergedCommits > 0) ? 'forced' : 'pruned';

    if (dryRun) {
      removed.push({
        id: item.id,
        worktreePath: item.worktreePath,
        branch: item.branch,
        reason,
        branchDeleted: false,
      });
      continue;
    }

    let branchDeleted = false;
    try {
      if (repoExists) {
        reposToPrune.add(item.repoRoot);
        const removeArgs = ['worktree', 'remove', ...(force ? ['--force'] : []), item.worktreePath];
        try {
          await gitAsync(item.repoRoot, removeArgs);
        } catch (err) {
          if (!force) throw err;
          // Forced fallback only after re-verifying managed root containment.
          if (!isPathInside(normWt, managedRoot) || normWt === normRepo) throw err;
          fs.rmSync(normWt, { recursive: true, force: true });
          await gitAsync(item.repoRoot, ['worktree', 'prune']).catch(() => {});
        }
        if (item.branch.startsWith('bub/')) {
          const existsBranch = await gitBranchExists(item.repoRoot, item.branch);
          if (existsBranch) {
            try {
              await gitAsync(item.repoRoot, ['branch', force ? '-D' : '-d', item.branch]);
              branchDeleted = true;
            } catch {
              branchDeleted = false;
            }
          }
        }
      } else if (force) {
        fs.rmSync(normWt, { recursive: true, force: true });
      } else {
        throw new Error(`Main repository not found at ${item.repoRoot}`);
      }
      idsToRemove.add(item.id);
      removed.push({
        id: item.id,
        worktreePath: item.worktreePath,
        branch: item.branch,
        reason,
        branchDeleted,
      });
    } catch (err) {
      skipped.push({
        id: item.id,
        worktreePath: item.worktreePath,
        branch: item.branch,
        reason: 'error',
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if (!dryRun) {
    for (const repoRoot of reposToPrune) {
      await gitAsync(repoRoot, ['worktree', 'prune']).catch(() => {});
    }
    if (idsToRemove.size > 0) {
      await updateWorktreeIndex(stateDir, (index) => {
        for (const id of idsToRemove) {
          delete index.worktrees[id];
        }
      });
    }
  }

  return { dryRun, removed, skipped };
}
