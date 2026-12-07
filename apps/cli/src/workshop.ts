import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type {
  WorkshopPluginManifest,
  WorkshopPreflightCheck,
} from '@bubx/bot-adapters/workshop';
import type { DirectCliAgentConfig } from './config';
import { configureHydratedAgent } from './direct-config';

export interface WorkshopInstallationRecord {
  id: string;
  pluginId: string;
  version: string;
  kind: string;
  name: string;
  enabled: boolean;
  config: Record<string, unknown>;
  botId: string | null;
  endpointUrl: string | null;
  transportMode: string | null;
  status: string;
}

export interface PreflightCheckResult {
  id: string;
  type: 'binary' | 'command' | 'env';
  target: string;
  label: string;
  required: boolean;
  ok: boolean;
  output: string;
  hint: string;
}

interface WorkshopBotTemplateSpec {
  recommendedDrivers?: string[];
  hydration?: {
    bin?: string;
    skills?: string[];
    instructionsTemplate?: string;
  };
  defaults?: {
    displayName?: string;
    description?: string;
    timeoutMs?: number;
    capabilities?: string[];
  };
  preflight?: WorkshopPreflightCheck[];
  // Legacy / custom manifest fallbacks
  skills?: Array<string | { name: string; source: string; required?: boolean }>;
  systemPrompt?: string;
}

const BUILTIN_SKILL_CANDIDATES: Record<string, string[]> = {
  'builtin:dreamina-canvas-cli': [
    join(homedir(), '.agents', 'skills', 'dreamina-canvas-cli', 'SKILL.md'),
  ],
  'builtin:libtv-cli': [
    join(homedir(), '.agents', 'skills', 'libtv-cli', 'SKILL.md'),
    join(homedir(), '.agents', 'skills', 'libtv', 'SKILL.md'),
  ],
};

export function expandHomePath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === '~') return homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return join(homedir(), trimmed.slice(2));
  }
  return resolve(trimmed);
}

export function renderInstructionsTemplate(
  template: string,
  config: Record<string, unknown>,
): string {
  const rendered = template
    .replace(/\{\{\s*config\.([a-zA-Z0-9_.-]+)\s*\}\}/g, (_match, key: string) => {
      const value = config[key];
      return value === undefined || value === null ? '' : String(value);
    })
    .trim();

  if (config.confirmCredits === true && rendered && !rendered.includes('积分')) {
    return `${rendered}\n消耗积分前请先向用户确认预估消耗。`;
  }
  return rendered;
}

export function resolveWorkshopSkills(rawSkills: readonly unknown[]): string[] {
  const resolved: string[] = [];
  for (const entry of rawSkills) {
    const token =
      typeof entry === 'string'
        ? entry.trim()
        : entry && typeof entry === 'object' && typeof (entry as { source?: unknown }).source === 'string'
          ? String((entry as { source: string }).source).trim()
          : '';
    if (!token) continue;

    if (token in BUILTIN_SKILL_CANDIDATES) {
      for (const candidate of BUILTIN_SKILL_CANDIDATES[token]!) {
        if (existsSync(candidate)) {
          resolved.push(realpathSync(candidate));
          break;
        }
      }
      continue;
    }

    const full = expandHomePath(token);
    if (!existsSync(full)) continue;
    const real = realpathSync(full);
    const skillPath = statSync(real).isDirectory() ? join(real, 'SKILL.md') : real;
    if (existsSync(skillPath)) resolved.push(skillPath);
  }
  return [...new Set(resolved)];
}

async function fetchJson<T>(url: string, token?: string): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(url, { headers });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`HTTP ${res.status} from ${url}${body ? `: ${body.slice(0, 200)}` : ''}`);
  }
  return (await res.json()) as T;
}

function checkBinaryAvailable(binary: string, checkArgs: string[] = ['--version']): {
  ok: boolean;
  output: string;
} {
  const result = spawnSync(binary, checkArgs, { encoding: 'utf8', timeout: 5000 });
  if (result.error) {
    return { ok: false, output: result.error.message };
  }
  const combined = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim();
  return {
    ok: result.status === 0,
    output: combined.split('\n')[0] ?? '',
  };
}

