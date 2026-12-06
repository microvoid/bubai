import { Controller, Get, Inject, Post, Query, UseGuards } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import { GlobalpingService } from '../../providers/globalping.service.js';
import { TencentCatService } from '../../providers/tencent-cat.service.js';
import { TencentCdnService } from '../../providers/tencent-cdn.service.js';
import {
  HealthResponseDto,
  OverviewResponseDto,
  ProbesQuerySchema,
  ProbesResponseDto,
  RangeQuerySchema,
  TriggerActionResponseDto,
  VerifyResponseDto,
} from '../dto/dashboard.dto.js';
import { DashboardAuthGuard } from '../guards/dashboard-auth.guard.js';
import { DashboardService } from '../services/dashboard.service.js';
import { VerifyService } from '../services/verify.service.js';

@ApiTags('Dashboard')
@Controller('api')
export class DashboardController {
  constructor(
    @Inject(DashboardService) private readonly dashboard: DashboardService,
    @Inject(VerifyService) private readonly verify: VerifyService,
    @Inject(GlobalpingService) private readonly globalping: GlobalpingService,
    @Inject(TencentCatService) private readonly tencentCat: TencentCatService,
    @Inject(TencentCdnService) private readonly tencentCdn: TencentCdnService,
  ) {}

  @Get('healthz')
  @ApiOperation({ operationId: 'health_check', summary: 'Health & integration status' })
  @ApiOkResponse({ type: HealthResponseDto })
  health() {
    return this.dashboard.getHealth();
  }

  @Get('overview')
  @UseGuards(DashboardAuthGuard)
  @ApiBearerAuth('bearerAuth')
  @ApiOperation({
    operationId: 'dashboard_overview',
    summary: 'Merged China (Tencent CDN) + Overseas (CF Analytics Engine) overview metrics',
  })
  @ApiQuery({ name: 'range', required: false, enum: ['24h', '7d', '30d'] })
  @ApiOkResponse({ type: OverviewResponseDto })
  overview(@Query('range') rawRange?: string) {
    const { range } = RangeQuerySchema.parse({ range: rawRange });
    return this.dashboard.getOverview(range);
  }

  @Get('probes')
  @UseGuards(DashboardAuthGuard)
  @ApiBearerAuth('bearerAuth')
  @ApiOperation({
    operationId: 'dashboard_probes',
    summary: 'Global & China ISP latency probe samples',
  })
  @ApiQuery({ name: 'range', required: false, enum: ['24h', '7d'] })
  @ApiQuery({ name: 'scope', required: false, enum: ['all', 'cn', 'overseas'] })
  @ApiOkResponse({ type: ProbesResponseDto })
  probes(@Query('range') rawRange?: string, @Query('scope') rawScope?: string) {
    const { range, scope } = ProbesQuerySchema.parse({ range: rawRange, scope: rawScope });
    return this.dashboard.getProbes(range, scope);
  }

  @Post('verify')
  @UseGuards(DashboardAuthGuard)
  @ApiBearerAuth('bearerAuth')
  @ApiOperation({
    operationId: 'dashboard_verify',
    summary: 'Run 6-point CDN signing, Range 206, and CORS verification',
  })
  @ApiOkResponse({ type: VerifyResponseDto })
  runVerify() {
    return this.verify.runVerification();
  }

  @Post('probe-now')
  @UseGuards(DashboardAuthGuard)
  @ApiBearerAuth('bearerAuth')
  @ApiOperation({
    operationId: 'dashboard_probe_now',
    summary: 'Trigger an immediate Globalping + Tencent CAT synthetic probe',
  })
  @ApiOkResponse({ type: TriggerActionResponseDto })
  async probeNow() {
    const [gp, cat] = await Promise.all([
      this.globalping.runProbeNow(),
      this.tencentCat.syncProbes(),
    ]);
    const total = gp.inserted + cat.inserted;
    return {
      ok: total > 0 || (!gp.error && cat.configured === false),
      inserted: total,
      detail: gp.error
        ? `Globalping: ${gp.error}; Tencent CAT: ${cat.inserted} 条`
        : `已采集 Globalping ${gp.inserted} 个节点，腾讯云 CAT ${cat.inserted} 条`,
    };
  }

  @Post('sync-tencent')
  @UseGuards(DashboardAuthGuard)
  @ApiBearerAuth('bearerAuth')
  @ApiOperation({
    operationId: 'dashboard_sync_tencent',
    summary: 'Sync recent Tencent Cloud CDN hourly traffic metrics',
  })
  @ApiOkResponse({ type: TriggerActionResponseDto })
  async syncTencent() {
    const res = await this.tencentCdn.syncRecentHours(24);
    return {
      ok: res.configured,
      inserted: res.synced,
      detail: res.configured
        ? `已同步腾讯云 CDN 最近 ${res.synced} 小时数据`
        : '未配置 TENCENT_SECRET_ID / TENCENT_SECRET_KEY',
    };
  }
}
