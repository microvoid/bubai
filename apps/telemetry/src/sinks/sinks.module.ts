import { Global, Module } from '@nestjs/common';
import { TelemetryConfigService } from '../config/telemetry-config.service.js';
import { ConsoleSink } from './console.sink.js';
import { GcpApiSink } from './gcp-api.sink.js';
import { GcpStdoutSink } from './gcp-stdout.sink.js';
import { TELEMETRY_SINK, type TelemetrySink } from './sink.interface.js';

@Global()
@Module({
  providers: [
    {
      provide: TELEMETRY_SINK,
      inject: [TelemetryConfigService],
      useFactory: (config: TelemetryConfigService): TelemetrySink => {
        switch (config.sinkMode) {
          case 'gcp-api':
            return new GcpApiSink(config);
          case 'console':
            return new ConsoleSink();
          case 'gcp-stdout':
          default:
            return new GcpStdoutSink();
        }
      },
    },
  ],
  exports: [TELEMETRY_SINK],
})
export class TelemetrySinksModule {}
