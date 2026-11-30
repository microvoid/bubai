import fs from 'node:fs';
import path from 'node:path';
import type { ToolHydrationSpec } from './types.js';

export function buildHydrationPrompt(hydration?: ToolHydrationSpec): string {
  if (!hydration) return '';
  const binName = path.basename(hydration.bin);
  const role =
    hydration.instructions?.trim() ||
    `You are a dedicated assistant powered by the local CLI tool "${binName}" (${hydration.bin}). Use this CLI to fulfill the user's requests. Inspect \`${binName} --help\` if you need command syntax.`;

  const ioRules = [
    `[Tool Hydration Rules]`,
    `- Primary CLI tool: ${hydration.bin}`,
    `- Input attachments (if any) are provided as local file paths in the message and $BUBAI_INPUT_FILES.`,
    `- Any generated media or output files to return to the user (images, videos, audio, documents) MUST be downloaded or saved directly into $BUBAI_OUTPUT_DIR as top-level files so they are automatically uploaded back to the conversation.`,
    `- Always confirm the generated file exists in $BUBAI_OUTPUT_DIR before replying, and keep your text reply concise.`,
  ].join('\n');

  const skillBlocks: string[] = [];
  for (const skillPath of hydration.skills ?? []) {
    if (!skillPath) continue;
    try {
      const content = fs.readFileSync(skillPath, 'utf8').trim();
      if (content) {
        skillBlocks.push(`[Tool Skill: ${skillPath}]\n${content}`);
      }
    } catch {
      skillBlocks.push(`[Tool Skill Reference] Read and follow: ${skillPath}`);
    }
  }

  return [role, ioRules, ...skillBlocks].filter(Boolean).join('\n\n');
}
