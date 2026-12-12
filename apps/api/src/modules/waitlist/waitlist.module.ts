import { Module } from '@nestjs/common';
import { WaitlistController } from './waitlist.controller.js';
import { WaitlistEnabledGuard } from './waitlist-enabled.guard.js';
import { WaitlistService } from './waitlist.service.js';

@Module({
  controllers: [WaitlistController],
  providers: [WaitlistService, WaitlistEnabledGuard],
  exports: [WaitlistService],
})
export class WaitlistModule {}
