import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { WorkshopPluginManifest } from '@bubx/bot-adapters/workshop';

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

export async function runWorkshopCommand(params: {
  sub: string | undefined;
  rest: string[];
  flags: Record<string, string | boolean>;
  serverUrl: string;
  token?: string;
}): Promise<void> {
  const { sub, rest, flags, token } = params;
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
      const iconText = p.icon?.type === 'emoji' ? p.icon.value : '🧩';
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
      throw new Error('Usage: bub workshop apply <installationId> [--cwd <dir>] [--json]');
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
        message: 'This is a remote-bot plugin. Deploy its worker template and configure its endpoint URL in BubAI Workshop.',
        endpointUrl: installation.endpointUrl,
      };
      if (asJson) console.log(JSON.stringify(info, null, 2));
      else console.log(info.message);
      return;
    }

    const cwd =
      typeof flags.cwd === 'string' && flags.cwd.trim()
        ? flags.cwd.trim()
        : process.cwd();

    const spec = (plugin.spec ?? {}) as {
      recommendedDrivers?: string[];
      preflight?: Array<{
        id: string;
        label: string;
        check:
          | { type: 'binary'; bin: string; installHint: string }
          | { type: 'command'; cmd: string; expectExitCode?: number; fixHint: string }
          | { type: 'env'; name: string; required?: boolean; hint: string };
      }>;
      skills?: Array<{ name: string; source: string; required?: boolean }>;
      systemPrompt?: string;
    };

    const cliChecks = (spec.preflight ?? [])
      .filter((item): item is { id: string; label: string; check: { type: 'binary'; bin: string; installHint: string } } =>
        item.check?.type === 'binary',
      )
      .map((item) => {
        const result = checkBinaryAvailable(item.check.bin, ['--version']);
        return {
          binary: item.check.bin,
          label: item.label,
          required: true,
          ok: result.ok,
          output: result.output,
          installHint: item.check.installHint,
        };
      });

    const missingRequired = cliChecks.filter((c) => c.required && !c.ok);

    // Hydrate workspace instructions file for the local CLI driver
    const targetDir = join(cwd, '.bub-workshop', installation.id);
    if (!existsSync(targetDir)) {
      mkdirSync(targetDir, { recursive: true });
    }
    const hydratedSpec = {
      installationId: installation.id,
      pluginId: plugin.id,
      name: installation.name,
      version: plugin.version,
      recommendedDrivers: spec.recommendedDrivers ?? ['claude', 'codex'],
      config: installation.config,
      skills: spec.skills ?? [],
      systemPrompt: spec.systemPrompt ?? '',
      appliedAt: new Date().toISOString(),
    };
    const specPath = join(targetDir, 'hydration.json');
    writeFileSync(specPath, JSON.stringify(hydratedSpec, null, 2), 'utf8');

    const driver =
      (typeof flags.cli === 'string' && flags.cli.trim()) ||
      hydratedSpec.recommendedDrivers[0] ||
      'claude';

    const summary = {
      ok: missingRequired.length === 0,
      installationId: installation.id,
      pluginId: plugin.id,
      name: installation.name,
      hydrationSpecPath: specPath,
      cliChecks,
      nextCommand: `bub agent add --cli ${driver} --name "${installation.name}" --cwd "${cwd}"`,
    };

    if (asJson) {
      console.log(JSON.stringify(summary, null, 2));
      if (missingRequired.length > 0) process.exitCode = 1;
      return;
    }

    console.log(`\nHydrated "${installation.name}" (${plugin.id} v${plugin.version})`);
    console.log(`Spec written to: ${specPath}\n`);
    if (cliChecks.length > 0) {
      console.log('Preflight CLI checks:');
      for (const chk of cliChecks) {
        console.log(`  ${chk.ok ? '✓' : '✗'} ${chk.binary}${chk.output ? ` (${chk.output})` : ''}`);
        if (!chk.ok && chk.installHint) {
          console.log(`    Install hint: ${chk.installHint}`);
        }
      }
      console.log('');
    }
    if (missingRequired.length > 0) {
      console.error('Missing required CLI dependencies. Install them first, then run:');
      console.log(`  ${summary.nextCommand}`);
      process.exitCode = 1;
      return;
    }
    console.log('Ready! Connect this hydrated agent to BubAI with:');
    console.log(`  ${summary.nextCommand}`);
    return;
  }

  throw new Error(`Unknown workshop subcommand "${sub}". Usage: bub workshop list | bub workshop apply <installationId>`);
}
