import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  PayloadTooLargeException,
  type ArgumentsHost,
} from '@nestjs/common';
import { ZodError } from 'zod';
import { ZodValidationException } from 'nestjs-zod';
import { describe, expect, it, vi } from 'vitest';
import { GlobalHttpExceptionFilter } from './http-exception.filter.js';

function createHttpHost(headers: Record<string, string> = {}) {
  let statusCode: number | null = null;
  let jsonBody: unknown = null;

  const res = {
    headersSent: false,
    status(code: number) {
      statusCode = code;
      return this;
    },
    json(body: unknown) {
      jsonBody = body;
      return this;
    },
  };

  const host = {
    switchToHttp: () => ({
      getRequest: () => ({ headers }),
      getResponse: () => res,
    }),
  } as unknown as ArgumentsHost;

  return {
    host,
    getResult: () => ({ statusCode, body: jsonBody }),
  };
}

describe('GlobalHttpExceptionFilter', () => {
  const filter = new GlobalHttpExceptionFilter();

  it('translates explicit error codes using Accept-Language and prefers X-Bubai-Locale', () => {
    const zhCtx = createHttpHost({ 'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8' });
    filter.catch(new BadRequestException({ code: 'PUSH_INVALID_DEVICE' }), zhCtx.host);
    expect(zhCtx.getResult()).toEqual({
      statusCode: 400,
      body: {
        error: '推送设备注册信息无效。',
        code: 'PUSH_INVALID_DEVICE',
      },
    });

    const jaCtx = createHttpHost({
      'accept-language': 'zh-CN,zh;q=0.9',
      'x-bubai-locale': 'ja',
    });
    filter.catch(new BadRequestException({ code: 'PUSH_INVALID_DEVICE' }), jaCtx.host);
    expect(jaCtx.getResult()).toEqual({
      statusCode: 400,
      body: {
        error: 'プッシュ通知のデバイス登録情報が無効です。',
        code: 'PUSH_INVALID_DEVICE',
      },
    });
  });

  it('falls back to English and translates generic HTTP, Zod, and unexpected errors', () => {
    const enCtx = createHttpHost();
    filter.catch(new BadRequestException({ code: 'PUSH_INVALID_DEVICE' }), enCtx.host);
    expect(enCtx.getResult()).toEqual({
      statusCode: 400,
      body: {
        error: 'Invalid push notification device registration.',
        code: 'PUSH_INVALID_DEVICE',
      },
    });

    const ruNotFoundCtx = createHttpHost({ 'x-bubai-locale': 'ru' });
    filter.catch(new NotFoundException(), ruNotFoundCtx.host);
    expect(ruNotFoundCtx.getResult()).toEqual({
      statusCode: 404,
      body: {
        error: 'Запрошенный ресурс не найден.',
        code: 'NOT_FOUND',
      },
    });

    const zodCtx = createHttpHost({ 'accept-language': 'zh-CN' });
    filter.catch(new ZodValidationException(new ZodError([])), zodCtx.host);
    expect(zodCtx.getResult()).toEqual({
      statusCode: 400,
      body: {
        error: '请检查输入内容后重试。',
        code: 'VALIDATION_FAILED',
      },
    });

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const errCtx = createHttpHost({ 'x-bubai-locale': 'ja' });
      filter.catch(new Error('boom'), errCtx.host);
      expect(errCtx.getResult()).toEqual({
        statusCode: 500,
        body: {
          error: 'サーバーエラーが発生しました。しばらくしてからもう一度お試しください。',
          code: 'INTERNAL_SERVER_ERROR',
        },
      });
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('localizes 413 PayloadTooLargeException and strips untranslated fallback message when code is present', () => {
    const zhPayloadCtx = createHttpHost({ 'x-bubai-locale': 'zh-CN' });
    filter.catch(new PayloadTooLargeException(), zhPayloadCtx.host);
    expect(zhPayloadCtx.getResult()).toEqual({
      statusCode: 413,
      body: {
        error: '请求内容超出允许的最大大小。',
        code: 'PAYLOAD_TOO_LARGE',
      },
    });

    const deDeleteCtx = createHttpHost({ 'x-bubai-locale': 'de' });
    filter.catch(
      new ForbiddenException({
        code: 'MESSAGE_DELETE_FORBIDDEN',
        message: 'Only the bot owner, channel creator, or workspace admin can delete this message',
      }),
      deDeleteCtx.host,
    );
    expect(deDeleteCtx.getResult()).toEqual({
      statusCode: 403,
      body: {
        error:
          'Nur der Bot-Eigentümer, der Kanal-Ersteller oder ein Arbeitsbereich-Administrator kann diese Nachricht löschen.',
        code: 'MESSAGE_DELETE_FORBIDDEN',
      },
    });
  });
});
