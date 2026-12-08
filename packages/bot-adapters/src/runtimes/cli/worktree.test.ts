import { afterEach, describe, expect, it } from 'bun:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CliDiagnosticEvent } from './types.js';
import {
  detectGitRepoRoot,
  isWorktreeDirty,
  listManagedWorktrees,
  pruneManagedWorktrees,
  resolveTurnWorkspace,
  WorkspaceTracker,
  worktreesIndexPath,
} from './worktree.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      GIT_TERMINAL_PROMPT: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function initGitRepo(root: string): string {
  fs.mkdirSync(root, { recursive: true });
  git(root, ['init', '-b', 'main']);
  fs.writeFileSync(path.join(root, '.gitignore'), '.env\n.env.local\n.env.example\n');
  fs.writeFileSync(path.join(root, 'README.md'), '# Test Repo\n');
  fs.mkdirSync(path.join(root, 'packages', 'sub'), { recursive: true });
  fs.writeFileSync(path.join(root, 'packages', 'sub', 'index.ts'), 'export const ok = true;\n');
  git(root, ['add', '.']);
  git(root, ['commit', '-m', 'initial commit']);
  return fs.realpathSync(root);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('worktree workspace management', () => {
  it('detects git repo root, subdirectories, linked worktrees, and non-git folders', () => {
    const base = makeTempDir('bub-wt-detect-');
    const repo = initGitRepo(path.join(base, 'repo'));
    const nonGit = path.join(base, 'plain');
    fs.mkdirSync(nonGit, { recursive: true });

    const rootInfo = detectGitRepoRoot(repo);
    expect(rootInfo).not.toBeNull();
    expect(rootInfo!.repoRoot).toBe(repo);
    expect(rootInfo!.commonGitDir).toBe(path.join(repo, '.git'));
    expect(rootInfo!.repoHash).toHaveLength(12);

    const subInfo = detectGitRepoRoot(path.join(repo, 'packages', 'sub'));
    expect(subInfo).toEqual(rootInfo);

    const linkedWt = path.join(base, 'linked-wt');
    git(repo, ['worktree', 'add', '-b', 'feat/linked', linkedWt, 'HEAD']);
    const linkedInfo = detectGitRepoRoot(linkedWt);
    expect(linkedInfo).not.toBeNull();
    expect(linkedInfo!.repoRoot).toBe(fs.realpathSync(linkedWt));
    expect(linkedInfo!.commonGitDir).toBe(rootInfo!.commonGitDir);
    expect(linkedInfo!.repoHash).toBe(rootInfo!.repoHash);

    expect(detectGitRepoRoot(nonGit)).toBeNull();
    expect(detectGitRepoRoot(path.join(base, 'does-not-exist'))).toBeNull();
  });

  it('keeps local mode in agent workingDir and creates/reuses isolated worktree with subdir preservation', async () => {
    const base = makeTempDir('bub-wt-basic-');
    const repo = initGitRepo(path.join(base, 'repo'));
    const stateDir = path.join(base, 'state');

    const localRes = await resolveTurnWorkspace({
      agent: { workingDir: repo, runtime: { workspaceMode: 'local' } },
      scopeKey: 'scope-local',
      stateDir,
    });
    expect(localRes.mode).toBe('local');
    expect(localRes.isWorktree).toBe(false);
    expect(localRes.workingDir).toBe(repo);
    expect(localRes.repoRoot).toBe(repo);

    // Create isolated worktree from a subdirectory agent, using a custom base ref
    git(repo, ['branch', 'release-base']);
    const subDir = path.join(repo, 'packages', 'sub');
    const wt1 = await resolveTurnWorkspace({
      agent: {
        externalId: 'agent-1',
        name: 'Sub Dev',
        workingDir: subDir,
        runtime: { workspaceMode: 'worktree', worktreeBase: 'release-base' },
      },
      scopeKey: 'thread-1',
      stateDir,
    });
    expect(wt1.mode).toBe('worktree');
    expect(wt1.isWorktree).toBe(true);
    expect(wt1.branch).toBe(`bub/${wt1.scopeHash}`);
    expect(wt1.baseRef).toBe('release-base');
    expect(wt1.workingDir.endsWith(path.join('packages', 'sub'))).toBe(true);
    expect(fs.existsSync(path.join(wt1.workingDir, 'index.ts'))).toBe(true);

    // Reusing the same scopeKey returns the exact same worktree without recreating
    const wt2 = await resolveTurnWorkspace({
      agent: {
        externalId: 'agent-1',
        name: 'Sub Dev',
        workingDir: subDir,
        runtime: { workspaceMode: 'worktree', worktreeBase: 'release-base' },
      },
      scopeKey: 'thread-1',
      stateDir,
    });
    expect(wt2.workingDir).toBe(wt1.workingDir);
    expect(wt2.branch).toBe(wt1.branch);

    // Missing base ref falls back to HEAD with diagnostic warning
    const diagnostics: CliDiagnosticEvent[] = [];
    const wtFallback = await resolveTurnWorkspace({
      agent: {
        workingDir: repo,
        runtime: { workspaceMode: 'worktree', worktreeBase: 'origin/nonexistent' },
      },
      scopeKey: 'thread-fallback',
      stateDir,
      onDiagnostic: (d) => diagnostics.push(d),
    });
    expect(wtFallback.isWorktree).toBe(true);
    expect(wtFallback.baseRef).toBe('HEAD');
    expect(diagnostics.some((d) => d.code === 'workspace.base_ref_fallback')).toBe(true);
  });

  it('handles worktree-auto across clean/idle, dirty, concurrent active turns, and sticky reuse', async () => {
    const base = makeTempDir('bub-wt-auto-');
    const repo = initGitRepo(path.join(base, 'repo'));
    const stateDir = path.join(base, 'state');
    const tracker = new WorkspaceTracker();
    const gitInfo = detectGitRepoRoot(repo)!;

    // 1. Clean + idle -> stays local
    const cleanIdle = await resolveTurnWorkspace({
      agent: { workingDir: repo, runtime: { workspaceMode: 'worktree-auto' } },
      scopeKey: 'scope-clean',
      stateDir,
      tracker,
    });
    expect(cleanIdle.mode).toBe('local');
    expect(cleanIdle.isWorktree).toBe(false);
    expect(cleanIdle.workingDir).toBe(repo);

    // 2. Clean + concurrent active turn -> isolates into worktree
    const release = tracker.acquire(gitInfo.commonGitDir);
    expect(tracker.activeCount(gitInfo.commonGitDir)).toBe(1);
    let concurrentWt: Awaited<ReturnType<typeof resolveTurnWorkspace>>;
    try {
      concurrentWt = await resolveTurnWorkspace({
        agent: { workingDir: repo, runtime: { workspaceMode: 'worktree-auto' } },
        scopeKey: 'scope-concurrent',
        stateDir,
        tracker,
      });
      expect(concurrentWt.mode).toBe('worktree-auto');
      expect(concurrentWt.isWorktree).toBe(true);
      expect(concurrentWt.workingDir).not.toBe(repo);
    } finally {
      release();
    }
    expect(tracker.activeCount(gitInfo.commonGitDir)).toBe(0);

    // 3. Sticky reuse: even now that repo is clean & idle again, scope-concurrent keeps using its worktree
    const sticky = await resolveTurnWorkspace({
      agent: { workingDir: repo, runtime: { workspaceMode: 'worktree-auto' } },
      scopeKey: 'scope-concurrent',
      stateDir,
      tracker,
    });
    expect(sticky.isWorktree).toBe(true);
    expect(sticky.workingDir).toBe(concurrentWt.workingDir);

    // 4. Dirty main working tree + idle -> isolates into worktree
    fs.writeFileSync(path.join(repo, 'README.md'), '# Dirty\n');
    expect(await isWorktreeDirty(repo)).toBe(true);
    const dirtyWt = await resolveTurnWorkspace({
      agent: { workingDir: repo, runtime: { workspaceMode: 'worktree-auto' } },
      scopeKey: 'scope-dirty',
      stateDir,
      tracker,
    });
    expect(dirtyWt.mode).toBe('worktree-auto');
    expect(dirtyWt.isWorktree).toBe(true);
    expect(dirtyWt.workingDir).not.toBe(repo);
  });

  it('degrades to local with diagnostic when workingDir is not a git repository', async () => {
    const base = makeTempDir('bub-wt-nongit-');
    const plainDir = path.join(base, 'not-a-repo');
    const stateDir = path.join(base, 'state');
    fs.mkdirSync(plainDir, { recursive: true });
    const diagnostics: CliDiagnosticEvent[] = [];

    const res = await resolveTurnWorkspace({
      agent: { workingDir: plainDir, runtime: { workspaceMode: 'worktree' } },
      scopeKey: 'scope-plain',
      stateDir,
      onDiagnostic: (d) => diagnostics.push(d),
    });
    expect(res).toEqual({
      workingDir: plainDir,
      mode: 'local',
      isWorktree: false,
      fallbackReason: 'not-git-repo',
    });
    expect(diagnostics.some((d) => d.code === 'workspace.not_git_repo')).toBe(true);
  });

  it('symlinks git-ignored .env files into managed worktrees while skipping .env.example and tracked .env files', async () => {
    const base = makeTempDir('bub-wt-env-');
    const repo = initGitRepo(path.join(base, 'repo'));
    const stateDir = path.join(base, 'state');

    // Tracked .env.tracked should NOT be turned into a symlink
    fs.writeFileSync(path.join(repo, '.env.tracked'), 'PUBLIC=1\n');
    git(repo, ['add', '.env.tracked']);
    git(repo, ['commit', '-m', 'add tracked env']);

    // Ignored files: .env and .env.local should be symlinked; .env.example must be skipped even though gitignored
    fs.writeFileSync(path.join(repo, '.env'), 'SECRET=top-secret\n');
    fs.writeFileSync(path.join(repo, '.env.local'), 'LOCAL=1\n');
    fs.writeFileSync(path.join(repo, '.env.example'), 'SECRET=changeme\n');

    const res = await resolveTurnWorkspace({
      agent: { workingDir: repo, runtime: { workspaceMode: 'worktree' } },
      scopeKey: 'scope-env',
      stateDir,
    });
    expect(res.isWorktree).toBe(true);

    const envStat = fs.lstatSync(path.join(res.workingDir, '.env'));
    expect(envStat.isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(path.join(res.workingDir, '.env'), 'utf8')).toBe('SECRET=top-secret\n');

    const envLocalStat = fs.lstatSync(path.join(res.workingDir, '.env.local'));
    expect(envLocalStat.isSymbolicLink()).toBe(true);

    expect(fs.existsSync(path.join(res.workingDir, '.env.example'))).toBe(false);

    const trackedStat = fs.lstatSync(path.join(res.workingDir, '.env.tracked'));
    expect(trackedStat.isSymbolicLink()).toBe(false);
    expect(trackedStat.isFile()).toBe(true);
  });

  it('resolves inherit mode accurately for same-repo worktree, main-repo subdir, and cross-repo agents', async () => {
    const base = makeTempDir('bub-wt-inherit-');
    const repoA = initGitRepo(path.join(base, 'repo-a'));
    const repoB = initGitRepo(path.join(base, 'repo-b'));
    const stateDir = path.join(base, 'state');

    const parentWt = await resolveTurnWorkspace({
      agent: { workingDir: repoA, runtime: { workspaceMode: 'worktree' } },
      scopeKey: 'parent-scope',
      stateDir,
    });
    expect(parentWt.isWorktree).toBe(true);

    // 1. Same-repo child in subdirectory inherits parent's linked worktree and preserves relative subdir
    const childSameRepoSubdir = await resolveTurnWorkspace({
      agent: { workingDir: path.join(repoA, 'packages', 'sub'), runtime: { workspaceMode: 'worktree' } },
      modeOverride: 'inherit',
      inheritedWorkdir: parentWt.workingDir,
      scopeKey: 'child-same-subdir',
      stateDir,
    });
    expect(childSameRepoSubdir.isWorktree).toBe(true);
    expect(childSameRepoSubdir.mode).toBe('worktree');
    expect(childSameRepoSubdir.inherited).toBe(true);
    expect(childSameRepoSubdir.branch).toBe(parentWt.branch);
    expect(childSameRepoSubdir.workingDir).toBe(path.join(parentWt.workingDir, 'packages', 'sub'));

    // 2. Same-repo parent in main-repo subdirectory (NOT a linked worktree) -> isWorktree MUST be false
    const childMainSubdir = await resolveTurnWorkspace({
      agent: { workingDir: repoA, runtime: { workspaceMode: 'worktree' } },
      modeOverride: 'inherit',
      inheritedWorkdir: path.join(repoA, 'packages', 'sub'),
      scopeKey: 'child-main-subdir',
      stateDir,
    });
    expect(childMainSubdir.isWorktree).toBe(false);
    expect(childMainSubdir.mode).toBe('local');
    expect(childMainSubdir.inherited).toBe(true);
    expect(childMainSubdir.workingDir).toBe(path.join(repoA, 'packages', 'sub'));

    // 3. Cross-repo child (repoB) does NOT inherit repoA's worktree; falls back to child's own config
    const childCrossRepo = await resolveTurnWorkspace({
      agent: { workingDir: repoB, runtime: { workspaceMode: 'local' } },
      modeOverride: 'inherit',
      inheritedWorkdir: parentWt.workingDir,
      scopeKey: 'child-cross-repo',
      stateDir,
    });
    expect(childCrossRepo.isWorktree).toBe(false);
    expect(childCrossRepo.inherited).toBeUndefined();
    expect(childCrossRepo.workingDir).toBe(repoB);
    expect(childCrossRepo.repoRoot).toBe(repoB);
  });

  it('lists and safely prunes managed worktrees (refusing dirty/unmerged by default, supporting --dry-run and --force)', async () => {
    const base = makeTempDir('bub-wt-prune-');
    const repo = initGitRepo(path.join(base, 'repo'));
    const stateDir = path.join(base, 'state');

    const cleanWt = await resolveTurnWorkspace({
      agent: { externalId: 'a1', name: 'Clean', workingDir: repo, runtime: { workspaceMode: 'worktree' } },
      scopeKey: 'prune-clean',
      stateDir,
    });
    const dirtyWt = await resolveTurnWorkspace({
      agent: { externalId: 'a2', name: 'Dirty', workingDir: repo, runtime: { workspaceMode: 'worktree' } },
      scopeKey: 'prune-dirty',
      stateDir,
    });
    const unmergedWt = await resolveTurnWorkspace({
      agent: { externalId: 'a3', name: 'Unmerged', workingDir: repo, runtime: { workspaceMode: 'worktree' } },
      scopeKey: 'prune-unmerged',
      stateDir,
    });

    // Make dirtyWt dirty
    fs.writeFileSync(path.join(dirtyWt.workingDir, 'uncommitted.txt'), 'wip\n');

    // Make unmergedWt clean working tree but with 1 unmerged commit
    fs.writeFileSync(path.join(unmergedWt.workingDir, 'feature.txt'), 'feat\n');
    git(unmergedWt.workingDir, ['add', 'feature.txt']);
    git(unmergedWt.workingDir, ['commit', '-m', 'unmerged work']);

    const listed = await listManagedWorktrees(stateDir);
    expect(listed).toHaveLength(3);
    const byName = new Map(listed.map((w) => [w.agentName, w]));
    expect(byName.get('Clean')).toMatchObject({ exists: true, dirty: false, merged: true, unmergedCommits: 0 });
    expect(byName.get('Dirty')).toMatchObject({ exists: true, dirty: true, merged: true, unmergedCommits: 0 });
    expect(byName.get('Unmerged')).toMatchObject({ exists: true, dirty: false, merged: false, unmergedCommits: 1 });

    // Dry-run reports cleanWt as removable and dirty/unmerged as skipped without modifying disk
    const dryRes = await pruneManagedWorktrees(stateDir, { dryRun: true });
    expect(dryRes.dryRun).toBe(true);
    expect(dryRes.removed.map((r) => r.worktreePath)).toEqual([cleanWt.workingDir]);
    expect(dryRes.skipped).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ worktreePath: dirtyWt.workingDir, reason: 'dirty' }),
        expect.objectContaining({ worktreePath: unmergedWt.workingDir, reason: 'unmerged' }),
      ]),
    );
    expect(fs.existsSync(cleanWt.workingDir)).toBe(true);

    // Default prune removes ONLY cleanWt and deletes its branch; refuses dirty & unmerged
    const safeRes = await pruneManagedWorktrees(stateDir);
    expect(safeRes.removed).toHaveLength(1);
    expect(safeRes.removed[0]).toMatchObject({
      worktreePath: cleanWt.workingDir,
      reason: 'pruned',
      branchDeleted: true,
    });
    expect(fs.existsSync(cleanWt.workingDir)).toBe(false);
    expect(fs.existsSync(dirtyWt.workingDir)).toBe(true);
    expect(fs.existsSync(unmergedWt.workingDir)).toBe(true);
    expect(safeRes.skipped).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ worktreePath: dirtyWt.workingDir, reason: 'dirty' }),
        expect.objectContaining({ worktreePath: unmergedWt.workingDir, reason: 'unmerged' }),
      ]),
    );

    // Active path guard skips even under --force
    const activeForceRes = await pruneManagedWorktrees(stateDir, {
      force: true,
      activePaths: new Set([dirtyWt.workingDir]),
    });
    expect(activeForceRes.skipped).toEqual([
      expect.objectContaining({ worktreePath: dirtyWt.workingDir, reason: 'active' }),
    ]);
    expect(activeForceRes.removed).toEqual([
      expect.objectContaining({ worktreePath: unmergedWt.workingDir, reason: 'forced', branchDeleted: true }),
    ]);
    expect(fs.existsSync(unmergedWt.workingDir)).toBe(false);
    expect(fs.existsSync(dirtyWt.workingDir)).toBe(true);

    // Force prune removes remaining dirty worktree and empties index.json
    const forceRes = await pruneManagedWorktrees(stateDir, { force: true });
    expect(forceRes.removed).toEqual([
      expect.objectContaining({ worktreePath: dirtyWt.workingDir, reason: 'forced', branchDeleted: true }),
    ]);
    expect(fs.existsSync(dirtyWt.workingDir)).toBe(false);
    expect(await listManagedWorktrees(stateDir)).toEqual([]);
    const rawIndex = JSON.parse(fs.readFileSync(worktreesIndexPath(stateDir), 'utf8'));
    expect(rawIndex.worktrees).toEqual({});
  });
});
