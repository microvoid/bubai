import { Body, Controller, Get, Patch } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../../common/decorators/current-user.decorator.js';
import { NoStore } from '../../common/decorators/no-store.decorator.js';
import {
  ProfilePreferencesResponseDto,
  UpdateProfilePreferencesDto,
} from './dto/profile-preferences.dto.js';
import { ProfilePreferencesService } from './profile-preferences.service.js';

@ApiTags('Profile')
@ApiBearerAuth('bearerAuth')
@NoStore()
@Controller('api/profile/preferences')
export class ProfilePreferencesController {
  constructor(private readonly service: ProfilePreferencesService) {}

  @Get()
  @ApiOperation({ operationId: 'profile_preferences_get', summary: 'Get user preferences' })
  @ApiOkResponse({ type: ProfilePreferencesResponseDto })
  getPreferences(@CurrentUser({ allowFallback: false }) userId: string | null) {
    return this.service.getPreferences(userId);
  }

  @Patch()
  @ApiOperation({ operationId: 'profile_preferences_update', summary: 'Update user preferences' })
  @ApiOkResponse({ type: ProfilePreferencesResponseDto })
  updatePreferences(
    @CurrentUser({ allowFallback: false }) userId: string | null,
    @Body() body: UpdateProfilePreferencesDto,
  ) {
    return this.service.updatePreferences(userId, body);
  }
}
