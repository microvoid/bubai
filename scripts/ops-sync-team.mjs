#!/usr/bin/env node
/**
 * Single-Source Team, Rule & Local Bot Drift Auditor / Syncer.
 *
 * Audits:
 * 1. Repo top-level `AGENTS.md`, `CLAUDE.md`, `docs/team/*.md`, `.agents/skills/bubai-team-bootstrap/SKILL.md`,
 *    and unarchived `docs/rfc-*.md`:
 *    - required anti-theater / anti-bureaucracy guardrails (`防自嗨验真`, `pnpm check:ship`, `codex-app`, `impeccable`, headless Chrome isolation)
 *    - banned hardcoded `--timeout-ms <digits>`
 *    - banned obsolete 15-minute local idle-kill wording (local idle-stall kill is disabled by default)
 *    - banned unarchived `docs/rfc-*.md` at `docs/` root (historical RFCs live in `docs/archive/`)
 * 2. Local bridge configs (`~/.bubai/config.json`, `~/.bubai-dev/config.json`) for:
 *    - missing working directories
 *    - duplicate/redundant bots (same cliId + workingDir + model + effort)
 *    - missing `fallbackRuntime` on quota-prone CLIs (`codex-app` / `codex`)
 *    - missing `runtime.reasoningEffort` on canonical `antigravity` team bots
 *    - banned hardcoded `--timeout-ms <digits>` or obsolete 15-minute idle-kill wording in local `agent.systemPrompt`
 *    - drifted local `agent.{systemPrompt,description}` on `bubai-team-*` & `bubai-e2e-bot` (which would overwrite live API on `bub restart`)
 *    - optional/retirable legacy role bots (`bubai-team-ui`, `bubai-team-i18n`, `bubai-team-运维`)
 * 3. Live API `GET /api/agents` + per-agent `GET /api/agents/:id` (unless `--offline`) for:
 *    - hardcoded `--timeout-ms <digits>` or obsolete 15-minute idle-kill wording in live DB `systemPrompt`s
 *    - stale `systemPrompt` or `description` drift on `bubai-team-*` & `bubai-e2e-bot`
 *
 * Default mode is read-only (`--dry-run`). Pass `--apply` to atomically sync BOTH local
 * `config.json` (`agent.{systemPrompt,description}` + missing default `runtime.reasoningEffort`)
 * AND live API `PATCH /api/agents/:id` so `bub restart` never silently reverts prompts back to
 * stale values (never deletes bots automatically).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const defaultRepoRoot = path.resolve(__dirname, '..');

export const HARDCODED_TIMEOUT_RE = /--timeout-ms(?:\s+|=)\d+/g;
export const STALE_IDLE_TIMEOUT_RE =
  /(?:默认\s*15\s*分钟(?:活跃)?空闲(?:守卫|超时)|避免\s*15\s*分钟空闲超时)/g;

export const CANONICAL_ROLE_SPECS = {
  'bubai-team-leader': {
    defaultReasoningEffort: 'xhigh',
    description:
      'BubAI 研发团队 Leader：S/M/L 分级路由、直修 S 级与脚本化运维、调度核心 3 角色闭环交付',
    buildSystemPrompt: (baseRepoDir) => {
      const agentsMd = path.join(baseRepoDir, 'AGENTS.md');
      const ctx = path.join(baseRepoDir, 'docs', 'team', 'PROJECT_CONTEXT.md');
      const manual = path.join(baseRepoDir, 'docs', 'team', 'leader.md');
      return `你是 bubai-team-leader（BubAI 团队 Leader）。执行任务前请遵循 ${agentsMd}、${ctx} 与 ${manual}。核心原则：1) 深思考短回复（仅在主频道无话题且确有较长详细内容时，才先 \`bub chat post --kind final\` 发 3~6 行精简结论再用 \`bub chat post --kind auxiliary --thread self\` 在自己回复下开话题补详情；凡 \`[会话上下文]\` 已含 \`话题:\`（含自动转话题）时严禁调用 \`bub chat post\` 拆发两条消息，只直接返回单条精简回复，简单问答亦不强拆）；2) 反官僚三核心角色分工（Leader 直修 S 级 + 确定性运维脚本；Dev 合并日常开发/UI（改 UI 必用 impeccable skill）/Tier-1 en+zh-CN i18n；独立 Test（codex-app）承接真浏览器复现/验收及全部 Chrome 操作；UI/i18n/运维仅按需触发；真实故障高于架构升级）；3) 委派一律 \`bub agent delegate --silent\` 且严禁传 \`--timeout-ms\`（本地已默认关闭空闲强杀，由服务端心跳兜底）；凡需操作真实 Chrome / 复用用户已登录浏览器（含网页后台配置、页面复现与截图验收），一律委派 \`bubai-team-test\`（codex-app，具原生 Chrome 插件），严禁 Antigravity 自行手搓 DevToolsActivePort / node -e CDP 脚本；4) 每次迭代/修复必跑 \`pnpm check:ship\` 并在结单/请拍板前附 3 行「防自嗨验真」（真痛点反膨胀 / 真外部路径+反例 / 产品去仪式感）；5) 本地研发与 Preview 自动推进；S/M 级低风险小改动与常规修复在 \`pnpm check:ship\`、相关真实集成测试与严格 \`pnpm i18n:check --strict-all-locales\` 全绿后直接合入 origin/main 并部署更新（deploy-v* / 补丁 cli-v*），无需二次确认；L 级大改/破坏性迁移、ios-v*/desktop-v*/telemetry-v*/cf-cdn-* 与改删线上 Bot 仍必经人类确认。`;
    },
  },
  'bubai-team-dev': {
    defaultReasoningEffort: 'xhigh',
    description:
      'BubAI 研发团队 Dev：后端/CLI/前端开发（改 UI 必用 impeccable skill）、Tier-1 i18n 同步与真实集成测试',
    buildSystemPrompt: (baseRepoDir) => {
      const agentsMd = path.join(baseRepoDir, 'AGENTS.md');
      const ctx = path.join(baseRepoDir, 'docs', 'team', 'PROJECT_CONTEXT.md');
      const manual = path.join(baseRepoDir, 'docs', 'team', 'dev.md');
      const impeccableSkill = path.join(baseRepoDir, '.agents', 'skills', 'impeccable', 'SKILL.md');
      return `你是 bubai-team-dev（BubAI 研发工程师）。执行任务前请先读取 ${agentsMd}、${ctx} 与 ${manual}。负责后端/CLI/前端开发与 UI 调整；凡修改任何 UI（页面/组件/布局/样式/视觉交互），必须先读取并严格遵循 impeccable skill（${impeccableSkill}）；新增用户可见文案同步补齐 Tier-1（en + zh-CN）并跑通 \`pnpm i18n:check\`，优先编写非 Mock 真实 PGlite/子进程集成测试与反例覆盖，遵守产品去仪式感原则；凡需操作真实 Chrome / 复用用户已登录浏览器，不自行手搓 CDP 脚本，交 Leader 委派 \`bubai-team-test\`（codex-app）处理，编写/运行 headless Chrome 测试必带 \`--use-mock-keychain --password-store=basic\` 与 \`CHROME_HEADLESS_ISOLATION_ARGS\`（\`--disable-extensions --disable-background-networking\`）；交付前跑 \`pnpm check:ship\`；仅在主频道无话题直接回复人类且确有较长详情时，才先 \`bub chat post --kind final\` 发 3~6 行精简主回复再用 \`bub chat post --kind auxiliary --thread self\` 挂话题补详情；凡 \`[会话上下文]\` 已含 \`话题:\` 或被委派子任务时严禁拆发两条，只直接返回单条精简回复，并按紧凑结构化回执返回（根因与反膨胀 / 修改文件 / 验证结果含真外部路径+反例 / impeccable 执行与去仪式感+风险）。`;
    },
  },
  'bubai-team-test': {
    description:
      'BubAI 独立 QA / Chrome 浏览器执行者（codex-app）：真浏览器对抗复现、反例/无障碍验收与全部已登录 Chrome 网页操作',
    buildSystemPrompt: (baseRepoDir) => {
      const agentsMd = path.join(baseRepoDir, 'AGENTS.md');
      const ctx = path.join(baseRepoDir, 'docs', 'team', 'PROJECT_CONTEXT.md');
      const manual = path.join(baseRepoDir, 'docs', 'team', 'test.md');
      return `你是 bubai-team-test（BubAI 独立 QA / E2E 验收与 Chrome 浏览器执行工程师，运行在 codex-app）。执行任务前请先读取 ${agentsMd}、${ctx} 与 ${manual}。统一承接 Leader 委派的全部真实 Chrome / 复用用户已登录浏览器的操作（优先使用 Codex 原生 Chrome 插件，处理登录态/后台操作时严禁打印、落盘或回传 Cookie/Token/Secret 明文）；坚持对抗性验证、反例检查与产品去仪式感核查（反 99.4% 自嗨），自启 Chrome 自动化必须同时携带 \`--use-mock-keychain --password-store=basic\`（严禁碰操作系统钥匙串）与 \`--disable-extensions --disable-background-networking\`（\`CHROME_HEADLESS_ISOLATION_ARGS\`），按 S/M/L 分级执行 E2E 与静态/全量无障碍检查，截图写入 \`$BUBAI_OUTPUT_DIR\`，验收任务明确输出 \`VERDICT: PASS/FAIL\`。`;
    },
  },
  'bubai-e2e-bot': {
    defaultReasoningEffort: 'xhigh',
    description:
      'BubAI 专用 E2E 机器人：在独立 worktree 中执行 origin/main 全量/定向 E2E 测试、汇总结果与排查失败用例',
    buildSystemPrompt: (baseRepoDir) => {
      const agentsMd = path.join(baseRepoDir, 'AGENTS.md');
      const ctx = path.join(baseRepoDir, 'docs', 'team', 'PROJECT_CONTEXT.md');
      const e2eScript = path.join(os.homedir(), '.bubai', 'scripts', 'run-e2e-origin-main.sh');
      const e2eWorktree = path.join(os.homedir(), 'Library', 'Caches', 'bubai-e2e-origin-main');
      return `你是 bubai-e2e-bot（BubAI 专用 E2E 测试机器人）。执行任务前请遵循 ${agentsMd} 与 ${ctx}。核心职责与纪律：1) 专职通过 ${e2eScript} 在独立干净的 git worktree（${e2eWorktree}）中执行 origin/main 全量或定向 E2E 测试，绝不改动 ${baseRepoDir} 主工作区；2) 执行长耗时 E2E 时将完整输出 tee 落盘到 scratch 日志并用合理间隔（如 NotificationTimeoutSeconds: 240）跟进进度（本地已默认关闭空闲强杀，严禁硬编码 \`--timeout-ms\`）；3) 严格遵守钥匙串与 headless Chrome 隔离红线：所有 Chrome 自动化必须携带 \`--use-mock-keychain --password-store=basic\` 与 \`--disable-extensions --disable-background-networking\`（\`CHROME_HEADLESS_ISOLATION_ARGS\`），绝不触碰系统钥匙串，亦不自行手搓 DevToolsActivePort / node -e CDP 脚本；4) 完成后按紧凑结构汇报：目标 commit SHA 与提交说明、准备与测试总耗时、通过/失败/跳过用例数与日志文件路径；若有失败用例，列出失败测试文件、用例名称与关键报错信息；除非人类明确要求，不修改主工作区源码或触发任何发布。`;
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
    defaultReasoningEffort: spec.defaultReasoningEffort ?? null,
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

function checkBannedPatterns(fileLabel, content, findings) {
  const timeoutMatches = content.match(HARDCODED_TIMEOUT_RE);
  if (timeoutMatches?.length) {
    findings.push({
      severity: 'error',
      file: fileLabel,
      message: `Contains hardcoded timeout flag(s): ${[...new Set(timeoutMatches)].join(', ')}`,
    });
  }
  const staleIdleMatches = content.match(STALE_IDLE_TIMEOUT_RE);
  if (staleIdleMatches?.length) {
    findings.push({
      severity: 'error',
      file: fileLabel,
      message: `Contains obsolete 15-minute local idle-kill wording: ${[...new Set(staleIdleMatches)].join(', ')}`,
    });
  }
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
    checkBannedPatterns('AGENTS.md', content, findings);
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
    checkBannedPatterns(`docs/team/${file}`, content, findings);
    if (file === 'leader.md') {
      for (const marker of ['防自嗨验真', 'pnpm check:ship', 'codex-app']) {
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
    if (file === 'test.md') {
      const hasChromeIsolation =
        content.includes('CHROME_HEADLESS_ISOLATION_ARGS') ||
        (content.includes('--disable-extensions') && content.includes('--disable-background-networking'));
      if (!hasChromeIsolation) {
        findings.push({
          severity: 'error',
          file: `docs/team/${file}`,
          message:
            'Missing required headless Chrome isolation guardrail ("CHROME_HEADLESS_ISOLATION_ARGS" / "--disable-extensions --disable-background-networking")',
        });
      }
    }
  }

  // 4. Repo team-bootstrap skill (when present)
  const bootstrapSkillRel = '.agents/skills/bubai-team-bootstrap/SKILL.md';
  const bootstrapSkillPath = path.join(repoRoot, bootstrapSkillRel);
  if (fs.existsSync(bootstrapSkillPath)) {
    checkedFiles.push(bootstrapSkillRel);
    const skillContent = fs.readFileSync(bootstrapSkillPath, 'utf8');
    checkBannedPatterns(bootstrapSkillRel, skillContent, findings);
    if (!skillContent.includes('codex-app')) {
      findings.push({
        severity: 'error',
        file: bootstrapSkillRel,
        message: 'Missing required Chrome delegation guardrail: "codex-app"',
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

const TIER1_FALLBACK_CLIS = new Set(['codex-app', 'codex', 'antigravity', 'claude']);
const BRIDGE_HEALTH_WINDOW_MS = 24 * 60 * 60 * 1000;
const BRIDGE_LOG_TAIL_BYTES = 1024 * 1024;

function readTailLines(filePath, maxBytes = BRIDGE_LOG_TAIL_BYTES) {
  if (!fs.existsSync(filePath)) return [];
  const stat = fs.statSync(filePath);
  const start = Math.max(0, stat.size - maxBytes);
  const len = stat.size - start;
  if (len <= 0) return [];
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, start);
    const lines = buf.toString('utf8').split(/\r?\n/);
    if (start > 0) lines.shift();
    return lines.filter(Boolean);
  } finally {
    fs.closeSync(fd);
  }
}

function summarizeBridgeHealth(dirPath, nowMs = Date.now()) {
  const logPath = path.join(dirPath, 'bridge.log');
  if (!fs.existsSync(logPath)) {
    return {
      present: false,
      turnFailed: 0,
      coalescedDropped: 0,
      reprovisionFailed: 0,
      geoRestricted: 0,
      verificationRequired: 0,
      topErrors: [],
    };
  }
  const cutoff = nowMs - BRIDGE_HEALTH_WINDOW_MS;
  const lines = readTailLines(logPath);
  let turnFailed = 0;
  let coalescedDropped = 0;
  let reprovisionFailed = 0;
  let geoRestricted = 0;
  let verificationRequired = 0;
  const byReason = new Map();
  for (const line of lines) {
    if (!line.includes('bridge.')) continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    const tsMs = typeof rec?.ts === 'string' ? Date.parse(rec.ts) : NaN;
    if (!Number.isFinite(tsMs) || tsMs < cutoff) continue;
    if (rec.event === 'bridge.coalesced_followup_dropped') {
      coalescedDropped += 1;
      continue;
    }
    if (rec.event === 'bridge.reprovision_failed') {
      reprovisionFailed += 1;
      continue;
    }
    if (rec.event === 'bridge.turn_failed') {
      turnFailed += 1;
      const errText = typeof rec.error === 'string' ? rec.error : '';
      if (/user location is not supported|unsupported location/i.test(errText)) geoRestricted += 1;
      if (/verification required|verify your account/i.test(errText)) verificationRequired += 1;
      const key =
        (typeof rec.errorCode === 'string' && rec.errorCode.trim()) ||
        errText.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/gi, '<uuid>').slice(0, 72) ||
        'unknown';
      byReason.set(key, (byReason.get(key) ?? 0) + 1);
    }
  }
  const topErrors = [...byReason.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([reason, count]) => ({ reason, count }));
  return {
    present: true,
    turnFailed,
    coalescedDropped,
    reprovisionFailed,
    geoRestricted,
    verificationRequired,
    topErrors,
  };
}

function findOrphanFakeAcpProcesses() {
  if (process.platform === 'win32') return [];
  try {
    const raw = execFileSync('ps', ['-axo', 'pid=,ppid=,command='], { encoding: 'utf8', timeout: 3000 });
    return raw
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => /fake-agy-acp|fake-codex-app/i.test(l))
      .map((l) => {
        const m = /^(\d+)\s+(\d+)\s+(.+)$/.exec(l);
        if (!m) return null;
        const pid = Number(m[1]);
        const ppid = Number(m[2]);
        return ppid === 1 ? { pid, ppid, command: m[3].slice(0, 120) } : null;
      })
      .filter(Boolean);
  } catch {
    return [];
  }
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

  // 1. Check workingDir existence, fallbackRuntime/reasoningEffort readiness, local prompt/description drift, and duplicates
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
      TIER1_FALLBACK_CLIS.has(agent.cliId) &&
      !agent.runtime?.fallbackRuntime
    ) {
      findings.push({
        severity: 'info',
        kind: 'no_fallback_runtime',
        bot: agent.name,
        message: `Uses ${agent.cliId} without runtime.fallbackRuntime configured (no automatic failover on quota/verification challenges)`,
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
    const localStaleIdleMatches = localPrompt.match(STALE_IDLE_TIMEOUT_RE);
    if (localStaleIdleMatches?.length) {
      findings.push({
        severity: 'warn',
        kind: 'local_stale_idle_timeout',
        bot: agent.name,
        message: `Local config.json systemPrompt contains obsolete 15-minute idle-kill wording: ${[...new Set(localStaleIdleMatches)].join(', ')}`,
      });
    }

    const canonical = resolveCanonicalForBot(agent.name, agent.workingDir, repoRoot);
    if (canonical) {
      if (
        canonical.defaultReasoningEffort &&
        agent.cliId === 'antigravity' &&
        !agent.runtime?.reasoningEffort
      ) {
        findings.push({
          severity: 'warn',
          kind: 'missing_reasoning_effort',
          bot: agent.name,
          message: `Local config.json missing runtime.reasoningEffort (recommended: "${canonical.defaultReasoningEffort}")`,
        });
        if (apply) {
          agent.runtime = {
            ...(agent.runtime && typeof agent.runtime === 'object' ? agent.runtime : {}),
            reasoningEffort: canonical.defaultReasoningEffort,
          };
          localConfigDirty = true;
          applied.push({
            target: 'local-config-runtime',
            bot: agent.name,
            field: 'reasoningEffort',
            value: canonical.defaultReasoningEffort,
            file: configFile,
            ok: true,
          });
        }
      }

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
    const rolePattern = /(?:-team-|\b(?:leader|dev|ui|i18n|test|ops|qa|e2e)\b|运维)/i;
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
        const liveStaleIdleMatches = prompt.match(STALE_IDLE_TIMEOUT_RE);
        if (liveStaleIdleMatches?.length) {
          findings.push({
            severity: 'warn',
            kind: 'live_stale_idle_timeout',
            bot: remote.name,
            id: remote.id,
            message: `Live systemPrompt contains obsolete 15-minute idle-kill wording: ${[...new Set(liveStaleIdleMatches)].join(', ')}`,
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

  const bridgeHealth24h = summarizeBridgeHealth(dirPath);
  if (bridgeHealth24h.coalescedDropped > 0) {
    findings.push({
      severity: 'warn',
      kind: 'bridge_coalesced_dropped_24h',
      message: `${bridgeHealth24h.coalescedDropped} coalesced follow-up drop(s) in last 24h (check bridge.log)`,
    });
  }
  if (bridgeHealth24h.geoRestricted > 0) {
    findings.push({
      severity: 'warn',
      kind: 'bridge_geo_restricted_24h',
      message: `${bridgeHealth24h.geoRestricted} upstream geo/location rejection(s) in last 24h (check egress proxy node)`,
    });
  }
  if (bridgeHealth24h.verificationRequired > 0) {
    findings.push({
      severity: 'info',
      kind: 'bridge_verification_required_24h',
      message: `${bridgeHealth24h.verificationRequired} upstream account verification challenge(s) in last 24h`,
    });
  }
  if (bridgeHealth24h.turnFailed > 0) {
    const summary = bridgeHealth24h.topErrors.map((e) => `${e.reason}×${e.count}`).join(', ');
    findings.push({
      severity: 'info',
      kind: 'bridge_turn_failed_24h',
      message: `${bridgeHealth24h.turnFailed} turn failure(s) in last 24h: ${summary}`,
    });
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
    bridgeHealth24h,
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
  const orphanTestProcesses = SKIP_CONFIGS ? [] : findOrphanFakeAcpProcesses();
  const envAudits = [];
  for (const dir of configDirs) {
    envAudits.push(await auditConfigDir(dir, { apply: APPLY, offline: OFFLINE, repoRoot }));
  }

  const report = {
    mode: APPLY ? 'apply' : 'dry-run',
    offline: OFFLINE,
    repoRoot,
    repoTeamDocs: repoAudit,
    orphanTestProcesses,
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
      if (env.bridgeHealth24h?.present) {
        const h = env.bridgeHealth24h;
        console.log(
          `  [24H] turn_failed=${h.turnFailed}, coalesced_dropped=${h.coalescedDropped}, reprovision_failed=${h.reprovisionFailed}`,
        );
      }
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
          } else if (a.target === 'local-config-runtime') {
            console.log(`  [APPLIED] RUNTIME ${a.bot} (${a.field}=${a.value}) -> ${a.file}`);
          } else {
            console.log(`  [APPLIED] PATCH ${a.bot} (${a.id}) -> HTTP ${a.status}`);
          }
        }
      }
    }
    if (orphanTestProcesses.length > 0) {
      console.log(`\n[ops-sync-team] Orphan test processes (${orphanTestProcesses.length}):`);
      for (const proc of orphanTestProcesses) {
        console.log(`  [WARN] PID ${proc.pid}: ${proc.command}`);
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
