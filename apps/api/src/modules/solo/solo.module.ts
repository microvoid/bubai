import { Module } from '@nestjs/common';
import { ChannelsModule } from '../channels/channels.module.js';
import { SoloController } from './solo.controller.js';
import { SoloScopeGuard } from './solo-scope.guard.js';
import { SoloService } from './solo.service.js';

@Module({
  imports: [ChannelsModule],
  controllers: [SoloController],
  providers: [SoloScopeGuard, SoloService],
})
export class SoloModule {}
