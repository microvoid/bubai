import { SetMetadata } from '@nestjs/common';

export const NO_STORE_CACHE_KEY = 'noStoreCache';
export const NoStore = () => SetMetadata(NO_STORE_CACHE_KEY, true);
