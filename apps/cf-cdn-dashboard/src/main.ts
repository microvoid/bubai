import 'reflect-metadata';
import 'dotenv/config';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { SwaggerModule } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { AppModule } from './app.module.js';
import { AppConfigService } from './config/app-config.service.js';
import { SwaggerBootstrap } from './openapi/swagger.bootstrap.js';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create(AppModule);
  const config = app.get(AppConfigService);
  const logger = new Logger('Bootstrap');

  const doc = SwaggerBootstrap.buildDocument(app);
  SwaggerModule.setup('api/docs', app, doc);
  app.getHttpAdapter().get('/api/openapi.json', (_req: Request, res: Response) => {
    res.json(doc);
  });

  await app.listen(config.port);
  logger.log(`CF CDN Dashboard listening on http://localhost:${config.port}`);
  logger.log(`OpenAPI Swagger UI: http://localhost:${config.port}/api/docs`);
}

void bootstrap();
