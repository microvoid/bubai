import { Module } from '@nestjs/common';
import { DiagnosticsController } from './diagnostics/diagnostics.controller.js';
import { HealthController } from './health/health.controller.js';
import { PosthogController } from './posthog/posthog.controller.js';
import { PosthogPayloadDecoder } from './posthog/posthog-payload.decoder.js';
import { SentryAuthGuard } from './sentry/sentry-auth.guard.js';
import { SentryController } from './sentry/sentry.controller.js';
import { SourcemapsController } from './sourcemaps/sourcemaps.controller.js';

@Module({
  controllers: [
    SentryController,
    PosthogController,
    DiagnosticsController,
    SourcemapsController,
    HealthController,
  ],
  providers: [SentryAuthGuard, PosthogPayloadDecoder],
})
export class TelemetryIngestModule {}
