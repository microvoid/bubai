import { Body, Controller, Delete, HttpCode, HttpStatus, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../../common/decorators/current-user.decorator.js';
import { OkResponseDto } from '../../common/dto/ok-response.dto.js';
import { RegisterPushDeviceDto, UnregisterPushDeviceDto } from './dto/push.dto.js';
import { PushNotificationService } from './push-notification.service.js';

@ApiTags('Push')
@ApiBearerAuth('bearerAuth')
@Controller('api/push')
export class PushController {
  constructor(private readonly service: PushNotificationService) {}

  @Post('register')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ operationId: 'push_register', summary: 'Register a mobile push device token' })
  @ApiOkResponse({ type: OkResponseDto })
  register(
    @CurrentUser({ allowFallback: false }) userId: string | null,
    @Body() body: RegisterPushDeviceDto,
  ) {
    return this.service.registerDevice(userId, body?.token, body?.platform, body?.locale);
  }

  @Delete('register')
  @ApiOperation({ operationId: 'push_unregister', summary: 'Unregister a mobile push device token' })
  @ApiOkResponse({ type: OkResponseDto })
  unregister(
    @CurrentUser({ allowFallback: false }) userId: string | null,
    @Body() body: UnregisterPushDeviceDto,
  ) {
    return this.service.unregisterDevice(userId, body?.token);
  }
}
