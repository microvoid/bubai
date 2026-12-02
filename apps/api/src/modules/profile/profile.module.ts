import { Module } from '@nestjs/common';
import { ProfileStatusController } from './profile-status.controller.js';
import { ProfileStatusService } from './profile-status.service.js';

@Module({
  controllers: [ProfileStatusController],
  providers: [ProfileStatusService],
  exports: [ProfileStatusService],
})
export class ProfileModule {}
