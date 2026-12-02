import { Injectable, type ArgumentMetadata } from '@nestjs/common';
import { ZodValidationPipe } from 'nestjs-zod';

@Injectable()
export class AppZodValidationPipe extends ZodValidationPipe {
  override transform(value: unknown, metadata: ArgumentMetadata) {
    if (metadata.type === 'body' && value === undefined) {
      return super.transform({}, metadata);
    }
    return super.transform(value, metadata);
  }
}
