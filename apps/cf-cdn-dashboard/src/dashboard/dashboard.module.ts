import { Module } from '@nestjs/common';
import { ProvidersModule } from '../providers/providers.module.js';
import { DashboardController } from './controllers/dashboard.controller.js';
import { DashboardAuthGuard } from './guards/dashboard-auth.guard.js';
import { DashboardScheduler } from './schedulers/dashboard.scheduler.js';
import { DashboardService } from './services/dashboard.service.js';
import { VerifyService } from './services/verify.service.js';

@Module({
  imports: [ProvidersModule],
  controllers: [DashboardController],
  providers: [DashboardService, VerifyService, DashboardScheduler, DashboardAuthGuard],
  exports: [DashboardService, VerifyService],
})
export class DashboardModule {}
