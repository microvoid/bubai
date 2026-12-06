import { Module } from '@nestjs/common';
import { ScheduleModule } from '@nestjs/schedule';
import { AppConfigModule } from './config/config.module.js';
import { DashboardModule } from './dashboard/dashboard.module.js';
import { DatabaseModule } from './database/database.module.js';
import { ProvidersModule } from './providers/providers.module.js';
import { DashboardUiController } from './ui/dashboard-ui.controller.js';

@Module({
  imports: [
    ScheduleModule.forRoot(),
    AppConfigModule,
    DatabaseModule,
    ProvidersModule,
    DashboardModule,
  ],
  controllers: [DashboardUiController],
})
export class AppModule {}
