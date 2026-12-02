import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

export const OpenDmSchema = z.object({
  userId: z.string().optional(),
  targetId: z.string().optional(),
  targetRole: z.enum(['human', 'agent']).optional(),
});

export const AddDmMembersSchema = z.object({
  participantKeys: z.array(z.string()).optional(),
  history: z.enum(['ask', 'include', 'start-new']).optional(),
});

export const AddChannelMemberSchema = z.object({
  userId: z.string().optional(),
  agentId: z.string().optional(),
  autoReply: z.boolean().optional(),
});

export const RemoveChannelMemberSchema = z.object({
  userId: z.string().optional(),
  agentId: z.string().optional(),
});

export class OpenDmDto extends createZodDto(OpenDmSchema) {}
export class AddDmMembersDto extends createZodDto(AddDmMembersSchema) {}
export class AddChannelMemberDto extends createZodDto(AddChannelMemberSchema) {}
export class RemoveChannelMemberDto extends createZodDto(RemoveChannelMemberSchema) {}
