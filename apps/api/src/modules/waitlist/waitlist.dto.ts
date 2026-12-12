import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

export const WAITLIST_TEAM_SIZES = ['1', '2-10', '11-50', '50+'] as const;
export const WAITLIST_PLAN_INTERESTS = ['pro', 'ultra', 'enterprise'] as const;
export const WAITLIST_SOURCES = ['home_hero', 'home_footer', 'settings_quota'] as const;
export const WAITLIST_STATUSES = ['pending', 'invited', 'converted', 'archived'] as const;

export type WaitlistTeamSize = (typeof WAITLIST_TEAM_SIZES)[number];
export type WaitlistPlanInterest = (typeof WAITLIST_PLAN_INTERESTS)[number];
export type WaitlistSource = (typeof WAITLIST_SOURCES)[number];
export type WaitlistStatus = (typeof WAITLIST_STATUSES)[number];

export const CreateWaitlistEntrySchema = z.object({
  email: z.string().trim().min(3).max(254).email(),
  teamSize: z.enum(WAITLIST_TEAM_SIZES).optional(),
  planInterest: z.enum(WAITLIST_PLAN_INTERESTS).optional(),
  note: z.string().trim().max(200).optional(),
  source: z.enum(WAITLIST_SOURCES).optional(),
  website: z.string().max(500).optional(),
});

export const ListWaitlistQuerySchema = z.object({
  status: z.union([z.enum(WAITLIST_STATUSES), z.literal('')]).optional(),
  planInterest: z.union([z.enum(WAITLIST_PLAN_INTERESTS), z.literal('')]).optional(),
  limit: z.string().optional(),
  offset: z.string().optional(),
});

export const UpdateWaitlistStatusSchema = z.object({
  status: z.enum(WAITLIST_STATUSES),
});

export class CreateWaitlistEntryDto extends createZodDto(CreateWaitlistEntrySchema) {}
export class ListWaitlistQueryDto extends createZodDto(ListWaitlistQuerySchema) {}
export class UpdateWaitlistStatusDto extends createZodDto(UpdateWaitlistStatusSchema) {}