function checkCommand(cmd: string, expectExitCode = 0): { ok: boolean; output: string } {
  const result = spawnSync('sh', ['-c', cmd], { encoding: 'utf8', timeout: 8000 });
  if (result.error) {
    return { ok: false, output: result.error.message };
  }
  const combined = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim();
  return {
    ok: result.status === expectExitCode,
    output: combined.split('\n')[0] ?? '',
  };
}

export function runPreflightChecks(
  checks: readonly WorkshopPreflightCheck[],
): PreflightCheckResult[] {
  const results: PreflightCheckResult[] = [];
  for (const item of checks) {
    if (!item?.check) continue;
    if (item.check.type === 'binary') {
      const res = checkBinaryAvailable(item.check.bin);
      results.push({
        id: item.id,
        type: 'binary',
        target: item.check.bin,
        label: item.label,
        required: true,
        ok: res.ok,
        output: res.output,
        hint: item.check.installHint,
      });
    } else if (item.check.type === 'command') {
      const res = checkCommand(item.check.cmd, item.check.expectExitCode ?? 0);
      results.push({
        id: item.id,
        type: 'command',
        target: item.check.cmd,
        label: item.label,
        required: true,
        ok: res.ok,
        output: res.output,
        hint: item.check.fixHint,
      });
    } else if (item.check.type === 'env') {
      const present = Boolean(process.env[item.check.name]?.trim());
      results.push({
        id: item.id,
        type: 'env',
        target: item.check.name,
        label: item.label,
        required: item.check.required !== false,
        ok: present,
        output: present ? 'set' : 'not set',
        hint: item.check.hint,
      });
    }
  }
  return results;
}

function shellQuote(value: string): string {
  if (/^[a-zA-Z0-9._/:@-]+$/.test(value)) return value;
  return `"${value.replaceAll('"', '\\"')}"`;
}

