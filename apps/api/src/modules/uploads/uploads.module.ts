import { Module } from '@nestjs/common';
import { ChannelsModule } from '../channels/channels.module.js';
import { TurnUploadAuthGuard } from './guards/turn-upload-auth.guard.js';
import { UploadAccessPolicy } from './policies/upload-access.policy.js';
import { UploadsService } from './services/uploads.service.js';
import { UploadsController } from './uploads.controller.js';

@Module({
  imports: [ChannelsModule],
  controllers: [UploadsController],
  providers: [TurnUploadAuthGuard, UploadAccessPolicy, UploadsService],
  exports: [UploadsService],
})
export class UploadsModule {}
