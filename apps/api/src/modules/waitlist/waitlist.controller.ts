import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpException,
  HttpStatus,
  Inject,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { CurrentUser } from '../../common/decorators/current-user.decorator.js';
import { NoStore } from '../../common/decorators/no-store.decorator.js';
import { Public } from '../../common/decorators/public.decorator.js';
import { RequestLocaleContext } from '../../common/i18n/locale.util.js';
import { RateLimitMiddleware } from '../../common/middleware/rate-limit.middleware.js';
import { WaitlistEnabledGuard } from './waitlist-enabled.guard.js';
import {
  CreateWaitlistEntryDto,
  ListWaitlistQueryDto,
  UpdateWaitlistStatusDto,
} from './waitlist.dto.js';
import { WaitlistService } from './waitlist.service.js';

@ApiTags('Waitlist')
@Controller('api')
export class WaitlistController {
  constructor(
    @Inject(WaitlistService) private readonly waitlistService: WaitlistService,
    @Inject(RateLimitMiddleware) private readonly rateLimiter: RateLimitMiddleware,
  ) {}

  @Post('waitlist')
  @Public()
  @UseGuards(WaitlistEnabledGuard)
  @HttpCode(HttpStatus.OK)
  @NoStore()
  @ApiOperation({
    operationId: 'waitlist_submit',
    summary: 'Join or update a BubAI Cloud Team Plan waitlist entry',
  })
  @ApiOkResponse({ description: 'Waitlist registration accepted' })
  async submitWaitlist(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Body() body: CreateWaitlistEntryDto,
  ) {
    if (this.waitlistService.isHoneypotTriggered(body.website)) {
      return { ok: true, alreadyRegistered: false };
    }

    const clientIp = this.rateLimiter.extractClientIp(req);
    const rateLimit = this.rateLimiter.consumeWaitlist(clientIp, body.email);
    if (!rateLimit.allowed) {
      res.setHeader('X-RateLimit-Limit', String(rateLimit.limit));
      res.setHeader('X-RateLimit-Remaining', '0');
      res.setHeader('Retry-After', String(rateLimit.retryAfterSec));
      throw new HttpException(
        {
          statusCode: HttpStatus.TOO_MANY_REQUESTS,
          code: 'WAITLIST_RATE_LIMITED',
          message: 'Too many waitlist submissions. Please try again later.',
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    res.setHeader('X-RateLimit-Limit', String(rateLimit.limit));
    res.setHeader('X-RateLimit-Remaining', String(rateLimit.remaining));

    const locale = RequestLocaleContext.extractRequestLocale(req);
    return this.waitlistService.submitEntry(body, {
      clientIp,
      locale,
      headers: req.headers,
    });
  }

  @Get('admin/waitlist')
  @ApiBearerAuth('bearerAuth')
  @NoStore()
  @ApiOperation({
    operationId: 'admin_waitlist_list',
    summary: 'List waitlist entries (platform admin only)',
  })
  @ApiOkResponse({ description: 'Paginated waitlist entries' })
  listAdminWaitlist(
    @CurrentUser({ allowFallback: false }) actorUserId: string | null,
    @Query() query: ListWaitlistQueryDto,
  ) {
    return this.waitlistService.listEntries(actorUserId, query);
  }

  @Patch('admin/waitlist/:id')
  @ApiBearerAuth('bearerAuth')
  @NoStore()
  @ApiOperation({
    operationId: 'admin_waitlist_update_status',
    summary: 'Update waitlist entry status (platform admin only)',
  })
  @ApiOkResponse({ description: 'Updated waitlist entry' })
  updateAdminWaitlistStatus(
    @CurrentUser({ allowFallback: false }) actorUserId: string | null,
    @Param('id') id: string,
    @Body() body: UpdateWaitlistStatusDto,
  ) {
    return this.waitlistService.updateEntryStatus(actorUserId, id, body.status);
  }
}
