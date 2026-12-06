import { Module } from '@nestjs/common';
import { CloudflareAnalyticsService } from './cloudflare-analytics.service.js';
import { GlobalpingService } from './globalping.service.js';
import { TencentCatService } from './tencent-cat.service.js';
import { TencentCdnService } from './tencent-cdn.service.js';
import { TencentTc3Service } from './tencent-tc3.service.js';

@Module({
  providers: [
    TencentTc3Service,
    TencentCdnService,
    TencentCatService,
    GlobalpingService,
    CloudflareAnalyticsService,
  ],
  exports: [
    TencentTc3Service,
    TencentCdnService,
    TencentCatService,
    GlobalpingService,
    CloudflareAnalyticsService,
  ],
})
export class ProvidersModule {}
