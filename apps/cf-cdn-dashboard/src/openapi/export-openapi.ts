import 'reflect-metadata';
import fs from 'node:fs';
import path from 'node:path';
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../app.module.js';
import { SwaggerBootstrap } from './swagger.bootstrap.js';

async function exportOpenApi(): Promise<void> {
  process.env.SCHEDULER_ENABLED = 'false';
  process.env.SQLITE_PATH = ':memory:';
  const app = await NestFactory.create(AppModule, { logger: ['error'] });
  await app.init();
  const doc = SwaggerBootstrap.buildDocument(app);
  const outPath = path.resolve(import.meta.dirname, '../../openapi.json');
  fs.writeFileSync(outPath, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
  console.log(`[openapi:export] Wrote ${Object.keys(doc.paths).length} paths to ${outPath}`);
  await app.close();
}

void exportOpenApi().catch((err) => {
  console.error('[openapi:export] Failed:', err);
  process.exit(1);
});
