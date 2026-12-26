import { Controller, Get, Query, ServiceUnavailableException } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Public } from '../../common/decorators/public.decorator.js';
import {
  HealthResponseDto,
  HealthzResponseDto,
  InstanceQueryDto,
  InstanceResponseDto,
} from './dto/health-response.dto.js';
import { HealthService } from './health.service.js';

@ApiTags('Health')
@Public()
@Controller()
export class HealthController {
  constructor(private readonly healthService: HealthService) {}

  @Get('healthz')
  @ApiOperation({ operationId: 'health_liveness', summary: 'Liveness probe' })
  @ApiOkResponse({ type: HealthzResponseDto })
  getHealthz() {
    if (this.healthService.isShuttingDown()) {
      throw new ServiceUnavailableException({ ok: false, shuttingDown: true });
    }
    return this.healthService.getHealthz();
  }

  @Get('health')
  @ApiOperation({ operationId: 'health_status', summary: 'Detailed server & adapter health' })
  @ApiOkResponse({ type: HealthResponseDto })
  getHealth() {
    return this.healthService.getHealth();
  }

  @Get('api/instance')
  @ApiOperation({ operationId: 'health_instance', summary: 'Instance metadata & capabilities' })
  @ApiOkResponse({ type: InstanceResponseDto })
  getInstance(@Query() query: InstanceQueryDto) {
    return this.healthService.getInstance(query.authOnly === '1');
  }
}
