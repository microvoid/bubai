import { Global, Module } from '@nestjs/common';
import { UPLOAD_STORAGE } from '../common/constants/injection-tokens.js';
import { AppConfigService } from '../config/app-config.service.js';
import { CdnUrlSignerService } from './cdn-url-signer.service.js';
import { LocalUploadStorage } from './local-upload.storage.js';
import { MediaProbeService } from './media-probe.service.js';
import { RangeParserService } from './range-parser.service.js';
import { S3UploadStorage } from './s3-upload.storage.js';
import { UploadPathService } from './upload-path.service.js';

@Global()
@Module({
  providers: [
    RangeParserService,
    UploadPathService,
    MediaProbeService,
    CdnUrlSignerService,
    {
      provide: UPLOAD_STORAGE,
      inject: [AppConfigService, RangeParserService, CdnUrlSignerService],
      useFactory: (
        config: AppConfigService,
        rangeParser: RangeParserService,
        cdnSigner: CdnUrlSignerService,
      ) => {
        if (config.s3) {
          return new S3UploadStorage(config.s3, rangeParser, cdnSigner);
        }
        return new LocalUploadStorage(config, rangeParser);
      },
    },
  ],
  exports: [UPLOAD_STORAGE, RangeParserService, UploadPathService, MediaProbeService, CdnUrlSignerService],
})
export class StorageModule {}
