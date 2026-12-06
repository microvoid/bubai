import { Controller, Get, Header, Inject } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { AppConfigService } from '../config/app-config.service.js';
import { renderDashboardHtml } from './dashboard-html.js';

@ApiExcludeController()
@Controller()
export class DashboardUiController {
  constructor(@Inject(AppConfigService) private readonly config: AppConfigService) {}

  @Get()
  @Header('Content-Type', 'text/html; charset=utf-8')
  @Header('Cache-Control', 'no-store')
  index(): string {
    return renderDashboardHtml({
      domain: this.config.cdnPublicDomain,
      requiresToken: Boolean(this.config.dashboardToken),
    });
  }
}
