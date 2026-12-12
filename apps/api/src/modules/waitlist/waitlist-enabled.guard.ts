import {
  CanActivate,
  ExecutionContext,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { AppConfigService } from '../../config/app-config.service.js';

@Injectable()
export class WaitlistEnabledGuard implements CanActivate {
  constructor(@Inject(AppConfigService) private readonly config: AppConfigService) {}

  canActivate(_context: ExecutionContext): boolean {
    if (this.config.waitlistEnabled) {
      return true;
    }
    throw new NotFoundException({
      statusCode: 404,
      code: 'WAITLIST_DISABLED',
      message: 'Waitlist is not enabled on this instance.',
    });
  }
}
