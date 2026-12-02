import { Inject, Injectable, OnModuleDestroy } from '@nestjs/common';
import { DATABASE_HANDLE } from '../common/constants/injection-tokens.js';

export interface DatabaseHandle {
  driver: 'postgres' | 'pglite';
  close: () => Promise<void>;
}

@Injectable()
export class DatabaseLifecycleService implements OnModuleDestroy {
  constructor(
    @Inject(DATABASE_HANDLE) private readonly handle: DatabaseHandle,
  ) {}

  async onModuleDestroy(): Promise<void> {
    await this.handle.close();
  }
}
