import { Global, Module } from '@nestjs/common';
import { AUTH_DDL } from '@bubai/auth';
import { openChatDatabase } from '@bubai/db';
import {
  DATABASE_DRIVER,
  DATABASE_HANDLE,
  PRISMA_CLIENT,
} from '../common/constants/injection-tokens.js';
import { AppConfigService } from '../config/app-config.service.js';
import { ServerLoggerService } from '../logging/server-logger.service.js';
import { DatabaseLifecycleService } from './database-lifecycle.service.js';

@Global()
@Module({
  providers: [
    {
      provide: DATABASE_HANDLE,
      inject: [AppConfigService, { token: ServerLoggerService, optional: true }],
      useFactory: async (
        config: AppConfigService,
        serverLogger?: ServerLoggerService,
      ) => {
        return openChatDatabase({
          beforeDdl: AUTH_DDL,
          databaseUrl: config.databaseUrl,
          dataDir: config.dataDir,
          enableMetrics: config.dbMetricsEnabled,
          slowQueryThresholdMs: config.slowQueryMs,
          onSlowQuery: serverLogger
            ? (info) => {
                serverLogger.logSlowQuery(info);
              }
            : undefined,
        });
      },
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
  exports: [PRISMA_CLIENT, DATABASE_DRIVER],
})
export class DatabaseModule {}
