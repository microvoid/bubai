import { Inject, Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { AppConfigService } from '../../config/app-config.service.js';
import { GlobalpingService } from '../../providers/globalping.service.js';
import { TencentCatService } from '../../providers/tencent-cat.service.js';
import { TencentCdnService } from '../../providers/tencent-cdn.service.js';

@Injectable()
export class DashboardScheduler {
  private readonly logger = new Logger(DashboardScheduler.name);

  constructor(
    @Inject(AppConfigService) private readonly config: AppConfigService,
    @Inject(GlobalpingService) private readonly globalping: GlobalpingService,
    @Inject(TencentCatService) private readonly tencentCat: TencentCatService,
    @Inject(TencentCdnService) private readonly tencentCdn: TencentCdnService,
  ) {}

  @Cron('*/15 * * * *')
  async collectProbes(): Promise<void> {
    if (!this.config.schedulerEnabled) return;
    const [gp, cat] = await Promise.all([
      this.globalping.runProbeNow(),
      this.tencentCat.syncProbes(),
    ]);
    this.logger.log(
      `Scheduled probes completed (globalping=${gp.inserted}, tencentCat=${cat.inserted})`,
    );
  }

  @Cron('5 * * * *')
  async syncTencentCdn(): Promise<void> {
    if (!this.config.schedulerEnabled || !this.tencentCdn.isConfigured()) return;
    const res = await this.tencentCdn.syncRecentHours(24);
    this.logger.log(`Synced Tencent CDN hourly rows: ${res.synced}`);
  }
}
