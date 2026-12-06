import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  ApiBearerAuth,
  ApiConsumes,
  ApiCreatedResponse,
  ApiFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import type { Response } from 'express';
import multer from 'multer';
import { AllowTurnUploadAuth } from '../../common/decorators/allow-turn-upload-auth.decorator.js';
import { CurrentOrg } from '../../common/decorators/current-org.decorator.js';
import { CurrentUser } from '../../common/decorators/current-user.decorator.js';
import { UploadTurnChannel } from '../../common/decorators/upload-turn-channel.decorator.js';
import { UploadAttachmentResponseDto } from './dto/upload.dto.js';
import { TurnUploadAuthGuard } from './guards/turn-upload-auth.guard.js';
import { UploadsService, type UploadedFileInput } from './services/uploads.service.js';

@ApiTags('Uploads')
@ApiBearerAuth('bearerAuth')
@AllowTurnUploadAuth()
@UseGuards(TurnUploadAuthGuard)
@Controller('api/uploads')
export class UploadsController {
  constructor(private readonly service: UploadsService) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @UseInterceptors(
    FileInterceptor('file', {
      storage: multer.memoryStorage(),
      limits: { fileSize: 100 * 1024 * 1024 },
    }),
  )
  @ApiConsumes('multipart/form-data')
  @ApiOperation({ operationId: 'uploads_create', summary: 'Upload an attachment file' })
  @ApiCreatedResponse({ type: UploadAttachmentResponseDto })
  upload(
    @UploadedFile() file: UploadedFileInput | undefined,
    @CurrentUser({ allowFallback: false }) authUserId: string | null,
    @CurrentUser() viewerUserId: string,
    @CurrentOrg() authOrgId: string | null,
    @UploadTurnChannel() turnChannelId: string | null,
    @Body() body: Record<string, string | undefined>,
  ) {
    return this.service.uploadFile({
      file,
      authUserId,
      viewerUserId,
      authOrgId,
      turnChannelId,
      formChannelId: typeof body?.channelId === 'string' ? body.channelId : undefined,
      scope: body?.scope === 'avatar' ? 'avatar' : 'chat',
    });
  }

  @Get('*path')
  @ApiOperation({
    operationId: 'uploads_get',
    summary: 'Download an uploaded file (streams with HTTP Range, or 302 redirects to a short-lived signed CDN URL)',
  })
  @ApiOkResponse({ description: 'Binary file stream (200 or 206 Partial Content)' })
  @ApiFoundResponse({ description: '302 Redirect to a short-lived signed CDN URL when CDN signing is configured' })
  async download(
    @Param('path') rawPath: string | string[],
    @CurrentUser({ allowFallback: false }) authUserId: string | null,
    @CurrentUser() viewerUserId: string,
    @CurrentOrg() authOrgId: string | null,
    @UploadTurnChannel() turnChannelId: string | null,
    @Headers('range') rangeHeader: string | undefined,
    @Res() res: Response,
  ) {
    const rawFilename = Array.isArray(rawPath) ? rawPath.join('/') : rawPath;
    const result = await this.service.readFile({
      rawFilename,
      authUserId,
      viewerUserId,
      authOrgId,
      turnChannelId,
      rangeHeader,
    });
    res.status(result.status);
    for (const [key, value] of Object.entries(result.headers)) {
      res.setHeader(key, value);
    }
    if (!result.stream) {
      res.end();
      return;
    }
    result.stream.pipe(res);
  }
}
