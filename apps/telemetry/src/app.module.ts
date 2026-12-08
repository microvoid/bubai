import { Module } from '@nestjs/common';
import { TelemetryConfigModule } from './config/config.module.js';
import { TelemetryIngestModule } from './ingest/ingest.module.js';
import { TelemetryPipelineModule } from './pipeline/pipeline.module.js';
import { TelemetrySinksModule } from './sinks/sinks.module.js';
import { TelemetryStorageModule } from './storage/storage.module.js';

@Module({
  imports: [
    TelemetryConfigModule,
    TelemetryStorageModule,
    TelemetrySinksModule,
    TelemetryPipelineModule,
    TelemetryIngestModule,
  ],
})
export class AppModule {}
