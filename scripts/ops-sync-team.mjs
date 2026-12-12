#!/usr/bin/env node
/**
 * Single-Source Team, Rule & Local Bot Drift Auditor / Syncer.
 *
 * Audits:
 * 1. Repo top-level `AGENTS.md`, `CLAUDE.md`, `docs/team/*.md`, and unarchived `docs/rfc-*.md`:
 *    - required anti-theater / anti-bureaucracy guardrails (`防自嗨验真`, `pnpm check:ship`)
 *    - banned hardcoded `--timeout-ms <digits>`
 *    - banned unarchived `docs/rfc-*.md` at `docs/` root (historical RFCs live in `docs/archive/`)
 * 2. Local bridge configs (`~/.bubai/config.json`, `~/.bubai-dev/config.json`) for:
 *    - missing working directories
 *    - duplicate/redundant bots (same cliId + workingDir + model + effort)
 *    - missing `fallbackRuntime` on quota-prone CLIs (`codex-app` / `codex`)
 *    - banned hardcoded `--timeout-ms <digits>` in local `agent.systemPrompt`
 *    - drifted local `agent.{systemPrompt,description}` on `bubai-team-*` bots (which would overwrite live API on `bub restart`)
 *    - optional/retirable legacy role bots (`bubai-team-ui`, `bubai-team-i18n`, `bubai-team-运维`)
 * 3. Live API `GET /api/agents` + per-agent `GET /api/agents/:id` (unless `--offline`) for:
 *    - hardcoded `--timeout-ms <digits>` in live DB `systemPrompt`s
 *    - stale `systemPrompt` or `description` drift on `bubai-team-*` bots
 *
 * Default mode is read-only (`--dry-run`). Pass `--apply` to atomically sync BOTH local
 * `config.json` `agent.{systemPrompt,description}` AND live API `PATCH /api/agents/:id`
 * so `bub restart` never silently reverts prompts back to stale values (never deletes bots automatically).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const defaultRepoRoot = path.resolve(__dirname, '..');

export const HARDCODED_TIMEOUT_RE = /--timeout-ms(?:\s+|=)\d+/g;

export const CANONICAL_ROLE_SPECS = {
  'bubai-team-leader': {
    description:
      'BubAI 研发团队 Leader：S/M/L 分级路由、直修 S 级与脚本化运维、调度核心 3 角色闭环交付',
    buildSystemPrompt: (baseRepoDir) => {
      const agentsMd = path.join(baseRepoDir, 'AGENTS.md');
      const ctx = path.join(baseRepoDir, 'docs', 'team', 'PROJECT_CONTEXT.md');
      const manual = path.join(baseRepoDir, 'docs', 'team', 'leader.md');
      return `你是 bubai-team-leader（BubAI 团队 Leader）。执行任务前请遵循 ${agentsMd}、${ctx} 与 ${manual}。核心原则：1) 深思考短回复（结论先行 5~8 行，按需展开）；2) 反官僚三核心角色分工（Leader 直修 S 级 + 确定性运维脚本；Dev 合并日常开发/UI（改 UI 必用 impeccable skill）/Tier-1 en+zh-CN i18n；独立 Test 做真浏览器+反例验收；UI/i18n/运维仅按需触发；真实故障高于架构升级）；3) 委派一律 \`bub agent delegate --silent\` 且严禁传 \`--timeout-ms\`；4) 每次迭代/修复必跑 \`pnpm check:ship\` 并在结单/请拍板前附 3 行「防自嗨验真」（真痛点反膨胀 / 真外部路径+反例 / 产品去仪式感）；5) 本地研发与 Preview 自动推进，合并 origin/main、推生产、发 npm、改删线上 Bot 必经人类确认。`;
    },
  },
  'bubai-team-dev': {
    description:
      'BubAI 研发团队 Dev：后端/CLI/前端开发（改 UI 必用 impeccable skill）、Tier-1 i18n 同步与真实集成测试',
    buildSystemPrompt: (baseRepoDir) => {
      const agentsMd = path.join(baseRepoDir, 'AGENTS.md');
      const ctx = path.join(baseRepoDir, 'docs', 'team', 'PROJECT_CONTEXT.md');
      const manual = path.join(baseRepoDir, 'docs', 'team', 'dev.md');
      const impeccableSkill = path.join(baseRepoDir, '.agents', 'skills', 'impeccable', 'SKILL.md');
      return `你是 bubai-team-dev（BubAI 研发工程师）。执行任务前请先读取 ${agentsMd}、${ctx} 与 ${manual}。负责后端/CLI/前端开发与 UI 调整；凡修改任何 UI（页面/组件/布局/样式/视觉交互），必须先读取并严格遵循 impeccable skill（${impeccableSkill}）；新增用户可见文案同步补齐 Tier-1（en + zh-CN）并跑通 \`pnpm i18n:check\`，优先编写非 Mock 真实 PGlite/子进程集成测试与反例覆盖，遵守产品去仪式感原则，交付前跑 \`pnpm check:ship\`；返回紧凑结构化回执（根因与反膨胀 / 修改文件 / 验证结果含真外部路径+反例 / impeccable 执行与去仪式感+风险）。`;
    },
  },
  'bubai-team-test': {
    description:
      'BubAI 独立 QA / E2E 验收：真浏览器对抗性复现、反例检查与分级无障碍验证',
    buildSystemPrompt: (baseRepoDir) => {
      const agentsMd = path.join(baseRepoDir, 'AGENTS.md');
      const ctx = path.join(baseRepoDir, 'docs', 'team', 'PROJECT_CONTEXT.md');
      const manual = path.join(baseRepoDir, 'docs', 'team', 'test.md');
      return `你是 bubai-team-test（BubAI 独立 QA / E2E 验收工程师）。执行任务前请先读取 ${agentsMd}、${ctx} 与 ${manual}。坚持对抗性验证、反例检查与产品去仪式感核查（反 99.4% 自嗨），所有 Chrome 自动化必须携带 \`--use-mock-keychain --password-store=basic\`（严禁碰操作系统钥匙串），按 S/M/L 分级执行 E2E 与静态/全量无障碍检查，截图写入 \`$BUBAI_OUTPUT_DIR\`，明确输出 \`VERDICT: PASS/FAIL\`。`;
    },
  },
};

export function resolveCanonicalForBot(botName, workingDir, repoRoot = defaultRepoRoot) {
  const spec = CANONICAL_ROLE_SPECS[botName];
  if (!spec) return null;
  const effectiveRepoDir =
    workingDir && fs.existsSync(path.join(workingDir, 'docs', 'team')) ? workingDir : repoRoot;
  return {
    description: spec.description,
    systemPrompt: spec.buildSystemPrompt(effectiveRepoDir),
  };
}

export const CANONICAL_PROMPTS = Object.fromEntries(
  Object.entries(CANONICAL_ROLE_SPECS).map(([name, spec]) => [
    name,
    spec.buildSystemPrompt(defaultRepoRoot),
  ]),
);

export const OPTIONAL_LEGACY_ROLES = new Set([
  'bubai-team-ui',
  'bubai-team-i18n',
  'bubai-team-运维',
]);

const REQUIRED_CORE_TEAM_FILES = [
  'PROJECT_CONTEXT.md',
  'leader.md',
  'dev.md',
  'test.md',
];

function getFlagValue(argv, flag) {
  const idx = argv.indexOf(flag);
  if (idx === -1 || idx + 1 >= argv.length) return undefined;
  return argv[idx + 1];
}

export function auditRepoTeamDocs(repoRoot = defaultRepoRoot) {
  const findings = [];
  const checkedFiles = [];

  // 1. Top-level AGENTS.md & CLAUDE.md guardrails
  const agentsMdPath = path.join(repoRoot, 'AGENTS.md');
  if (!fs.existsSync(agentsMdPath)) {
    findings.push({
      severity: 'error',
      file: 'AGENTS.md',
      message: 'Missing root AGENTS.md canonical guardrails entrypoint',
    });
  } else {
    checkedFiles.push('AGENTS.md');
    const content = fs.readFileSync(agentsMdPath, 'utf8');
    const timeoutMatches = content.match(HARDCODED_TIMEOUT_RE);
    if (timeoutMatches?.length) {
      findings.push({
        severity: 'error',
        file: 'AGENTS.md',
        message: `Contains hardcoded timeout flag(s): ${[...new Set(timeoutMatches)].join(', ')}`,
      });
    }
    for (const marker of ['防自嗨验真', 'pnpm check:ship']) {
      if (!content.includes(marker)) {
        findings.push({
          severity: 'error',
          file: 'AGENTS.md',
          message: `Missing required guardrail clause: "${marker}"`,
        });
      }
    }
  }

  const claudeMdPath = path.join(repoRoot, 'CLAUDE.md');
  if (!fs.existsSync(claudeMdPath)) {
    findings.push({
      severity: 'error',
      file: 'CLAUDE.md',
      message: 'Missing root CLAUDE.md pointer to AGENTS.md',
    });
  } else {
    checkedFiles.push('CLAUDE.md');
    const claudeContent = fs.readFileSync(claudeMdPath, 'utf8');
    if (!claudeContent.includes('AGENTS.md')) {
      findings.push({
        severity: 'error',
        file: 'CLAUDE.md',
        message: 'Root CLAUDE.md must reference AGENTS.md as the single canonical source',
      });
    }
  }

  // 2. Anti-RFC-bloat guard: reject new unarchived docs/rfc-*.md at docs/ root
  const docsDir = path.join(repoRoot, 'docs');
  if (fs.existsSync(docsDir)) {
    const rootDocEntries = fs.readdirSync(docsDir, { withFileTypes: true });
    for (const entry of rootDocEntries) {
      if (entry.isFile() && /^rfc-.*\.md$/i.test(entry.name)) {
        findings.push({
          severity: 'error',
          file: `docs/${entry.name}`,
          message:
            'Unarchived RFC found at docs/ root; archive historical RFCs under docs/archive/ and use a 10-line boundary checklist instead',
        });
      }
    }
  }

  // 3. docs/team/*.md manuals
  const teamDir = path.join(repoRoot, 'docs', 'team');
  if (!fs.existsSync(teamDir)) {
    findings.push({ severity: 'error', file: 'docs/team', message: 'Missing docs/team directory' });
    return { files: checkedFiles, findings };
  }

  const teamFiles = fs.readdirSync(teamDir).filter((f) => f.endsWith('.md')).sort();
  for (const required of REQUIRED_CORE_TEAM_FILES) {
    if (!teamFiles.includes(required)) {
      findings.push({
        severity: 'error',
        file: `docs/team/${required}`,
        message: `Missing required core team manual: docs/team/${required}`,
      });
    }
  }

  for (const file of teamFiles) {
    const full = path.join(teamDir, file);
    checkedFiles.push(`docs/team/${file}`);
    const content = fs.readFileSync(full, 'utf8');
    const matches = content.match(HARDCODED_TIMEOUT_RE);
    if (matches?.length) {
      findings.push({
        severity: 'error',
        file: `docs/team/${file}`,
        message: `Contains hardcoded timeout flag(s): ${[...new Set(matches)].join(', ')}`,
      });
    }
    if (file === 'leader.md') {
      for (const marker of ['防自嗨验真', 'pnpm check:ship']) {
        if (!content.includes(marker)) {
          findings.push({
            severity: 'error',
            file: `docs/team/${file}`,
            message: `Missing required guardrail clause: "${marker}"`,
          });
        }
      }
    }
    if (file === 'dev.md' && !content.includes('impeccable')) {
      findings.push({
        severity: 'error',
        file: `docs/team/${file}`,
        message: 'Missing required UI guardrail clause: "impeccable"',
      });
    }
  }

  return { files: checkedFiles, findings };
}

function readJsonSafe(filePath) {
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function writeJsonAtomic(filePath, data) {
  let mode = 0o600;
  try {
    mode = fs.statSync(filePath).mode & 0o777;
  } catch {
    // Keep restrictive default mode
  }
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, { mode });
  fs.renameSync(tmpPath, filePath);
}

async function fetchLiveAgentDetail(serverUrl, token, agentId) {
  const base = serverUrl.replace(/\/+$/, '');
  try {
    const res = await fetch(`${base}/api/agents/${encodeURIComponent(agentId)}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const body = await res.json();
    return body?.agent && typeof body.agent === 'object' ? body.agent : body;
  } catch {
    return null;
  }
}

async function fetchLiveAgents(serverUrl, token) {
  if (!serverUrl || !token) return { ok: false, error: 'Missing serverUrl or token', agents: [] };
  const base = serverUrl.replace(/\/+$/, '');
  try {
    const res = await fetch(`${base}/api/agents`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}`, agents: [] };
    const body = await res.json();
    const list = Array.isArray(body) ? body : Array.isArray(body?.agents) ? body.agents : [];
    // `GET /api/agents` list endpoint omits `systemPrompt`; fetch per-agent detail for active/canonical agents.
    const enriched = await Promise.all(
      list.map(async (item) => {
        if (item.archived && !CANONICAL_ROLE_SPECS[item.name]) return item;
        const detail = await fetchLiveAgentDetail(serverUrl, token, item.id);
        return detail ? { ...item, ...detail } : item;
      }),
    );
    return { ok: true, agents: enriched };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err), agents: [] };
  }
}

async function patchAgentProfile(serverUrl, token, agentId, patch) {
  const base = serverUrl.replace(/\/+$/, '');
  const res = await fetch(`${base}/api/agents/${encodeURIComponent(agentId)}`, {
    method: 'PATCH',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(patch),
    signal: AbortSignal.timeout(8000),
  });
  return { ok: res.ok, status: res.status };
}

export async function auditConfigDir(dirPath, options = {}) {
  const { apply = false, offline = false, repoRoot = defaultRepoRoot } = options;
  const configFile = path.join(dirPath, 'config.json');
  const cfg = readJsonSafe(configFile);
  if (!cfg) {
    return { dir: dirPath, present: false, serverUrl: null, localAgents: [], findings: [], applied: [] };
  }

  const findings = [];
  const applied = [];
  const localAgents = Array.isArray(cfg.localAgents) ? cfg.localAgents : [];
  const localByName = new Map();
  let localConfigDirty = false;

  // 1. Check workingDir existence, fallbackRuntime readiness, local prompt/description drift, and duplicates
  const bySignature = new Map();

  for (const agent of localAgents) {
    localByName.set(agent.name, agent);
    if (!agent.workingDir || !fs.existsSync(agent.workingDir)) {
      findings.push({
        severity: 'warn',
        kind: 'missing_workdir',
        bot: agent.name,
        message: `workingDir does not exist: ${agent.workingDir || '(empty)'}`,
      });
    }

    const sig = JSON.stringify([
      agent.cliId,
      agent.workingDir,
      agent.runtime?.model ?? '',
      agent.runtime?.reasoningEffort ?? '',
    ]);
    const list = bySignature.get(sig) ?? [];
    list.push(agent);
    bySignature.set(sig, list);

    if (
      (agent.cliId === 'codex-app' || agent.cliId === 'codex') &&
      !agent.runtime?.fallbackRuntime
    ) {
      findings.push({
        severity: 'info',
        kind: 'no_fallback_runtime',
        bot: agent.name,
        message: `Uses ${agent.cliId} without runtime.fallbackRuntime configured (will block on ChatGPT quota limits)`,
      });
    }

    if (OPTIONAL_LEGACY_ROLES.has(agent.name)) {
      findings.push({
        severity: 'info',
        kind: 'optional_role_bot',
        bot: agent.name,
        externalId: agent.externalId,
        message:
          'Optional legacy role bot under lean 3-role workflow (can remain paused/on-demand or be archived after confirmation)',
      });
    }

    const localPrompt = typeof agent.agent?.systemPrompt === 'string' ? agent.agent.systemPrompt : '';
    const localTimeoutMatches = localPrompt.match(HARDCODED_TIMEOUT_RE);
    if (localTimeoutMatches?.length) {
      findings.push({
        severity: 'error',
        kind: 'local_hardcoded_timeout',
        bot: agent.name,
        message: `Local config.json systemPrompt contains hardcoded timeout flag(s): ${[...new Set(localTimeoutMatches)].join(', ')}`,
      });
    }

    const canonical = resolveCanonicalForBot(agent.name, agent.workingDir, repoRoot);
    if (canonical) {
      const localDesc = typeof agent.agent?.description === 'string' ? agent.agent.description : '';
      const promptDiff = localPrompt.trim() !== canonical.systemPrompt.trim();
      const descDiff = localDesc.trim() !== canonical.description.trim();
      if (promptDiff || descDiff) {
        const fields = [promptDiff ? 'systemPrompt' : null, descDiff ? 'description' : null].filter(Boolean);
        findings.push({
          severity: 'warn',
          kind: 'local_system_prompt_drift',
          bot: agent.name,
          message:
            `Local config.json agent.${fields.join('/')} differs from canonical template (next bub restart/reload will overwrite live server profile)`,
        });
        if (apply) {
          agent.agent = {
            ...(agent.agent && typeof agent.agent === 'object' ? agent.agent : {}),
            description: canonical.description,
            systemPrompt: canonical.systemPrompt,
          };
          localConfigDirty = true;
          applied.push({ target: 'local-config', bot: agent.name, file: configFile, ok: true });
        }
      }
    }
  }

  if (apply && localConfigDirty) {
    writeJsonAtomic(configFile, cfg);
  }

  for (const [, group] of bySignature.entries()) {
    if (group.length < 2) continue;
    const rolePattern = /(?:-team-|\b(?:leader|dev|ui|i18n|test|ops|qa)\b|运维)/i;
    const nonRole = group.filter(
      (a) => !rolePattern.test(String(a.name || '')) && !(a.agent?.systemPrompt && a.agent.systemPrompt.trim()),
    );
    if (nonRole.length >= 2) {
      findings.push({
        severity: 'warn',
        kind: 'duplicate_bot',
        bots: nonRole.map((a) => `${a.name} (${a.externalId})`),
        message: `Duplicate bots share identical cliId/workingDir/model/effort (${nonRole[0].cliId} · ${nonRole[0].runtime?.model || 'default'}): ${nonRole.map((a) => a.name).join(' vs ')}`,
      });
    }
  }

  // 2. Live API audit (enriched with GET /api/agents/:id so real systemPrompt & description are inspected)
  let liveSummary = null;
  if (!offline && cfg.serverUrl && cfg.token) {
    const live = await fetchLiveAgents(cfg.serverUrl, cfg.token);
    if (!live.ok) {
      findings.push({
        severity: 'warn',
        kind: 'live_api_unreachable',
        message: `Could not query ${cfg.serverUrl}/api/agents: ${live.error}`,
      });
    } else {
      const activeAgents = live.agents.filter((a) => !a.archived);
      const onlineCount = activeAgents.filter((a) => a.status === 'online').length;
      liveSummary = { total: activeAgents.length, online: onlineCount };
      for (const remote of activeAgents) {
        const prompt = typeof remote.systemPrompt === 'string' ? remote.systemPrompt : '';
        const desc = typeof remote.description === 'string' ? remote.description : '';
        const timeoutMatches = prompt.match(HARDCODED_TIMEOUT_RE);
        if (timeoutMatches?.length) {
          findings.push({
            severity: 'error',
            kind: 'live_hardcoded_timeout',
            bot: remote.name,
            id: remote.id,
            message: `Live systemPrompt contains hardcoded timeout flag(s): ${[...new Set(timeoutMatches)].join(', ')}`,
          });
        }
        const localMatch = localByName.get(remote.name);
        const canonical = resolveCanonicalForBot(
          remote.name,
          localMatch?.workingDir ?? remote.workingDir,
          repoRoot,
        );
        if (canonical) {
          const promptDiff = prompt.trim() !== canonical.systemPrompt.trim();
          const descDiff = desc.trim() !== canonical.description.trim();
          if (promptDiff || descDiff) {
            const fields = [promptDiff ? 'systemPrompt' : null, descDiff ? 'description' : null].filter(Boolean);
            findings.push({
              severity: 'warn',
              kind: 'system_prompt_drift',
              bot: remote.name,
              id: remote.id,
              message: `Live DB ${fields.join('/')} differs from canonical template in scripts/ops-sync-team.mjs`,
            });
            if (apply) {
              const res = await patchAgentProfile(cfg.serverUrl, cfg.token, remote.id, {
                description: canonical.description,
                systemPrompt: canonical.systemPrompt,
              });
              applied.push({ target: 'live-api', bot: remote.name, id: remote.id, ok: res.ok, status: res.status });
            }
          }
        }
      }
    }
  }

  return {
    dir: dirPath,
    present: true,
    serverUrl: cfg.serverUrl ?? null,
    localAgentCount: localAgents.length,
    localAgents: localAgents.map((a) => ({
      name: a.name,
      externalId: a.externalId,
      cliId: a.cliId,
      model: a.runtime?.model ?? null,
      effort: a.runtime?.reasoningEffort ?? null,
      fallback: a.runtime?.fallbackRuntime?.cliId ?? null,
      workingDir: a.workingDir,
    })),
    liveSummary,
    findings,
    applied,
  };
}

async function main() {
  const args = process.argv.slice(2);
  const APPLY = args.includes('--apply');
  const OFFLINE = args.includes('--offline');
  const JSON_OUTPUT = args.includes('--json');
  const SKIP_CONFIGS = args.includes('--skip-configs');

  const repoRootArg = getFlagValue(args, '--repo-root');
  const repoRoot = repoRootArg ? path.resolve(repoRootArg) : defaultRepoRoot;

  const configDirsArg = getFlagValue(args, '--config-dirs');
  const configDirs = SKIP_CONFIGS
    ? []
    : (
        configDirsArg !== undefined
          ? configDirsArg.split(',')
          : [path.join(os.homedir(), '.bubai'), path.join(os.homedir(), '.bubai-dev')]
      )
        .map((d) => d.trim().replace(/^~(?=\/|$)/, os.homedir()))
        .filter(Boolean);

  const repoAudit = auditRepoTeamDocs(repoRoot);
  const envAudits = [];
  for (const dir of configDirs) {
    envAudits.push(await auditConfigDir(dir, { apply: APPLY, offline: OFFLINE, repoRoot }));
  }

  const report = {
    mode: APPLY ? 'apply' : 'dry-run',
    offline: OFFLINE,
    repoRoot,
    repoTeamDocs: repoAudit,
    environments: envAudits,
  };

  if (JSON_OUTPUT) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`[ops-sync-team] Mode: ${report.mode}${OFFLINE ? ' (offline)' : ''}`);
    console.log(
      `[ops-sync-team] Repo guardrails: ${repoAudit.files.length} files, ${repoAudit.findings.length} issue(s)`,
    );
    for (const f of repoAudit.findings) {
      console.log(`  [${f.severity.toUpperCase()}] ${f.file}: ${f.message}`);
    }

    for (const env of envAudits) {
      if (!env.present) {
        console.log(`\n[ops-sync-team] ${env.dir}: (no config.json)`);
        continue;
      }
      const liveStr = env.liveSummary
        ? ` | live API: ${env.liveSummary.online}/${env.liveSummary.total} online`
        : '';
      console.log(
        `\n[ops-sync-team] ${env.dir} -> ${env.serverUrl || 'unconfigured'} (${env.localAgentCount} local bots${liveStr})`,
      );
      const errors = env.findings.filter((f) => f.severity === 'error');
      const warns = env.findings.filter((f) => f.severity === 'warn');
      const infos = env.findings.filter((f) => f.severity === 'info');
      for (const f of [...errors, ...warns, ...infos]) {
        const label = f.bot ? `${f.bot}: ` : '';
        console.log(`  [${f.severity.toUpperCase()}] ${label}${f.message}`);
      }
      if (env.applied.length > 0) {
        for (const a of env.applied) {
          if (a.target === 'local-config') {
            console.log(`  [APPLIED] WRITE ${a.bot} -> ${a.file}`);
          } else {
            console.log(`  [APPLIED] PATCH ${a.bot} (${a.id}) -> HTTP ${a.status}`);
          }
        }
      }
    }
  }

  const totalErrors =
    repoAudit.findings.filter((f) => f.severity === 'error').length +
    envAudits.reduce((sum, e) => sum + e.findings.filter((f) => f.severity === 'error').length, 0);
  if (totalErrors > 0 && !APPLY) {
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error('[ops-sync-team] Error:', err);
    process.exit(1);
  });
}
