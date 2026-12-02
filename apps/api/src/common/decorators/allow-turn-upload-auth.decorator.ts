import { SetMetadata } from '@nestjs/common';

export const ALLOW_TURN_UPLOAD_AUTH_KEY = 'allowTurnUploadAuth';
export const AllowTurnUploadAuth = () => SetMetadata(ALLOW_TURN_UPLOAD_AUTH_KEY, true);
