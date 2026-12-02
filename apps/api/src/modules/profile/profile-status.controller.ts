import { Body, Controller, Delete, Get, Put } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../../common/decorators/current-user.decorator.js';
import { NoStore } from '../../common/decorators/no-store.decorator.js';
import {
  ProfileStatusResponseDto,
  UpdateProfileStatusDto,
} from './dto/profile-status.dto.js';
import { ProfileStatusService } from './profile-status.service.js';

@ApiTags('Profile')
@ApiBearerAuth('bearerAuth')
@NoStore()
@Controller('api/profile/status')
export class ProfileStatusController {
  constructor(private readonly service: ProfileStatusService) {}

  @Get()
  @ApiOperation({ operationId: 'profile_status_get', summary: 'Get active profile status' })
  @ApiOkResponse({ type: ProfileStatusResponseDto })
  getStatus(@CurrentUser({ allowFallback: false }) userId: string | null) {
    return this.service.getStatus(userId);
  }

  @Put()
  @ApiOperation({ operationId: 'profile_status_set', summary: 'Set profile status' })
  @ApiOkResponse({ type: ProfileStatusResponseDto })
  putStatus(
    @CurrentUser({ allowFallback: false }) userId: string | null,
    @Body() body: UpdateProfileStatusDto,
  ) {
    return this.service.putStatus(userId, body);
  }

  @Delete()
  @ApiOperation({ operationId: 'profile_status_clear', summary: 'Clear profile status' })
  @ApiOkResponse({ type: ProfileStatusResponseDto })
  deleteStatus(@CurrentUser({ allowFallback: false }) userId: string | null) {
    return this.service.deleteStatus(userId);
  }
}
