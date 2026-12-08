import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module.js';
import { TelemetryConfigService } from './config/telemetry-config.service.js';
import { configureTelemetryApp } from './http/setup-telemetry-app.js';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    bodyParser: false,
    logger: ['error', 'warn'],
  });

  configureTelemetryApp(app);
  app.enableShutdownHooks();

  const config = app.get(TelemetryConfigService);
  await app.listen(config.port, config.bindHost);

  console.error(
    `[Telemetry] BubAI telemetry gateway listening on http://${config.bindHost}:${config.port} (env=${config.telemetryEnv}, sink=${config.sinkMode}, storage=${config.r2.mode})`,
  );
  if (config.previewDemoDir) {
    console.error(
      `[Telemetry] Preview Chrome E2E harness served at /demo/ from ${config.previewDemoDir} (.map files strictly blocked with 404)`,
    );
  }
}

void bootstrap().catch((err) => {
  console.error('[Telemetry] Fatal bootstrap error:', err);
  process.exit(1);
});
