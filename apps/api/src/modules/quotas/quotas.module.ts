import { Global, Module } from '@nestjs/common';
import { BetterAuthQuotaService } from './better-auth-quota.service.js';
import { QuotaPlansPolicy } from './quota-plans.policy.js';
import { WorkspaceQuotaRepository } from './workspace-quota.repository.js';
import { WorkspaceQuotaService } from './workspace-quota.service.js';
import { WorkspaceQuotasController } from './workspace-quotas.controller.js';

@Global()
@Module({
  controllers: [WorkspaceQuotasController],
  providers: [
    QuotaPlansPolicy,
    WorkspaceQuotaRepository,
    WorkspaceQuotaService,
    BetterAuthQuotaService,
  ],
  exports: [
    QuotaPlansPolicy,
    WorkspaceQuotaRepository,
    WorkspaceQuotaService,
    BetterAuthQuotaService,
  ],
})
export class QuotasModule {}
