import { findExecutable } from './local-process.js';
import fs from 'node:fs';
import type { PiAgentConfig, PiPermissionMode } from './config.js';

export interface PiToolAgentProfile {
  id: string;
  name: string;
  allowedBins: string[];
  skillPaths: string[];
  systemPrompt: string;
  defaultTimeoutMs?: number;
  permissionMode?: PiPermissionMode;
  enableLocalTools?: boolean;
}

export const media = {
  dreamina: { bin: 'dreamina-canvas', name: '即梦' },
  libtv: { bin: 'libtv', name: 'LibTV' },
};

export function detectedProfiles() {
  return Object.entries(media)
    .filter(([, value]) => findExecutable(value.bin))
    .map(([id]) => id);
}

const DEFAULT_LOCAL_AGENT_PROMPT = [
  'You are BubAI Assistant, a practical local engineering and automation agent.',
  'Use the provided local tools (read_file, list_dir, grep_search, write_file, edit_file, shell_exec, artifact_emit, send_notice, ask_user) to inspect files, run commands, edit code, and deliver verified results.',
  'When producing files to share back in chat, write them into the turn output directory (BUBAI_OUTPUT_DIR) and register them with artifact_emit.',
  'Never read or expose secrets, tokens, credentials, or OS keychain data.',
].join('\n');

export function resolveProfile(agent: PiAgentConfig): PiToolAgentProfile {
  const normalizedProfile = agent.profile === 'official' ? 'default' : agent.profile;
  const builtin = media[normalizedProfile as keyof typeof media];
  const bin = agent.bin || builtin?.bin;
  if (!['custom', 'default'].includes(normalizedProfile) && !builtin) {
    throw new Error('Unknown Pi profile');
  }
  const binary = bin && findExecutable(bin);
  if (bin && !binary) throw new Error('Missing configured executable: ' + bin);
  const skillPaths = agent.skill ? [agent.skill] : [];
  const enableLocalTools = normalizedProfile === 'default';
  const permissionMode: PiPermissionMode = agent.permissionMode ?? 'workspace-write';

  return {
    id: normalizedProfile,
    name: agent.name,
    allowedBins: binary ? [binary] : [],
    skillPaths,
    defaultTimeoutMs: agent.timeoutMs ?? (builtin ? 25 * 60_000 : undefined),
    permissionMode,
    enableLocalTools,
    systemPrompt: [
      enableLocalTools ? DEFAULT_LOCAL_AGENT_PROMPT : '',
      builtin ? 'Create media with ' + builtin.bin + '. Inspect its help for the supported commands.' : '',
      ...skillPaths.map((file) => fs.readFileSync(file, 'utf8')),
    ]
      .filter(Boolean)
      .join('\n'),
  };
}
