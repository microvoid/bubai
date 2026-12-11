import { BadRequestException, Controller, Get, Inject, Post, Query, UseGuards } from '@nestjs/common';
import {
  ApiBadRequestResponse,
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
  ProbeNodeHistoryResponseDto,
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
    summary: 'Global & China ISP latency probe samples with arbitrary time-range analytics',
  })
  @ApiQuery({ name: 'range', required: false, enum: ['6h', '24h', '7d', '30d', 'custom'] })
  @ApiQuery({ name: 'scope', required: false, enum: ['all', 'cn', 'overseas'] })
  @ApiQuery({
    name: 'from',
    required: false,
    type: String,
    description: 'Start timestamp (Unix ms integer or ISO-8601 string)',
  })
  @ApiQuery({
    name: 'to',
    required: false,
    type: String,
    description: 'End timestamp (Unix ms integer or ISO-8601 string)',
  })
  @ApiQuery({ name: 'bucket', required: false, enum: ['auto', '15m', '30m', '1h', '3h', '6h', '1d'] })
  @ApiOkResponse({ type: ProbesResponseDto })
  @ApiBadRequestResponse({ description: 'Invalid time window or query parameters' })
  probes(
    @Query('range') range?: string,
    @Query('scope') scope?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('bucket') bucket?: string,
  ) {
    return this.dashboard.getProbes({ range, scope, from, to, bucket });
  }

  @Get('probes/node-history')
  @UseGuards(DashboardAuthGuard)
  @ApiBearerAuth('bearerAuth')
  @ApiOperation({
    operationId: 'dashboard_probe_node_history',
    summary: 'Time-range latency history and aggregated stats for a single probe node',
  })
  @ApiQuery({ name: 'region', required: true, type: String })
  @ApiQuery({ name: 'city', required: true, type: String })
  @ApiQuery({ name: 'isp', required: false, type: String })
  @ApiQuery({ name: 'provider', required: false, type: String })
  @ApiQuery({ name: 'range', required: false, enum: ['6h', '24h', '7d', '30d', 'custom'] })
  @ApiQuery({
    name: 'from',
    required: false,
    type: String,
    description: 'Start timestamp (Unix ms integer or ISO-8601 string)',
  })
  @ApiQuery({
    name: 'to',
    required: false,
    type: String,
    description: 'End timestamp (Unix ms integer or ISO-8601 string)',
  })
  @ApiQuery({
    name: 'limit',
    required: false,
    type: Number,
    description: 'Maximum points returned after peak-preserving downsampling (default 240, max 500)',
  })
  @ApiOkResponse({ type: ProbeNodeHistoryResponseDto })
  @ApiBadRequestResponse({ description: 'Missing required node filter or invalid time window' })
  probeNodeHistory(
    @Query('region') region?: string,
    @Query('city') city?: string,
    @Query('isp') isp?: string,
    @Query('provider') provider?: string,
    @Query('range') range?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('limit') limit?: string,
  ) {
    return this.dashboard.getProbeNodeHistory({
      region,
      city,
      isp,
      provider,
      range,
      from,
      to,
      limit,
    });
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
  @ApiQuery({
    name: 'hours',
    required: false,
    type: Number,
    description: 'Hours to sync/backfill (default 24, max 720)',
  })
  @ApiOkResponse({ type: TriggerActionResponseDto })
  async syncTencent(@Query('hours') rawHours?: string) {
    const parsedHours = rawHours !== undefined && rawHours.trim() !== '' ? Number(rawHours) : 24;
    if (!Number.isFinite(parsedHours) || parsedHours < 1) {
      throw new BadRequestException('Invalid hours parameter (expected integer 1..720)');
    }
    const safeHours = Math.max(1, Math.min(720, Math.floor(parsedHours)));
    const res = await this.tencentCdn.syncRecentHours(safeHours);
    return {
      ok: res.configured && res.errors.length === 0,
      inserted: res.synced,
      hours: res.hours,
      errors: res.errors,
      detail: !res.configured
        ? '未配置 TENCENT_SECRET_ID / TENCENT_SECRET_KEY'
        : res.errors.length > 0
          ? `已同步腾讯云 CDN 最近 ${res.synced} 小时数据（${res.errors.length} 项指标失败：${res.errors.join('; ')}）`
          : `已同步腾讯云 CDN 最近 ${res.synced} 小时数据（窗口 ${res.hours}h）`,
    };
  }
}
