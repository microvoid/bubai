import { Global, Module } from '@nestjs/common';
import { TelemetryConfigService } from './telemetry-config.service.js';

@Global()
@Module({
  providers: [TelemetryConfigService],
  exports: [TelemetryConfigService],
})
export class TelemetryConfigModule {}
