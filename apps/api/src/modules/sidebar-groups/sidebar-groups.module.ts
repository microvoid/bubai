import { Module } from '@nestjs/common';
import { SidebarGroupsController } from './sidebar-groups.controller.js';
import { SidebarGroupsService } from './sidebar-groups.service.js';

@Module({
  controllers: [SidebarGroupsController],
  providers: [SidebarGroupsService],
  exports: [SidebarGroupsService],
})
export class SidebarGroupsModule {}
