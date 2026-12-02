import { Controller, Get, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentOrg } from '../../common/decorators/current-org.decorator.js';
import { CurrentUser } from '../../common/decorators/current-user.decorator.js';
import { SearchService } from './search.service.js';

@ApiTags('Bootstrap')
@ApiBearerAuth('bearerAuth')
@Controller('api/search')
export class SearchController {
  constructor(private readonly service: SearchService) {}

  @Get()
  @ApiOperation({ operationId: 'search_messages', summary: 'Search messages across accessible channels' })
  @ApiOkResponse({ description: 'Matching messages' })
  search(
    @CurrentUser({ allowFallback: false }) authedUserId: string | null,
    @CurrentOrg() orgId: string | null,
    @Query('q') q?: string,
    @Query('channelId') channelId?: string,
    @Query('userId') queryUserId?: string,
  ) {
    const userId = authedUserId || queryUserId?.trim() || 'u-owner';
    return this.service.search({
      query: q || '',
      channelId,
      userId,
      organizationId: orgId,
    });
  }
}
