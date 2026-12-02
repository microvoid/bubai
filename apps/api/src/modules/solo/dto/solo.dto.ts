import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

export const CreateSoloWorkspaceSchema = z.object({
  id: z.string(),
  name: z.string(),
  organizationId: z.string().optional(),
});

export const CreateSoloChatSchema = z.object({
  id: z.string(),
  organizationId: z.string().optional(),
  workspaceId: z.string().nullable().optional(),
  agentId: z.string(),
  content: z.string(),
  attachments: z.array(z.object({ id: z.string() }).passthrough()).optional(),
});

export const SoloOverviewResponseSchema = z.object({
  workspaces: z.array(z.object({ id: z.string(), name: z.string() })),
  agents: z.array(z.object({ id: z.string(), name: z.string() })),
});

export const SoloWorkspaceResponseSchema = z.object({
  workspace: z.object({ id: z.string(), name: z.string() }),
});

export const SoloChatResponseSchema = z.object({
  channel: z.record(z.unknown()),
});

export class CreateSoloWorkspaceDto extends createZodDto(CreateSoloWorkspaceSchema) {}
export class CreateSoloChatDto extends createZodDto(CreateSoloChatSchema) {}
export class SoloOverviewResponseDto extends createZodDto(SoloOverviewResponseSchema) {}
export class SoloWorkspaceResponseDto extends createZodDto(SoloWorkspaceResponseSchema) {}
export class SoloChatResponseDto extends createZodDto(SoloChatResponseSchema) {}
