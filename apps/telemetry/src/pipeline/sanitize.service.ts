import { Injectable } from '@nestjs/common';
import {
  type PosthogEventLike,
  type SanitizeOptions,
  type SentryEventLike,
  sanitizePath,
  sanitizePosthogEvent,
  sanitizeRecord,
  sanitizeSentryEvent,
  sanitizeString,
  sanitizeUrl,
} from '@bubai/telemetry';

@Injectable()
export class SanitizeService {
  sanitizeSentryEvent<T extends SentryEventLike>(event: T, options?: SanitizeOptions): T {
    return sanitizeSentryEvent(event, options);
  }

  sanitizePosthogEvent<T extends PosthogEventLike>(event: T, options?: SanitizeOptions): T {
    return sanitizePosthogEvent(event, options);
  }

  sanitizeRecord<T extends Record<string, unknown>>(
    record: T,
    options?: SanitizeOptions,
  ): Record<string, unknown> {
    return sanitizeRecord(record, options);
  }

  sanitizeString(input: string, maxLength?: number): string {
    return sanitizeString(input, maxLength);
  }

  sanitizeUrl(input: string): string {
    return sanitizeUrl(input);
  }

  sanitizePath(input: string): string {
    return sanitizePath(input);
  }
}
