import { Global, Module } from '@nestjs/common';
import { BudgetGuardService } from './budget-guard.service.js';
import { GcpMapperService } from './gcp-mapper.service.js';
import { SanitizeService } from './sanitize.service.js';
import { SymbolicateService } from './symbolicate.service.js';

@Global()
@Module({
  providers: [
    BudgetGuardService,
    SanitizeService,
    SymbolicateService,
    GcpMapperService,
  ],
  exports: [
    BudgetGuardService,
    SanitizeService,
    SymbolicateService,
    GcpMapperService,
  ],
})
export class TelemetryPipelineModule {}
