import { Module } from '@nestjs/common';
import { ProfilePreferencesController } from './profile-preferences.controller.js';
import { ProfilePreferencesService } from './profile-preferences.service.js';
import { ProfileStatusController } from './profile-status.controller.js';
import { ProfileStatusService } from './profile-status.service.js';

@Module({
  controllers: [ProfileStatusController, ProfilePreferencesController],
  providers: [ProfileStatusService, ProfilePreferencesService],
  exports: [ProfileStatusService, ProfilePreferencesService],
})
export class ProfileModule {}
