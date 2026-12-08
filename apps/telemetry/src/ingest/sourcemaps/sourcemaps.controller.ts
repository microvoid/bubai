import {
  BadRequestException,
  Controller,
  HttpCode,
  HttpStatus,
  Post,
  Req,
  UnauthorizedException,
} from '@nestjs/common';
import { TelemetryConfigService } from '../../config/telemetry-config.service.js';
import {
  type TelemetryHttpRequest,
  extractBearerToken,
  readHeaderString,
  timingSafeTokenEqual,
} from '../../http/http-utils.js';
import { SymbolicateService } from '../../pipeline/symbolicate.service.js';
import { R2ArtifactService } from '../../storage/r2-artifact.service.js';

function isSafePathValue(value: string, allowSlash: boolean): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes('\0') || trimmed.includes('\\')) return false;
  const parts = trimmed.replace(/^\/+|\/+$/g, '').split('/');
  if (!allowSlash && parts.length > 1) return false;
  return parts.every((p) => p.length > 0 && p !== '.' && p !== '..');
}

function validateSourceMapJson(raw: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new BadRequestException('SourceMap body is not valid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new BadRequestException('SourceMap must be a JSON object');
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.version !== 3 || typeof obj.mappings !== 'string') {
    throw new BadRequestException('SourceMap must be a valid v3 SourceMap with "version": 3 and "mappings"');
  }
  return raw;
}

@Controller('v1/sourcemaps')
export class SourcemapsController {
  constructor(
    private readonly config: TelemetryConfigService,
    private readonly storage: R2ArtifactService,
    private readonly symbolicateService: SymbolicateService,
  ) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  async uploadSourceMap(@Req() req: TelemetryHttpRequest): Promise<{
    ok: true;
    key: string;
    bytes: number;
  }> {
    const token = extractBearerToken(req);
    if (!timingSafeTokenEqual(token, this.config.ciToken)) {
      throw new UnauthorizedException('Invalid CI token for sourcemap upload');
    }

    const rawBody = req.rawBody ?? Buffer.alloc(0);
    if (rawBody.byteLength === 0) {
      throw new BadRequestException('Empty sourcemap payload');
    }

    const headerRelease = readHeaderString(req, 'x-telemetry-release');
    const headerFilename = readHeaderString(req, 'x-telemetry-filename');

    let release: string;
    let filename: string;
    let mapJson: string;

    if (headerRelease && headerFilename) {
      release = headerRelease;
      filename = headerFilename;
      mapJson = validateSourceMapJson(rawBody.toString('utf8'));
    } else {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawBody.toString('utf8'));
      } catch {
        throw new BadRequestException(
          'Expected JSON body { release, filename, map } or raw map with X-Telemetry-Release and X-Telemetry-Filename headers',
        );
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new BadRequestException('SourceMap upload JSON body must be an object');
      }
      const body = parsed as Record<string, unknown>;
      if (typeof body.release !== 'string' || typeof body.filename !== 'string') {
        throw new BadRequestException('Missing required "release" or "filename"');
      }
      release = body.release.trim();
      filename = body.filename.trim();
      if (typeof body.map === 'string') {
        mapJson = validateSourceMapJson(body.map);
      } else if (body.map && typeof body.map === 'object' && !Array.isArray(body.map)) {
        mapJson = validateSourceMapJson(JSON.stringify(body.map));
      } else {
        throw new BadRequestException('Missing required "map" field');
      }
    }

    if (!isSafePathValue(release, false)) {
      throw new BadRequestException('Invalid "release" value (path traversal or slash not allowed)');
    }
    if (!isSafePathValue(filename, true)) {
      throw new BadRequestException('Invalid "filename" value (path traversal not allowed)');
    }

    const stored = await this.storage.putSourceMap(release, filename, mapJson);
    this.symbolicateService.invalidate(release, filename);

    return {
      ok: true,
      key: stored.key,
      bytes: stored.bytes,
    };
  }
}
