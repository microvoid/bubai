import { findExecutable } from '@bubx/bot-adapters/process';
import { media, resolveProfile } from '@bubx/agent/profiles';
import type { PiAgentConfig, PiPermissionMode } from '@bubx/agent/config';
export { detectedProfiles } from '@bubx/agent/profiles';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { loadCliConfig, saveCliConfig } from './config';
import { officialBotExternalId } from './official-bot';

function parsePermissionFlag(raw: string | boolean | undefined): PiPermissionMode | undefined {
  if (raw === undefined) return undefined;
  const val = String(raw).trim().toLowerCase();
  if (val === 'read-only' || val === 'workspace-write' || val === 'full-access') {
    return val;
  }
  throw new Error('Expected --permission read-only|workspace-write|full-access');
}

export function configurePiAgent(flags: Record<string, string | boolean>, wrap: boolean) {
  const rawProfile = wrap ? 'custom' : String(flags.profile);
  const isOfficialProfile = !wrap && rawProfile === 'official';
  const profile = isOfficialProfile ? 'default' : rawProfile;
  const builtin = media[profile as keyof typeof media];
  if (!wrap && !builtin && profile !== 'default') {
    throw new Error('Expected --profile default|official|dreamina|libtv');
  }
  if (wrap && (!flags.bin || !flags.skill || !flags.name)) {
    throw new Error('Expected --bin, --skill and --name');
  }
  const workingDir = fs.realpathSync(path.resolve(String(flags.cwd || '.')));
  if (!fs.statSync(workingDir).isDirectory()) throw new Error('Expected working directory');
  let skill = flags.skill ? fs.realpathSync(String(flags.skill)) : undefined;
  if (skill && fs.statSync(skill).isDirectory()) skill = path.join(skill, 'SKILL.md');
  const bin = wrap ? findExecutable(String(flags.bin)) : undefined;
  if (wrap && !bin) throw new Error('Executable not found');
  const name = String(
    flags.name || builtin?.name || (isOfficialProfile ? 'BubAI Assistant' : 'BubAI 助手'),
  );
  const permissionMode = parsePermissionFlag(flags.permission);
  const currentConfig = loadCliConfig();
  const agents = currentConfig.piAgents ?? [];
  const existing = isOfficialProfile
    ? agents.find((a) => a.origin === 'official-default')
    : agents.find((a) => a.name === name && a.profile === profile);
  const timeoutMs = flags['timeout-ms'] === undefined ? undefined : Number(flags['timeout-ms']);
  if (
    timeoutMs !== undefined &&
    (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647)
  ) {
    throw new Error('Invalid --timeout-ms');
  }
  const agent: PiAgentConfig = {
    externalId:
      existing?.externalId ||
      (isOfficialProfile ? officialBotExternalId() : 'pi-' + randomUUID()),
    profile,
    name,
    workingDir,
    ...(skill ? { skill } : {}),
    ...(bin ? { bin } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(permissionMode
      ? { permissionMode }
      : existing?.permissionMode
        ? { permissionMode: existing.permissionMode }
        : profile === 'default'
          ? { permissionMode: 'workspace-write' }
          : {}),
    ...(isOfficialProfile
      ? { origin: 'official-default' }
      : existing?.origin
        ? { origin: existing.origin }
        : {}),
  };
  resolveProfile(agent);
  saveCliConfig({
    piAgents: [...agents.filter((a) => a !== existing), agent],
    ...(isOfficialProfile || profile === 'default' ? { officialBotOptOut: undefined } : {}),
  });
  return agent;
}
