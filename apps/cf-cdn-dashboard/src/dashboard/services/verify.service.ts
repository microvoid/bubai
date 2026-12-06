import { createHash, randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { AppConfigService } from '../../config/app-config.service.js';
import { PrismaService } from '../../database/prisma.service.js';

export interface VerifyCheckItem {
  id: string;
  label: string;
  ok: boolean;
  statusCode: number | null;
  detail: string;
}

export interface VerifyResult {
  ok: boolean;
  targetDomain: string;
  checkedAt: number;
  checks: VerifyCheckItem[];
}

@Injectable()
export class VerifyService {
  constructor(
    @Inject(AppConfigService) private readonly config: AppConfigService,
    @Inject(PrismaService) private readonly prisma: PrismaService,
  ) {}

  signPath(pathname: string, signKey: string, issuedSec: number): { sign: string; t: string } {
    const t = issuedSec.toString(16);
    const sign = createHash('md5').update(`${signKey}${pathname}${t}`).digest('hex');
    return { sign, t };
  }

  async runVerification(): Promise<VerifyResult> {
    const domain = this.config.cdnPublicDomain;
    const baseUrl = `https://${domain}`;
    const probePath = this.config.cdnProbePath;
    const signKey = this.config.cdnSignKey;
    const nowSec = Math.floor(Date.now() / 1000);

    const checks: VerifyCheckItem[] = [];

    // 1. Unsigned direct access must be 403
    checks.push(
      await this.probeCheck('unsigned_403', '未签名直访拦截 (403)', async () => {
        const res = await fetch(`${baseUrl}${probePath}`, { method: 'GET', redirect: 'manual' });
        return {
          ok: res.status === 403,
          statusCode: res.status,
          detail: res.status === 403 ? '已拦截未签名请求' : `预期 403，实际返回 ${res.status}`,
        };
      }),
    );

    if (!signKey) {
      checks.push(
        {
          id: 'tampered_403',
          label: '签名篡改拦截 (403)',
          ok: false,
          statusCode: null,
          detail: '未配置 CDN_SIGN_KEY，无法生成签名校验用例',
        },
        {
          id: 'expired_403',
          label: '过期签名拦截 (403)',
          ok: false,
          statusCode: null,
          detail: '未配置 CDN_SIGN_KEY',
        },
        {
          id: 'signed_200',
          label: '合法签名命中 (200)',
          ok: false,
          statusCode: null,
          detail: '未配置 CDN_SIGN_KEY',
        },
        {
          id: 'range_206',
          label: 'Range 拖动 (206)',
          ok: false,
          statusCode: null,
          detail: '未配置 CDN_SIGN_KEY',
        },
        {
          id: 'cors_headers',
          label: 'CORS 跨域头完整',
          ok: false,
          statusCode: null,
          detail: '未配置 CDN_SIGN_KEY',
        },
      );
    } else {
      const valid = this.signPath(probePath, signKey, nowSec);
      const tamperedSign = `${valid.sign.slice(0, 31)}${valid.sign.endsWith('a') ? 'b' : 'a'}`;
      const expired = this.signPath(probePath, signKey, nowSec - this.config.cdnSignTtlSec - 600);

      checks.push(
        await this.probeCheck('tampered_403', '签名篡改拦截 (403)', async () => {
          const res = await fetch(`${baseUrl}${probePath}?sign=${tamperedSign}&t=${valid.t}`, {
            redirect: 'manual',
          });
          return {
            ok: res.status === 403,
            statusCode: res.status,
            detail: res.status === 403 ? '已拒绝篡改签名' : `预期 403，实际返回 ${res.status}`,
          };
        }),
      );

      checks.push(
        await this.probeCheck('expired_403', '过期签名拦截 (403)', async () => {
          const res = await fetch(`${baseUrl}${probePath}?sign=${expired.sign}&t=${expired.t}`, {
            redirect: 'manual',
          });
          return {
            ok: res.status === 403,
            statusCode: res.status,
            detail: res.status === 403 ? '已拒绝过期签名' : `预期 403，实际返回 ${res.status}`,
          };
        }),
      );

      let corsHeaderValue = '';
      let exposeHeaderValue = '';
      checks.push(
        await this.probeCheck('signed_200', '合法签名命中 (200)', async () => {
          const res = await fetch(`${baseUrl}${probePath}?sign=${valid.sign}&t=${valid.t}`, {
            redirect: 'manual',
          });
          corsHeaderValue = res.headers.get('access-control-allow-origin') || '';
          exposeHeaderValue = res.headers.get('access-control-expose-headers') || '';
          const cache =
            res.headers.get('x-cache-lookup') ||
            res.headers.get('cf-cache-status') ||
            res.headers.get('x-worker-cache') ||
            'OK';
          return {
            ok: res.status === 200,
            statusCode: res.status,
            detail: res.status === 200 ? `200 OK (${cache})` : `预期 200，实际返回 ${res.status}`,
          };
        }),
      );

      checks.push(
        await this.probeCheck('range_206', 'Range 拖动 (206)', async () => {
          const res = await fetch(`${baseUrl}${probePath}?sign=${valid.sign}&t=${valid.t}`, {
            headers: { Range: 'bytes=0-255' },
            redirect: 'manual',
          });
          const cr = res.headers.get('content-range') || '';
          return {
            ok: res.status === 206 && cr.startsWith('bytes 0-255/'),
            statusCode: res.status,
            detail:
              res.status === 206 ? `206 (${cr})` : `预期 206 Partial Content，实际返回 ${res.status}`,
          };
        }),
      );

      const corsOk = Boolean(corsHeaderValue) && /content-range/i.test(exposeHeaderValue);
      checks.push({
        id: 'cors_headers',
        label: 'CORS 跨域头完整',
        ok: corsOk,
        statusCode: corsOk ? 200 : null,
        detail: corsOk
          ? `ACA-Origin: ${corsHeaderValue}`
          : `缺少必要响应头 (Origin=${corsHeaderValue || '空'}, Expose=${exposeHeaderValue || '空'})`,
      });
    }

    const result: VerifyResult = {
      ok: checks.every((c) => c.ok),
      targetDomain: domain,
      checkedAt: Date.now(),
      checks,
    };

    await this.prisma.client.healthEvent.create({
      data: {
        id: `verify-${randomUUID()}`,
        kind: 'verify',
        severity: result.ok ? 'ok' : 'warn',
        summary: `${checks.filter((c) => c.ok).length}/${checks.length} 项通过 (${domain})`,
        payloadJson: JSON.stringify(result),
        createdAt: result.checkedAt,
      },
    });

    return result;
  }

  private async probeCheck(
    id: string,
    label: string,
    fn: () => Promise<{ ok: boolean; statusCode: number | null; detail: string }>,
  ): Promise<VerifyCheckItem> {
    try {
      const res = await fn();
      return { id, label, ...res };
    } catch (err) {
      return {
        id,
        label,
        ok: false,
        statusCode: null,
        detail: err instanceof Error ? err.message : String(err),
      };
    }
  }
}
