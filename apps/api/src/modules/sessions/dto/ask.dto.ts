import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

const AnswerAskSchema = z.object({
  askId: z.string().optional(),
  larkAppId: z.string().optional(),
  selections: z.array(z.array(z.string())).optional(),
  by: z.string().optional(),
});

export class AnswerAskDto extends createZodDto(AnswerAskSchema) {}
