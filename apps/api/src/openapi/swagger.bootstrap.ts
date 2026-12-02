import type { INestApplication } from '@nestjs/common';
import { ModulesContainer } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule, type OpenAPIObject } from '@nestjs/swagger';
import { zodToOpenAPI } from 'nestjs-zod';
import type { ZodTypeAny } from 'zod';
import { AuthService } from '../auth/auth.service.js';
import { ErrorResponseDto } from '../common/dto/error-response.dto.js';

type ZodDtoCtor = (abstract new (...args: never[]) => unknown) & {
  name: string;
  isZodDto?: boolean;
  schema?: ZodTypeAny;
};

type OpenApiSchemaEntry = NonNullable<NonNullable<OpenAPIObject['components']>['schemas']>[string];

export class SwaggerBootstrap {
  static buildDocument(app: INestApplication): OpenAPIObject {
    const config = new DocumentBuilder()
      .setTitle('BubAI API')
      .setDescription('BubAI Group Chat, Agent Orchestration & Bot Gateway API')
      .setVersion('0.1.0')
      .addBearerAuth(
        { type: 'http', scheme: 'bearer', bearerFormat: 'JWT', description: 'User session bearer token' },
        'bearerAuth',
      )
      .addCookieAuth('better-auth.session_token', { type: 'apiKey', in: 'cookie' }, 'cookieAuth')
      .addBearerAuth(
        { type: 'http', scheme: 'bearer', description: 'Bot API key (bot_ / bot-server_ / BUZZ_BOT_TOKEN)' },
        'botBearerAuth',
      )
      .addTag('Health')
      .addTag('Auth')
      .addTag('Bootstrap')
      .addTag('Channels')
      .addTag('Messages')
      .addTag('Threads')
      .addTag('Sidebar Groups')
      .addTag('Agents')
      .addTag('Bot API')
      .addTag('Sessions')
      .addTag('Uploads')
      .addTag('Solo')
      .addTag('Profile')
      .addTag('Reminders')
      .addTag('Push')
      .build();

    const doc = SwaggerModule.createDocument(app, config, {
      extraModels: [ErrorResponseDto],
    });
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

    registerDto(ErrorResponseDto);

    try {
      const container = app.get(ModulesContainer, { strict: false });
      for (const moduleRef of container.values()) {
        for (const controllerWrapper of moduleRef.controllers.values()) {
          const metatype = controllerWrapper.metatype;
          if (!metatype?.prototype) continue;
          const proto = metatype.prototype as Record<string, unknown>;
          for (const key of Object.getOwnPropertyNames(proto)) {
            if (key === 'constructor') continue;
            const paramTypes = Reflect.getMetadata('design:paramtypes', proto, key) as unknown[] | undefined;
            if (Array.isArray(paramTypes)) {
              for (const paramType of paramTypes) {
                registerDto(paramType);
              }
            }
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
      // Ignore container reflection errors
    }
  }

  static async buildFullDocument(app: INestApplication): Promise<OpenAPIObject> {
    const doc = SwaggerBootstrap.buildDocument(app);
    try {
      const authService = app.get(AuthService, { strict: false });
      const api = authService?.auth?.api as { generateOpenAPISchema?: () => Promise<Partial<OpenAPIObject>> } | undefined;
      if (typeof api?.generateOpenAPISchema === 'function') {
        const authDoc = await api.generateOpenAPISchema();
        if (authDoc?.paths) {
          for (const [rawPath, pathItem] of Object.entries(authDoc.paths)) {
            const fullPath = rawPath.startsWith('/api/auth') ? rawPath : `/api/auth${rawPath}`;
            if (!doc.paths[fullPath] && pathItem) {
              doc.paths[fullPath] = pathItem;
            }
          }
        }
        if (authDoc?.components?.schemas) {
          doc.components = doc.components ?? {};
          doc.components.schemas = {
            ...authDoc.components.schemas,
            ...(doc.components.schemas ?? {}),
          };
        }
      }
    } catch {
      // Better Auth OpenAPI plugin optional
    }
    return doc;
  }

  static async setup(app: INestApplication): Promise<OpenAPIObject> {
    const doc = await SwaggerBootstrap.buildFullDocument(app);
    SwaggerModule.setup('api/docs', app, doc, {
      jsonDocumentUrl: 'api/openapi.json',
      swaggerOptions: {
        persistAuthorization: true,
      },
    });
    return doc;
  }
}