export async function runWorkshopCommand(params: {
  sub: string | undefined;
  rest: string[];
  flags: Record<string, string | boolean>;
  serverUrl: string;
  token?: string;
  onActivateAgents?: (ids: string[]) => Promise<void>;
}): Promise<void> {
  const { sub, rest, flags, token, onActivateAgents } = params;
  const baseUrl = params.serverUrl.replace(/\/+$/, '');
  const asJson = Boolean(flags.json);

  if (!sub || sub === 'list' || sub === 'ls') {
    const [catalogRes, instRes] = await Promise.all([
      fetchJson<{ plugins: WorkshopPluginManifest[] }>(`${baseUrl}/api/workshop/catalog`, token),
      fetchJson<{ installations: WorkshopInstallationRecord[] }>(
        `${baseUrl}/api/workshop/installations`,
        token,
      ).catch(() => ({ installations: [] as WorkshopInstallationRecord[] })),
    ]);

    if (asJson) {
      console.log(
        JSON.stringify(
          { plugins: catalogRes.plugins, installations: instRes.installations },
          null,
          2,
        ),
      );
      return;
    }

    console.log('\nBubAI Workshop Catalog:');
    for (const p of catalogRes.plugins) {
      const iconText = p.icon?.type === 'emoji' ? p.icon.value : '•';
      console.log(`  ${iconText} ${p.id} (${p.kind}, v${p.version}) — ${p.name}`);
      console.log(`     ${p.tagline}`);
    }
    if (instRes.installations.length > 0) {
      console.log('\nInstalled in Workspace:');
      for (const inst of instRes.installations) {
        console.log(
          `  • ${inst.id}  [${inst.status}]  ${inst.name} (${inst.pluginId}, ${inst.transportMode || inst.kind})`,
        );
      }
    }
    return;
  }

  if (sub === 'apply') {
    const installationId = rest[0];
    if (!installationId) {
      throw new Error(
        'Usage: bub workshop apply <installationId> [--cli <driver>] [--cwd <dir>] [--no-activate] [--skip-preflight] [--json]',
      );
    }

    const [catalogRes, instRes] = await Promise.all([
      fetchJson<{ plugins: WorkshopPluginManifest[] }>(`${baseUrl}/api/workshop/catalog`, token),
      fetchJson<{ installations: WorkshopInstallationRecord[] }>(
        `${baseUrl}/api/workshop/installations`,
        token,
      ),
    ]);

    const installation = instRes.installations.find((i) => i.id === installationId);
    if (!installation) {
      throw new Error(`Workshop installation "${installationId}" not found.`);
    }
    const plugin = catalogRes.plugins.find((p) => p.id === installation.pluginId);
    if (!plugin) {
      throw new Error(`Workshop plugin "${installation.pluginId}" not found in catalog.`);
    }

    if (plugin.kind !== 'bot-template') {
      const info = {
        ok: true,
        installationId: installation.id,
        pluginId: plugin.id,
        kind: plugin.kind,
        message:
          'This is a remote-bot plugin. Deploy its worker template and configure its endpoint URL in BubAI Workshop.',
        endpointUrl: installation.endpointUrl,
      };
      if (asJson) console.log(JSON.stringify(info, null, 2));
      else console.log(info.message);
      return;
    }

    const spec = (plugin.spec ?? {}) as WorkshopBotTemplateSpec;
    const config = installation.config ?? {};
    const configWorkingDir =
      typeof config.workingDir === 'string' && config.workingDir.trim()
        ? config.workingDir.trim()
        : undefined;
    const defaultCwd = process.cwd() === '/' ? homedir() : process.cwd();
    const rawCwd =
      (typeof flags.cwd === 'string' && flags.cwd.trim()) ||
      configWorkingDir ||
      defaultCwd;
    const workingDir = expandHomePath(rawCwd);
    const isDryRun = Boolean(flags['dry-run']);
    if (!isDryRun && !existsSync(workingDir)) {
      mkdirSync(workingDir, { recursive: true });
    }

    const configDriver =
      typeof config.driver === 'string' && config.driver.trim()
        ? config.driver.trim()
        : undefined;
    const driver =
      (typeof flags.cli === 'string' && flags.cli.trim()) ||
      (typeof flags.adapter === 'string' && flags.adapter.trim()) ||
      configDriver ||
      spec.recommendedDrivers?.[0] ||
      'codex';

    const bin = spec.hydration?.bin?.trim() || undefined;
    const rawInstructions = spec.hydration?.instructionsTemplate ?? spec.systemPrompt ?? '';
    const instructions = renderInstructionsTemplate(rawInstructions, config);
    const resolvedSkills = resolveWorkshopSkills(spec.hydration?.skills ?? spec.skills ?? []);
    const timeoutMs = spec.defaults?.timeoutMs;
    const agentName =
      installation.name?.trim() ||
      (typeof config.displayName === 'string' && config.displayName.trim()) ||
      spec.defaults?.displayName ||
      plugin.name;

    const preflightResults = runPreflightChecks(spec.preflight ?? []);
    const failedRequired = preflightResults.filter((c) => c.required && !c.ok);
    const skipPreflight = Boolean(flags['skip-preflight']);
    const shouldActivate = !flags['no-activate'] && !isDryRun;

    // Write hydrated spec snapshot for inspection and local tooling
    const targetDir = join(workingDir, '.bub-workshop', installation.id);
    const specPath = join(targetDir, 'hydration.json');
    if (!isDryRun) {
      if (!existsSync(targetDir)) {
        mkdirSync(targetDir, { recursive: true });
      }
      const hydratedSpec = {
        installationId: installation.id,
        pluginId: plugin.id,
        name: agentName,
        version: plugin.version,
        driver,
        bin: bin ?? null,
        workingDir,
        recommendedDrivers: spec.recommendedDrivers ?? ['codex', 'claude'],
        config,
        skills: resolvedSkills,
        instructions,
        timeoutMs: timeoutMs ?? null,
        appliedAt: new Date().toISOString(),
      };
      writeFileSync(specPath, JSON.stringify(hydratedSpec, null, 2), 'utf8');
    }

    const fallbackCommand = bin
      ? [
          'bub agent wrap',
          `--bin ${shellQuote(bin)}`,
          `--adapter ${shellQuote(driver)}`,
          `--name ${shellQuote(agentName)}`,
          `--cwd ${shellQuote(workingDir)}`,
          ...(resolvedSkills.length ? [`--skill ${shellQuote(resolvedSkills.join(','))}`] : []),
        ].join(' ')
      : `bub agent add --cli ${shellQuote(driver)} --name ${shellQuote(agentName)} --cwd ${shellQuote(workingDir)}`;

    let registeredAgent: DirectCliAgentConfig | null = null;
    let activated = false;
    let activationError: string | null = null;

    if ((failedRequired.length === 0 || skipPreflight) && shouldActivate && bin) {
      const warnings: string[] = [];
      registeredAgent = configureHydratedAgent(
        {
          adapter: driver,
          bin,
          name: agentName,
          cwd: workingDir,
          permission: typeof flags.permission === 'string' ? flags.permission : 'full-access',
          ...(resolvedSkills.length ? { skill: resolvedSkills.join(',') } : {}),
          ...(instructions ? { instructions } : {}),
          ...(timeoutMs ? { 'timeout-ms': String(timeoutMs) } : {}),
        },
        warnings,
      );
      if (!asJson) {
        for (const warning of warnings) console.error(`Warning: ${warning}`);
      }
      if (onActivateAgents) {
        try {
          await onActivateAgents([registeredAgent.externalId]);
          activated = true;
        } catch (err) {
          activationError = err instanceof Error ? err.message : String(err);
        }
      }
    }

    const summary = {
      ok: (failedRequired.length === 0 || skipPreflight) && !activationError,
      installationId: installation.id,
      pluginId: plugin.id,
      name: agentName,
      driver,
      bin: bin ?? null,
      workingDir,
      skills: resolvedSkills,
      hydrationSpecPath: specPath,
      preflight: preflightResults,
      registeredAgent: registeredAgent
        ? {
            externalId: registeredAgent.externalId,
            name: registeredAgent.name,
            cliId: registeredAgent.cliId,
            workingDir: registeredAgent.workingDir,
            hydration: registeredAgent.hydration,
          }
        : null,
      activated,
      activationError,
      nextCommand: fallbackCommand,
    };

    if (asJson) {
      console.log(JSON.stringify(summary, null, 2));
      if (!summary.ok) process.exitCode = 1;
      return;
    }

    console.log(`\nHydrated "${agentName}" (${plugin.id} v${plugin.version})`);
    console.log(`  Driver:  ${driver}`);
    console.log(`  Workdir: ${workingDir}`);
    if (resolvedSkills.length > 0) {
      console.log(`  Skills:  ${resolvedSkills.join(', ')}`);
    }
    console.log(`  Spec:    ${specPath}\n`);

    if (preflightResults.length > 0) {
      console.log('Preflight checks:');
      for (const chk of preflightResults) {
        console.log(`  ${chk.ok ? '✓' : '✗'} ${chk.label}${chk.output ? ` (${chk.output})` : ''}`);
        if (!chk.ok && chk.hint) {
          console.log(`    → ${chk.hint}`);
        }
      }
      console.log('');
    }

    if (failedRequired.length > 0 && !skipPreflight) {
      console.error('Preflight failed. Fix the items above, then re-run:');
      console.log(`  bub workshop apply ${installation.id}`);
      process.exitCode = 1;
      return;
    }

    if (registeredAgent && activated) {
      console.log(`Connected "${agentName}" to BubAI (${registeredAgent.externalId}).`);
      console.log(`You can now mention @${agentName} in any BubAI channel.`);
      return;
    }

    if (registeredAgent && activationError) {
      console.error(`Agent saved locally, but live activation failed: ${activationError}`);
      console.log('Start or restart the local bridge with:');
      console.log('  bub start');
      process.exitCode = 1;
      return;
    }

    console.log('Hydration saved. Connect this agent to BubAI with:');
    console.log(`  ${fallbackCommand}`);
    return;
  }

  throw new Error(
    `Unknown workshop subcommand "${sub}". Usage: bub workshop list | bub workshop apply <installationId>`,
  );
}
