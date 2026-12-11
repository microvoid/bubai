#!/usr/bin/env node
/**
 * Single-Source Team & Local Bot Drift Auditor / Syncer.
 *
 * Audits:
 * 1. Repo `docs/team/*.md` role manuals for banned hardcoded `--timeout-ms <digits>`.
 * 2. Local bridge configs (`~/.bubai/config.json`, `~/.bubai-dev/config.json`) for:
 *    - missing working directories
 *    - duplicate/redundant bots (same cliId + workingDir + model + effort, or near-duplicate names)
 *    - missing `fallbackRuntime` on quota-prone CLIs (`codex-app` / `codex`)
 *    - optional/retirable legacy role bots (e.g. `bubai-team-运维`, `bubai-team-i18n`, `bubai-team-ui`)
 * 3. Live API `/api/agents` (unless `--offline`) for:
 *    - hardcoded `--timeout-ms <digits>` in live bot `systemPrompt`s
 *    - stale 6-role / non-lean `systemPrompt` drift on `bubai-team-*` bots
 *
 * Default mode is read-only (`--dry-run`). Pass `--apply` to sync drifted `bubai-team-*`
 * live `systemPrompt`s to match the lean 3-role contract (never deletes bots automatically).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

const args = process.argv.slice(2);
const APPLY = args.includes('--apply');
const OFFLINE = args.includes('--offline');
const JSON_OUTPUT = args.includes('--json');

function getFlagValue(flag) {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

const configDirsArg = getFlagValue('--config-dirs');
const configDirs = (
  configDirsArg
    ? configDirsArg.split(',')
    : [path.join(os.homedir(), '.bubai'), path.join(os.homedir(), '.bubai-dev')]
)
  .map((d) => d.trim().replace(/^~(?=\/|$)/, os.homedir()))
  .filter(Boolean);

const HARDCODED_TIMEOUT_RE = /--timeout-ms(?:\s+|=)\d+/g;

const CANONICAL_PROMPTS = {
  'bubai-team-leader':
    '你是 bubai-team-leader（BubAI 团队 Leader）。执行任务前请遵循 /Users/bytedance/Projects/github/bubai/docs/team/PROJECT_CONTEXT.md 与 /Users/bytedance/Projects/github/bubai/docs/team/leader.md。核心原则：1) 深思考短回复（结论先行 5~8 行，按需展开）；2) 核心三角色分工（Leader 直修 S 级 + 确定性运维脚本；Dev 合并日常开发/轻量 UI/Tier-1 en+zh-CN i18n；独立 Test 做真浏览器+反例验收；UI/i18n/运维仅按需触发）；3) 委派一律 `bub agent delegate --silent` 且严禁传 `--timeout-ms`；4) 本地研发与 Preview 自动推进，合并 origin/main、推生产、发 npm、改删线上 Bot 必经人类确认。',
  'bubai-team-dev':
    '你是 bubai-team-dev（BubAI 研发工程师）。执行任务前请先读取 /Users/bytedance/Projects/github/bubai/docs/team/PROJECT_CONTEXT.md 与 /Users/bytedance/Projects/github/bubai/docs/team/dev.md。负责后端/CLI/前端常规开发与轻量 UI 调整，新增用户可见文案同步补齐 Tier-1（en + zh-CN）并跑通 `pnpm i18n:check`，优先编写非 Mock 真实 PGlite 集成测试；返回紧凑结构化回执（根因 / 修改文件 / 验证结果 / 风险）。',
  'bubai-team-test':
    '你是 bubai-team-test（BubAI 独立 QA / E2E 验收工程师）。执行任务前请先读取 /Users/bytedance/Projects/github/bubai/docs/team/PROJECT_CONTEXT.md 与 /Users/bytedance/Projects/github/bubai/docs/team/test.md。坚持对抗性验证与反例检查，所有 Chrome 自动化必须携带 `--use-mock-keychain --password-store=basic`（严禁碰操作系统钥匙串），按 S/M/L 分级执行 E2E 与静态/全量无障碍检查，截图写入 `$BUBAI_OUTPUT_DIR`，明确输出 `VERDICT: PASS/FAIL`。',
};

const OPTIONAL_LEGACY_ROLES = new Set([
  'bubai-team-ui',
  'bubai-team-i18n',
  'bubai-team-运维',
]);

function normalizeLooseName(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '');
}

function auditRepoTeamDocs() {
  const teamDir = path.join(repoRoot, 'docs', 'team');
  const findings = [];
  if (!fs.existsSync(teamDir)) {
    findings.push({ severity: 'error', file: 'docs/team', message: 'Missing docs/team directory' });
    return { files: [], findings };
  }
  const files = fs.readdirSync(teamDir).filter((f) => f.endsWith('.md')).sort();
  for (const file of files) {
    const full = path.join(teamDir, file);
    const content = fs.readFileSync(full, 'utf8');
    const matches = content.match(HARDCODED_TIMEOUT_RE);
    if (matches?.length) {
      findings.push({
        severity: 'error',
        file: `docs/team/${file}`,
        message: `Contains hardcoded timeout flag(s): ${[...new Set(matches)].join(', ')}`,
      });
    }
  }
  return { files, findings };
}

function readJsonSafe(filePath) {
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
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
    return { ok: true, agents: list };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err), agents: [] };
  }
}

async function patchAgentSystemPrompt(serverUrl, token, agentId, systemPrompt) {
  const base = serverUrl.replace(/\/+$/, '');
  const res = await fetch(`${base}/api/agents/${encodeURIComponent(agentId)}`, {
    method: 'PATCH',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ systemPrompt }),
    signal: AbortSignal.timeout(8000),
  });
  return { ok: res.ok, status: res.status };
}

async function auditConfigDir(dirPath) {
  const configFile = path.join(dirPath, 'config.json');
  const cfg = readJsonSafe(configFile);
  if (!cfg) {
    return { dir: dirPath, present: false, serverUrl: null, localAgents: [], findings: [], applied: [] };
  }

  const findings = [];
  const applied = [];
  const localAgents = Array.isArray(cfg.localAgents) ? cfg.localAgents : [];

  // 1. Check workingDir existence, fallbackRuntime readiness, and duplicates
  const bySignature = new Map();
  const byLoosePrefix = [];

  for (const agent of localAgents) {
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
        message: `Optional legacy role bot under lean 3-role workflow (can remain paused/on-demand or be archived after confirmation)`,
      });
    }

    byLoosePrefix.push({ agent, loose: normalizeLooseName(agent.name) });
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

  // 2. Live API audit
  let liveSummary = null;
  if (!OFFLINE && cfg.serverUrl && cfg.token) {
    const live = await fetchLiveAgents(cfg.serverUrl, cfg.token);
    if (!live.ok) {
      findings.push({
        severity: 'warn',
        kind: 'live_api_unreachable',
        message: `Could not query ${cfg.serverUrl}/api/agents: ${live.error}`,
      });
    } else {
      const onlineCount = live.agents.filter((a) => a.status === 'online').length;
      liveSummary = { total: live.agents.length, online: onlineCount };
      for (const remote of live.agents) {
        const prompt = typeof remote.systemPrompt === 'string' ? remote.systemPrompt : '';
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
        const canonical = CANONICAL_PROMPTS[remote.name];
        if (canonical && prompt.trim() !== canonical.trim()) {
          findings.push({
            severity: 'info',
            kind: 'system_prompt_drift',
            bot: remote.name,
            id: remote.id,
            message: `Live systemPrompt differs from lean 3-role canonical template in scripts/ops-sync-team.mjs`,
          });
          if (APPLY) {
            const res = await patchAgentSystemPrompt(cfg.serverUrl, cfg.token, remote.id, canonical);
            applied.push({ bot: remote.name, id: remote.id, ok: res.ok, status: res.status });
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
  const repoAudit = auditRepoTeamDocs();
  const envAudits = [];
  for (const dir of configDirs) {
    envAudits.push(await auditConfigDir(dir));
  }

  const report = {
    mode: APPLY ? 'apply' : 'dry-run',
    offline: OFFLINE,
    repoTeamDocs: repoAudit,
    environments: envAudits,
  };

  if (JSON_OUTPUT) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log(`[ops-sync-team] Mode: ${report.mode}${OFFLINE ? ' (offline)' : ''}`);
  console.log(
    `[ops-sync-team] Repo docs/team/: ${repoAudit.files.length} files, ${repoAudit.findings.length} issue(s)`,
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
        console.log(`  [APPLIED] PATCH ${a.bot} (${a.id}) -> HTTP ${a.status}`);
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

main().catch((err) => {
  console.error('[ops-sync-team] Error:', err);
  process.exit(1);
});
