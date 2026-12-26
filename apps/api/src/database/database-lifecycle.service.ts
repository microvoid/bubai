import { Inject, Injectable, OnApplicationShutdown } from '@nestjs/common';
import { DATABASE_HANDLE } from '../common/constants/injection-tokens.js';

export interface DatabaseHandle {
  driver: 'postgres' | 'pglite';
  close: () => Promise<void>;
}

@Injectable()
export class DatabaseLifecycleService implements OnApplicationShutdown {
  private closed = false;

  constructor(
    @Inject(DATABASE_HANDLE) private readonly handle: DatabaseHandle,
  ) {}

  async onApplicationShutdown(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.handle.close();
  }
}
