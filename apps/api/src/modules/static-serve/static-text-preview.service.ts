import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import type { ChatPrismaClient } from '@bubai/db';
import type { Request, Response } from 'express';
import { PRISMA_CLIENT } from '../../common/constants/injection-tokens.js';
import { BotGatewayStaticServeTracker } from '../agents/adapters/bot-gateway-static-serve.adapter.js';
import { BotGatewayAdapter } from '../agents/adapters/bot-gateway.adapter.js';
import { StaticServeConfigPolicy } from '../agents/policies/static-serve-config.policy.js';
import { StaticGatewayService } from './static-gateway.service.js';
import { StaticUpstreamService } from './static-upstream.service.js';

const MAX_TEXT_PREVIEW_BYTES = 2 * 1024 * 1024;

@Injectable()
export class StaticTextPreviewService {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    private readonly gatewayService: StaticGatewayService,
    private readonly botGateway: BotGatewayAdapter,
    private readonly staticServeTracker: BotGatewayStaticServeTracker,
    private readonly upstreamService: StaticUpstreamService,
  ) {}

  async serveSiteTextPreview(
    req: Request,
    res: Response,
    params: {
      installationId: string;
      mount: string;
      rawRelPath: string;
      authUserId: string | null;
      viewerUserId: string;
      orgId: string | null;
      channelId?: string;
    },
  ): Promise<void> {
    await this.gatewayService.openSiteResource(params);
    const row = await this.prisma.workshopInstallation.findUnique({
      where: { id: params.installationId },
    });
    if (!row) throw new NotFoundException('Static serve installation not found');
    const normalized = StaticServeConfigPolicy.normalizeConfig(row.configJson);

    const applyPlainHeaders = () => {
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
      res.setHeader('Content-Disposition', 'attachment');
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    };

    if (normalized.mode === 'upstream_http') {
      await this.upstreamService.proxyRequest({
        req,
        res,
        installationId: row.id,
        relPath: params.rawRelPath,
        normalizedConfig: normalized,
        applySecurityHeaders: () => applyPlainHeaders(),
      });
      return;
    }

    const botId = row.botId?.trim() || '';
    const socket = botId ? this.botGateway.getStaticServeSocket(botId) : undefined;
    if (!socket || !socket.online) {
      applyPlainHeaders();
      res.status(503).json({
        ok: false,
        code: 'BOT_OFFLINE',
        error: 'Target bot is currently offline',
      });
      return;
    }

    const session = this.staticServeTracker.startStream(
      socket,
      {
        installationId: row.id,
        agentId: botId,
        method: 'GET',
        mount: params.mount,
        path: params.rawRelPath,
        maxBytes: MAX_TEXT_PREVIEW_BYTES,
      },
      {
        onHead: (head) => {
          applyPlainHeaders();
          res.status(head.status);
          if (head.status >= 400) {
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            res.write(
              JSON.stringify({
                ok: false,
                code: head.code || 'STATIC_ERROR',
                error: head.error || 'Request failed',
              }),
            );
          }
        },
        onChunk: (chunk) => {
          if (!res.writableEnded) res.write(chunk);
        },
        onEnd: () => {
          if (!res.writableEnded) res.end();
        },
        onError: (err) => {
          if (!res.headersSent) {
            applyPlainHeaders();
            res.status(err.status).json({
              ok: false,
              code: err.code,
              error: err.message,
            });
          } else if (!res.writableEnded) {
            res.destroy();
          }
        },
      },
    );
    res.on('close', () => {
      if (!res.writableEnded) session.abort('client_closed');
    });
    await session.done;
  }
}
