import { Injectable } from '@nestjs/common';
import { CronExpressionEngine, type ParsedCron } from '../../../common/cron/cron-expression.util.js';

export type { ParsedCron } from '../../../common/cron/cron-expression.util.js';

@Injectable()
export class CronSchedulePolicy {
  static parseCronExpression(expr: string): ParsedCron {
    return CronExpressionEngine.parseCronExpression(expr);
  }

  static assertValidTimeZone(tz: string): string {
    return CronExpressionEngine.assertValidTimeZone(tz);
  }

  static nextCronDate(expr: string, timezone = 'Asia/Shanghai', after = new Date()): Date {
    return CronExpressionEngine.nextCronDate(expr, timezone, after);
  }
}
