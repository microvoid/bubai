import { SetMetadata } from '@nestjs/common';

export const ALLOW_DEFERRED_WORKSPACE_KEY = 'allowDeferredWorkspace';
export const AllowDeferredWorkspace = () => SetMetadata(ALLOW_DEFERRED_WORKSPACE_KEY, true);
