import { Controller, Get, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentOrg } from '../../common/decorators/current-org.decorator.js';
import { CurrentUser } from '../../common/decorators/current-user.decorator.js';
import { NoStore } from '../../common/decorators/no-store.decorator.js';
import { BootstrapService } from './bootstrap.service.js';

@ApiTags('Bootstrap')
@ApiBearerAuth('bearerAuth')
@NoStore()
@Controller('api')
export class BootstrapController {
  constructor(private readonly service: BootstrapService) {}

  @Get('startup')
  @ApiOperation({ operationId: 'bootstrap_startup', summary: 'Fast session & active channel check' })
  @ApiOkResponse({ description: 'Startup session and channel snapshot' })
  getStartup(
    @CurrentUser({ allowFallback: false }) authedUserId: string | null,
    @CurrentOrg() orgId: string | null,
    @Query('userId') queryUserId?: string,
    @Query('channelId') channelId?: string,
  ) {
    const userId = authedUserId || queryUserId?.trim() || 'u-owner';
    return this.service.getStartup(userId, orgId, channelId);
  }

  @Get('bootstrap')
  @ApiOperation({ operationId: 'bootstrap_workspace', summary: 'Load full workspace bootstrap payload' })
  @ApiOkResponse({ description: 'Full workspace bootstrap payload' })
  getBootstrap(
    @CurrentUser({ allowFallback: false }) authedUserId: string | null,
    @CurrentOrg() orgId: string | null,
    @Query('userId') queryUserId?: string,
  ) {
    const userId = authedUserId || queryUserId?.trim() || 'u-owner';
    return this.service.getBootstrap({
      userId,
      authenticated: Boolean(authedUserId),
      organizationId: orgId,
    });
  }

  @Get('channel-directory')
  @ApiOperation({ operationId: 'bootstrap_channel_directory', summary: 'List browsable channels in community' })
  @ApiOkResponse({ description: 'Channel directory entries' })
  getChannelDirectory(
    @CurrentUser({ allowFallback: false }) authedUserId: string | null,
    @CurrentOrg() orgId: string | null,
    @Query('userId') queryUserId?: string,
  ) {
    const userId = authedUserId || queryUserId?.trim() || 'u-owner';
    return this.service.getChannelDirectory(userId, orgId);
  }
}
