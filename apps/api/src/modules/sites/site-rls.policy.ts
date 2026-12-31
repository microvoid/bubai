import { Injectable } from '@nestjs/common';
import type { SiteAccessLevel, SiteQueryAllowLevel, SiteVisitorRole } from '@bubx/bot-adapters/workshop';

@Injectable()
export class SiteRlsPolicy {
  static checkAccessLevel(
    level: SiteAccessLevel,
    role: SiteVisitorRole,
  ): { allowed: boolean; requireOwner: boolean } {
    if (level === 'none') return { allowed: false, requireOwner: false };
    if (level === 'all') return { allowed: true, requireOwner: false };
    if (level === 'member') return { allowed: role === 'member' || role === 'site_owner', requireOwner: false };
    if (level === 'site_owner') return { allowed: role === 'site_owner', requireOwner: false };
    return { allowed: true, requireOwner: true };
  }

  static isQueryAllowSatisfied(allow: SiteQueryAllowLevel | undefined, role: SiteVisitorRole): boolean {
    const level = allow ?? 'all';
    if (level === 'all') return true;
    if (level === 'member') return role === 'member' || role === 'site_owner';
    return role === 'site_owner';
  }

  /**
   * Rewrites `$auth.uid` and `$auth.role` outside SQL string literals, quoted identifiers,
   * and comments into positional `?` placeholders while preserving caller `?` parameter order.
   */
  static bindNamedQueryAuthParams(
    sql: string,
    userParams: readonly unknown[],
    visitor: { uid: string; role: SiteVisitorRole },
  ): { sql: string; params: unknown[] } {
    let out = '';
    const bound: unknown[] = [];
    let userIdx = 0;
    let inSingle = false;
    let inDouble = false;
    let inLineComment = false;
    let inBlockComment = false;

    for (let i = 0; i < sql.length; i += 1) {
      const ch = sql[i]!;
      const next = sql[i + 1] ?? '';

      if (inLineComment) {
        out += ch;
        if (ch === '\n') inLineComment = false;
        continue;
      }
      if (inBlockComment) {
        out += ch;
        if (ch === '*' && next === '/') {
          out += '/';
          i += 1;
          inBlockComment = false;
        }
        continue;
      }
      if (!inSingle && !inDouble) {
        if (ch === '-' && next === '-') {
          inLineComment = true;
          out += '--';
          i += 1;
          continue;
        }
        if (ch === '/' && next === '*') {
          inBlockComment = true;
          out += '/*';
          i += 1;
          continue;
        }
      }
      if (ch === "'" && !inDouble) {
        out += ch;
        if (inSingle && next === "'") {
          out += "'";
          i += 1;
        } else {
          inSingle = !inSingle;
        }
        continue;
      }
      if (ch === '"' && !inSingle) {
        out += ch;
        if (inDouble && next === '"') {
          out += '"';
          i += 1;
        } else {
          inDouble = !inDouble;
        }
        continue;
      }
      if (!inSingle && !inDouble) {
        if (ch === '?') {
          if (userIdx >= userParams.length) {
            throw new Error(`Missing required query parameter at index ${userIdx}`);
          }
          out += '?';
          bound.push(userParams[userIdx]);
          userIdx += 1;
          continue;
        }
        if (ch === '$') {
          const rest = sql.slice(i);
          if (/^\$auth\.uid(?![A-Za-z0-9_])/.test(rest)) {
            out += '?';
            bound.push(visitor.uid);
            i += '$auth.uid'.length - 1;
            continue;
          }
          if (/^\$auth\.role(?![A-Za-z0-9_])/.test(rest)) {
            out += '?';
            bound.push(visitor.role);
            i += '$auth.role'.length - 1;
            continue;
          }
        }
      }
      out += ch;
    }
    return { sql: out, params: bound };
  }
}
