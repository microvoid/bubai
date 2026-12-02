import { Global, Module } from '@nestjs/common';
import { AUTH_DDL } from '@bubai/auth';
import { openChatDatabase } from '@buzz-botmux/db';
import {
  DATABASE_DRIVER,
  DATABASE_HANDLE,
  DRIZZLE_DB,
  PRISMA_CLIENT,
} from '../common/constants/injection-tokens.js';
import { AppConfigService } from '../config/app-config.service.js';
import { DatabaseLifecycleService } from './database-lifecycle.service.js';

@Global()
@Module({
  providers: [
    {
      provide: DATABASE_HANDLE,
      inject: [AppConfigService],
      useFactory: async (config: AppConfigService) => {
        return openChatDatabase({
          beforeDdl: AUTH_DDL,
          databaseUrl: config.databaseUrl,
          dataDir: config.dataDir,
          enableMetrics: config.dbMetricsEnabled,
        });
      },
    },
    {
      provide: DRIZZLE_DB,
      inject: [DATABASE_HANDLE],
      useFactory: (handle: Awaited<ReturnType<typeof openChatDatabase>>) => handle.db,
    },
    {
      provide: PRISMA_CLIENT,
      inject: [DATABASE_HANDLE],
      useFactory: (handle: Awaited<ReturnType<typeof openChatDatabase>>) => handle.prisma,
    },
    {
      provide: DATABASE_DRIVER,
      inject: [DATABASE_HANDLE],
      useFactory: (handle: Awaited<ReturnType<typeof openChatDatabase>>) => handle.driver,
    },
    DatabaseLifecycleService,
  ],
  exports: [DRIZZLE_DB, PRISMA_CLIENT, DATABASE_DRIVER],
})
export class DatabaseModule {}
