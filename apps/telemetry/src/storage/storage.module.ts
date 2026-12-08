import { Global, Module } from '@nestjs/common';
import { R2ArtifactService } from './r2-artifact.service.js';

@Global()
@Module({
  providers: [R2ArtifactService],
  exports: [R2ArtifactService],
})
export class TelemetryStorageModule {}
