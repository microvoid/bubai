import type { INestApplication } from '@nestjs/common';
import { ModulesContainer } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule, type OpenAPIObject } from '@nestjs/swagger';
import { zodToOpenAPI } from 'nestjs-zod';
import type { ZodTypeAny } from 'zod';

type ZodDtoCtor = (abstract new (...args: never[]) => unknown) & {
  name: string;
  isZodDto?: boolean;
  schema?: ZodTypeAny;
};

type OpenApiSchemaEntry = NonNullable<NonNullable<OpenAPIObject['components']>['schemas']>[string];

export class SwaggerBootstrap {
  static buildDocument(app: INestApplication): OpenAPIObject {
    const config = new DocumentBuilder()
      .setTitle('BubAI CF CDN Dashboard API')
      .setDescription(
        'Self-hosted Dual-CDN Observability, Global Probing & Protocol Verification API (NestJS + Prisma/D1 + OpenAPI)',
      )
      .setVersion('0.1.0')
      .addBearerAuth({ type: 'http', scheme: 'bearer', description: 'DASHBOARD_TOKEN' }, 'bearerAuth')
      .addTag('Dashboard')
      .build();

    const doc = SwaggerModule.createDocument(app, config);
    SwaggerBootstrap.enrichZodDtoSchemas(app, doc);
    return doc;
  }

  static enrichZodDtoSchemas(app: INestApplication, doc: OpenAPIObject): void {
    const schemas = (doc.components = doc.components ?? {}).schemas ?? {};
    doc.components.schemas = schemas;

    const registerDto = (candidate: unknown) => {
      if (typeof candidate !== 'function') return;
      const dto = candidate as ZodDtoCtor;
      if (dto.isZodDto && dto.schema && dto.name) {
        schemas[dto.name] = zodToOpenAPI(dto.schema) as OpenApiSchemaEntry;
      }
    };

    try {
      const container = app.get(ModulesContainer, { strict: false });
      for (const moduleRef of container.values()) {
        for (const controllerWrapper of moduleRef.controllers.values()) {
          const metatype = controllerWrapper.metatype;
          if (!metatype?.prototype) continue;
          const proto = metatype.prototype as Record<string, unknown>;
          for (const key of Object.getOwnPropertyNames(proto)) {
            if (key === 'constructor') continue;
            const handler = proto[key];
            if (typeof handler === 'function') {
              const responses = Reflect.getMetadata('swagger/apiResponse', handler) as
                | Record<string, { type?: unknown }>
                | undefined;
              if (responses) {
                for (const resp of Object.values(responses)) {
                  registerDto(resp?.type);
                }
              }
            }
          }
        }
      }
    } catch {
      // ignore reflection errors
    }
  }
}
