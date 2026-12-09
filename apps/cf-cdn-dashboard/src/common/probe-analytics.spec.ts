import { describe, expect, it } from 'vitest';
import {
  DAY_MS,
  HOUR_MS,
  MAX_PROBE_WINDOW_MS,
  ProbeQueryError,
  type ProbeSampleRecord,
  aggregateNodeHistory,
  aggregateProbeSamples,
  classifyRegionGroup,
  computeLatencyGrade,
  computeNearestRankPercentile,
  computeProbeGrade,
  computeRoutingLabel,
  downsampleNodeHistoryPoints,
  parseNodeHistoryQuery,
  parseProbeTimeWindow,
  resolveAutoBucketMs,
} from './probe-analytics.js';

describe('probe-analytics shared pure module', () => {
  const fixedNow = Date.UTC(2026, 11, 9, 12, 0, 0); // 2026-12-09T12:00:00Z

  describe('parseProbeTimeWindow', () => {
    it('resolves preset ranges (6h, 24h, 7d, 30d) and auto bucket rules', () => {
      const rDefault = parseProbeTimeWindow({ nowMs: fixedNow });
      expect(rDefault).toEqual({
        range: '24h',
        fromMs: fixedNow - 24 * HOUR_MS,
        toMs: fixedNow,
        bucket: 'auto',
        bucketMs: HOUR_MS,
      });

      const r6h = parseProbeTimeWindow({ range: '6h', nowMs: fixedNow });
      expect(r6h.fromMs).toBe(fixedNow - 6 * HOUR_MS);
      expect(r6h.bucketMs).toBe(30 * 60 * 1000);

      const r7d = parseProbeTimeWindow({ range: '7d', nowMs: fixedNow });
      expect(r7d.fromMs).toBe(fixedNow - 7 * DAY_MS);
      expect(r7d.bucketMs).toBe(3 * HOUR_MS);

      const r30d = parseProbeTimeWindow({ range: '30d', nowMs: fixedNow });
      expect(r30d.fromMs).toBe(fixedNow - 30 * DAY_MS);
      expect(r30d.bucketMs).toBe(DAY_MS);

      expect(resolveAutoBucketMs(6 * HOUR_MS)).toBe(30 * 60 * 1000);
      expect(resolveAutoBucketMs(48 * HOUR_MS)).toBe(HOUR_MS);
      expect(resolveAutoBucketMs(7 * DAY_MS)).toBe(3 * HOUR_MS);
      expect(resolveAutoBucketMs(14 * DAY_MS)).toBe(6 * HOUR_MS);
      expect(resolveAutoBucketMs(14 * DAY_MS + 1)).toBe(DAY_MS);
    });

    it('supports Unix ms & ISO-8601 from/to, single-ended from/to, and explicit bucket overrides', () => {
      const fromMs = fixedNow - 10 * DAY_MS;
      const toMs = fixedNow - 2 * DAY_MS;

      const bothMs = parseProbeTimeWindow({
        range: '7d',
        from: String(fromMs),
        to: String(toMs),
        nowMs: fixedNow,
      });
      expect(bothMs.range).toBe('custom');
      expect(bothMs.fromMs).toBe(fromMs);
      expect(bothMs.toMs).toBe(toMs);
      expect(bothMs.bucketMs).toBe(6 * HOUR_MS); // 8d -> <=14d -> 6h

      const bothIso = parseProbeTimeWindow({
        from: '2026-12-01T00:00:00Z',
        to: '2026-12-02T00:00:00+08:00',
        bucket: '15m',
        nowMs: fixedNow,
      });
      expect(bothIso.range).toBe('custom');
      expect(bothIso.fromMs).toBe(Date.UTC(2026, 11, 1, 0, 0, 0));
      expect(bothIso.toMs).toBe(Date.UTC(2026, 11, 1, 16, 0, 0));
      expect(bothIso.bucketMs).toBe(15 * 60 * 1000);

      // Date-only, timezone-less ISO, compact offsets (+0800), and fractional seconds resolve deterministically in UTC
      const deterministicIso = parseProbeTimeWindow({
        from: '2026-12-01',
        to: '2026-12-01T08:30:15.5',
        nowMs: fixedNow,
      });
      expect(deterministicIso.fromMs).toBe(Date.UTC(2026, 11, 1, 0, 0, 0, 0));
      expect(deterministicIso.toMs).toBe(Date.UTC(2026, 11, 1, 8, 30, 15, 500));

      const compactOffsetIso = parseProbeTimeWindow({
        from: '2026-12-01T08:00:00+0800',
        to: '2026-12-01T12:00:00-0400',
        nowMs: fixedNow,
      });
      expect(compactOffsetIso.fromMs).toBe(Date.UTC(2026, 11, 1, 0, 0, 0));
      expect(compactOffsetIso.toMs).toBe(Date.UTC(2026, 11, 1, 16, 0, 0));

      const onlyFrom = parseProbeTimeWindow({
        from: String(fixedNow - 5 * HOUR_MS),
        nowMs: fixedNow,
      });
      expect(onlyFrom.range).toBe('custom');
      expect(onlyFrom.fromMs).toBe(fixedNow - 5 * HOUR_MS);
      expect(onlyFrom.toMs).toBe(fixedNow);
      expect(onlyFrom.bucketMs).toBe(30 * 60 * 1000);

      const onlyTo = parseProbeTimeWindow({
        to: '2026-12-08T00:00:00Z',
        nowMs: fixedNow,
      });
      expect(onlyTo.range).toBe('custom');
      expect(onlyTo.toMs).toBe(Date.UTC(2026, 11, 8, 0, 0, 0));
      expect(onlyTo.fromMs).toBe(Date.UTC(2026, 11, 7, 0, 0, 0));
      expect(onlyTo.bucketMs).toBe(HOUR_MS);

      // Exactly 90 days is allowed
      const exact90d = parseProbeTimeWindow({
        from: String(fixedNow - MAX_PROBE_WINDOW_MS),
        to: String(fixedNow),
        nowMs: fixedNow,
      });
      expect(exact90d.range).toBe('custom');
      expect(exact90d.bucketMs).toBe(DAY_MS);
    });

    it('rejects invalid from/to/span/range/bucket with ProbeQueryError(400)', () => {
      const expect400 = (fn: () => unknown) => {
        try {
          fn();
          throw new Error('Expected ProbeQueryError');
        } catch (err) {
          expect(err).toBeInstanceOf(ProbeQueryError);
          expect((err as ProbeQueryError).statusCode).toBe(400);
        }
      };

      expect400(() => parseProbeTimeWindow({ from: String(fixedNow), to: String(fixedNow), nowMs: fixedNow }));
      expect400(() => parseProbeTimeWindow({ from: String(fixedNow + 1), to: String(fixedNow), nowMs: fixedNow }));
      expect400(() =>
        parseProbeTimeWindow({
          from: String(fixedNow - MAX_PROBE_WINDOW_MS - 1),
          to: String(fixedNow),
          nowMs: fixedNow,
        }),
      );
      expect400(() => parseProbeTimeWindow({ from: 'not-a-date', to: String(fixedNow), nowMs: fixedNow }));
      expect400(() => parseProbeTimeWindow({ from: '2026-02-30T00:00:00Z', to: String(fixedNow), nowMs: fixedNow }));
      expect400(() => parseProbeTimeWindow({ from: '-1000', to: String(fixedNow), nowMs: fixedNow }));
      expect400(() => parseProbeTimeWindow({ from: '0', to: String(fixedNow), nowMs: fixedNow }));
      expect400(() => parseProbeTimeWindow({ from: String(fixedNow + 60_000), nowMs: fixedNow }));
      expect400(() => parseProbeTimeWindow({ range: 'custom', nowMs: fixedNow }));
      expect400(() => parseProbeTimeWindow({ range: '99d', nowMs: fixedNow }));
      expect400(() => parseProbeTimeWindow({ bucket: '2h', nowMs: fixedNow }));
    });
  });

  describe('classifyRegionGroup, grade, percentile, and routingLabel', () => {
    it('classifies all region groups accurately', () => {
      expect(classifyRegionGroup('CN')).toBe('中国内地');
      expect(classifyRegionGroup('CN-East')).toBe('中国内地');
      expect(classifyRegionGroup('CN-South')).toBe('中国内地');

      for (const code of ['HK', 'TW', 'JP', 'KR', 'SG', 'MY', 'TH', 'VN', 'ID', 'PH', 'IN', 'BD', 'AU', 'NZ']) {
        expect(classifyRegionGroup(code)).toBe('亚太');
      }

      for (const code of [
        'US', 'US-West', 'US-East', 'CA', 'MX', 'GB', 'IE', 'DE', 'FR', 'NL', 'ES', 'PT', 'IT',
        'CH', 'PL', 'SE', 'FI', 'NO', 'GR', 'TR', 'RU', 'EU', 'EU-Central',
      ]) {
        expect(classifyRegionGroup(code)).toBe('欧美');
      }

      for (const code of ['BR', 'CL', 'AR', 'CO', 'PE', 'AE', 'IL', 'SA', 'EG', 'KE', 'ZA', 'XX']) {
        expect(classifyRegionGroup(code)).toBe('其他');
      }
    });

    it('computes percentiles, grades, and routingLabel consistently', () => {
      expect(computeNearestRankPercentile([], 50)).toBeNull();
      expect(computeNearestRankPercentile([42], 50)).toBe(42);
      expect(computeNearestRankPercentile([42], 95)).toBe(42);
      const vals = Array.from({ length: 20 }, (_, i) => (i + 1) * 10); // 10..200
      expect(computeNearestRankPercentile(vals, 50)).toBe(100);
      expect(computeNearestRankPercentile(vals, 95)).toBe(190);

      expect(computeProbeGrade(200, 80)).toBe('good');
      expect(computeProbeGrade(200, 81)).toBe('fair');
      expect(computeProbeGrade(302, 220)).toBe('fair');
      expect(computeProbeGrade(200, 221)).toBe('poor');
      expect(computeProbeGrade(503, 10)).toBe('down');
      expect(computeProbeGrade(0, 0)).toBe('down');
      expect(computeLatencyGrade(null)).toBe('down');

      expect(computeRoutingLabel('tencent-cat', 'CN-East', 'TC-EDGE')).toBe('腾讯云边缘');
      expect(computeRoutingLabel('globalping', 'CN-North', 'HIT')).toBe('腾讯云边缘 (HIT)');
      expect(computeRoutingLabel('globalping', 'CN-North', null)).toBe('腾讯云边缘');
      expect(computeRoutingLabel('globalping', 'SG', 'HIT')).toBe('CF Edge (HIT)');
      expect(computeRoutingLabel('globalping', 'US-West', null)).toBe('CF Edge');
    });
  });

  describe('aggregateProbeSamples & downsampleNodeHistoryPoints', () => {
    it('aggregates samples into summary, latestByNode, regionAverages, and timeseries', () => {
      const fromMs = Date.UTC(2026, 11, 9, 0, 0, 0);
      const toMs = Date.UTC(2026, 11, 9, 6, 0, 0);
      const samples: ProbeSampleRecord[] = [
        {
          id: 's1',
          provider: 'tencent-cat',
          targetHost: 'cdn.marktion.cn',
          region: 'CN-East',
          city: '上海',
          isp: '电信',
          statusCode: 200,
          dnsMs: 5,
          tcpMs: 8,
          tlsMs: 10,
          ttfbMs: 30,
          totalMs: 45,
          cacheStatus: 'TC-EDGE',
          resolvedIp: '1.1.1.1',
          checkedAt: fromMs + 10 * 60 * 1000,
        },
        {
          id: 's2',
          provider: 'tencent-cat',
          targetHost: 'cdn.marktion.cn',
          region: 'CN-East',
          city: '上海',
          isp: '电信',
          statusCode: 502,
          dnsMs: 5,
          tcpMs: 8,
          tlsMs: null,
          ttfbMs: 0,
          totalMs: 120,
          cacheStatus: null,
          resolvedIp: '1.1.1.1',
          checkedAt: fromMs + 70 * 60 * 1000,
        },
        {
          id: 's3',
          provider: 'globalping',
          targetHost: 'cdn.marktion.cn',
          region: 'BR',
          city: 'Sao Paulo',
          isp: 'Vivo',
          statusCode: 200,
          dnsMs: 15,
          tcpMs: 20,
          tlsMs: 25,
          ttfbMs: 180,
          totalMs: 240,
          cacheStatus: 'HIT',
          resolvedIp: '104.21.1.2',
          checkedAt: fromMs + 75 * 60 * 1000,
        },
      ];

      const res = aggregateProbeSamples({
        samples,
        range: '6h',
        scope: 'all',
        fromMs,
        toMs,
        bucketMs: HOUR_MS,
        availableWindow: { minCheckedAt: fromMs, maxCheckedAt: toMs, totalSamples: 10 },
      });

      expect(res.window).toEqual({
        fromMs,
        toMs,
        bucketMs: HOUR_MS,
        totalSamples: 3,
        okSamples: 2,
      });
      expect(res.summary).toEqual({
        avgTtfbMs: 105,
        p50TtfbMs: 30,
        p95TtfbMs: 180,
        avgTotalMs: 143,
        availabilityPct: 66.67,
        nodeCount: 2,
        sampleCount: 3,
      });
      expect(res.regionAverages.map((r) => r.group)).toEqual(['中国内地', '其他']);
      expect(res.regionAverages[0]).toMatchObject({
        group: '中国内地',
        sampleCount: 2,
        okCount: 1,
        availabilityPct: 50,
        avgTtfbMs: 30,
        p50TtfbMs: 30,
        p95TtfbMs: 30,
        minTtfbMs: 30,
        maxTtfbMs: 30,
      });
      expect(res.timeseries).toHaveLength(2);
      expect(res.timeseries[1]!.byGroup['其他']?.avgTtfbMs).toBe(180);

      const shNode = res.latestByNode.find((n) => n.city === '上海')!;
      expect(shNode.id).toBe('s2');
      expect(shNode.grade).toBe('down');
      expect(shNode.avgGrade).toBe('good');
      expect(shNode.sampleCount).toBe(2);
      expect(shNode.okCount).toBe(1);
      expect(shNode.availabilityPct).toBe(50);
    });

    it('preserves first, last, and peak points when downsampling node history', () => {
      const fromMs = fixedNow - 10 * HOUR_MS;
      const samples: ProbeSampleRecord[] = Array.from({ length: 100 }, (_, i) => ({
        id: `nh-${i}`,
        provider: 'globalping',
        targetHost: 'cdn.marktion.cn',
        region: 'SG',
        city: 'Singapore',
        isp: 'Cloudflare',
        statusCode: 200,
        dnsMs: 5,
        tcpMs: 10,
        tlsMs: 12,
        ttfbMs: i === 37 ? 999 : 30 + (i % 10),
        totalMs: i === 37 ? 1100 : 50 + (i % 10),
        cacheStatus: 'HIT',
        resolvedIp: '104.21.0.1',
        checkedAt: fromMs + i * 60_000,
      }));

      const downsampled = downsampleNodeHistoryPoints(samples, 20);
      expect(downsampled).toHaveLength(20);
      expect(downsampled[0]!.id).toBe('nh-0');
      expect(downsampled[19]!.id).toBe('nh-99');
      expect(downsampled.some((p) => p.id === 'nh-37' && p.ttfbMs === 999)).toBe(true);
      for (let i = 1; i < downsampled.length; i++) {
        expect(downsampled[i]!.checkedAt).toBeGreaterThan(downsampled[i - 1]!.checkedAt);
      }

      const query = parseNodeHistoryQuery({
        region: 'SG',
        city: 'Singapore',
        from: String(fromMs),
        to: String(fixedNow),
        limit: '20',
        nowMs: fixedNow,
      });
      const history = aggregateNodeHistory({ samples, query });
      expect(history.stats.sampleCount).toBe(100);
      expect(history.stats.maxTtfbMs).toBe(999);
      expect(history.points).toHaveLength(20);
      expect(history.points.some((p) => p.ttfbMs === 999)).toBe(true);
    });
  });
});
