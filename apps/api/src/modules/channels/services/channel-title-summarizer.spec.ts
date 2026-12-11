import { describe, expect, it, vi } from 'vitest';
import { AppConfigService } from '../../../config/app-config.service.js';
import { ChannelNamePolicy } from '../policies/channel-name.policy.js';
import { ChannelTitleSummarizerPolicy } from '../policies/channel-title-summarizer.policy.js';

const { normalizeChannelName, generateUntitledChannelSlug } = ChannelNamePolicy;
const { extractSubstantiveMessageText, buildHeuristicChannelTitle, summarizeChannelTitle } =
  ChannelTitleSummarizerPolicy;

describe('ChannelNamePolicy', () => {
  it('normalizes ASCII, CJK, Korean, Japanese, and accented Unicode names consistently', () => {
    expect(normalizeChannelName('  Hello   World!  ')).toBe('hello-world');
    expect(normalizeChannelName('项目讨论_2026')).toBe('项目讨论_2026');
    expect(normalizeChannelName('日本語 チャンネル!!')).toBe('日本語-チャンネル');
    expect(normalizeChannelName('한국어 채널 테스트')).toBe('한국어-채널-테스트');
    expect(normalizeChannelName('Café & Résumé Über')).toBe('café-résumé-über');
    expect(normalizeChannelName('---foo___bar---')).toBe('foo___bar');
    expect(normalizeChannelName('!!!---   ...')).toBe('');
  });

  it('truncates safely by Unicode code points without trailing hyphens', () => {
    expect(normalizeChannelName('a'.repeat(60))).toHaveLength(48);
    expect(normalizeChannelName('hello-world-extra', 6)).toBe('hello');
    expect(normalizeChannelName('测试频道名称一二三四五六七八九十', 8)).toBe('测试频道名称一二');
    // Astral-plane Han character (surrogate pair in UTF-16)
    const astral = '𠀀𠀁𠀂𠀃𠀄';
    expect(Array.from(normalizeChannelName(astral, 3))).toEqual(['𠀀', '𠀁', '𠀂']);
  });

  it('generates untitled-<hex8> slugs', () => {
    const slugs = new Set(Array.from({ length: 16 }, () => generateUntitledChannelSlug()));
    for (const slug of slugs) {
      expect(slug).toMatch(/^untitled-[0-9a-f]{8}$/);
    }
    expect(slugs.size).toBeGreaterThan(12);
  });
});

describe('ChannelTitleSummarizerPolicy', () => {
  describe('extractSubstantiveMessageText', () => {
    it('strips leading @name and @[TAG] name mentions', () => {
      expect(extractSubstantiveMessageText('@bot 帮我排查登录超时')).toBe('帮我排查登录超时');
      expect(extractSubstantiveMessageText('@[BubAI] dev 帮我修一下登录')).toBe('帮我修一下登录');
      expect(extractSubstantiveMessageText('@[BubAI] dev-bot, @qa: fix CI flake')).toBe(
        'fix CI flake',
      );
      expect(extractSubstantiveMessageText('@[Dreamina] 研发助手：请看下 PR')).toBe('请看下 PR');
    });

    it('returns empty string for pure mentions, whitespace, or punctuation without attachments', () => {
      expect(extractSubstantiveMessageText('')).toBe('');
      expect(extractSubstantiveMessageText('   \n\t  ')).toBe('');
      expect(extractSubstantiveMessageText('... ??? !!! 👍')).toBe('');
      expect(extractSubstantiveMessageText('@bot')).toBe('');
      expect(extractSubstantiveMessageText('@bot   @qa!!!')).toBe('');
      expect(extractSubstantiveMessageText('@[BubAI] dev')).toBe('');
      expect(extractSubstantiveMessageText('@[BubAI] dev ???')).toBe('');
    });

    it('falls back to first substantive attachment filename stem when text has no substance', () => {
      expect(
        extractSubstantiveMessageText('@bot', [
          { id: '1', name: 'Q4-Architecture-Review.pdf', mimeType: 'application/pdf', size: 100 },
        ]),
      ).toBe('Q4-Architecture-Review');

      expect(
        extractSubstantiveMessageText('   ', [
          { name: '---.png' },
          { name: 'folder/错误排查日志_2026.log' },
        ]),
      ).toBe('错误排查日志_2026');

      expect(extractSubstantiveMessageText('@bot', [{ name: 'README' }])).toBe('README');
    });
  });

  describe('buildHeuristicChannelTitle', () => {
    it('strips Chinese polite/request prefixes and produces concise CJK titles', () => {
      expect(buildHeuristicChannelTitle('@[BubAI] dev 请帮我排查登录超时的问题')).toBe(
        '排查登录超时',
      );
      expect(buildHeuristicChannelTitle('你好，麻烦能不能帮我看一下支付回调失败原因。顺便补充日志')).toBe(
        '支付回调失败原因',
      );
      expect(buildHeuristicChannelTitle('请问怎么配置 Redis 集群哨兵模式')).toBe(
        '怎么配置-redis-集群哨兵模式',
      );
      const longTitle = buildHeuristicChannelTitle(
        '我想排查生产环境数据库连接池耗尽导致服务不可用的根本原因与修复方案',
      );
      expect(longTitle).toBeTruthy();
      expect(Array.from(longTitle!).length).toBeLessThanOrEqual(18);
    });

    it('simplifies colloquial verb fillers and trailing redundant suffixes while preserving core meaning', () => {
      // Real E2E case: must keep complete "超时" and never truncate to "-超"
      expect(buildHeuristicChannelTitle('帮我排查一下生产环境 docker pull 超时的问题')).toBe(
        '排查生产环境-docker-pull-超时',
      );
      expect(buildHeuristicChannelTitle('@[BubAI] dev 帮我排查一下生产环境 docker pull 超时的问题')).toBe(
        '排查生产环境-docker-pull-超时',
      );

      // Common verb + 一下/下 & 看下/看一下 simplifications
      expect(buildHeuristicChannelTitle('帮我修复一下 OAuth 登录回调 500 报错的问题')).toBe(
        '修复-oauth-登录回调-500-报错',
      );
      expect(buildHeuristicChannelTitle('请检查一下 GitHub Actions 流水线失败的情况')).toBe(
        '检查-github-actions-流水线失败',
      );
      expect(buildHeuristicChannelTitle('麻烦分析一下 Redis 连接池内存泄漏吧')).toBe(
        '分析-redis-连接池内存泄漏',
      );
      expect(buildHeuristicChannelTitle('帮我优化一下首页 SSR 渲染性能呢')).toBe(
        '优化首页-ssr-渲染性能',
      );
      expect(buildHeuristicChannelTitle('帮我看下 Nginx 反向代理 502 报错吗')).toBe(
        'nginx-反向代理-502-报错',
      );
      expect(buildHeuristicChannelTitle('帮我排查下生产环境 docker pull 超时问题')).toBe(
        '排查生产环境-docker-pull-超时',
      );
      expect(buildHeuristicChannelTitle('线上看下登录回调报错的情况吧')).toBe('线上登录回调报错');
      expect(buildHeuristicChannelTitle('生产环境配置同步一下吧')).toBe('生产环境配置同步');

      // Guard: never corrupt real "下X" compound words or domain nouns
      expect(buildHeuristicChannelTitle('帮我排查下游服务 RPC 调用超时问题')).toBe(
        '排查下游服务-rpc-调用超时',
      );
      expect(buildHeuristicChannelTitle('帮我检查下载文件校验失败问题')).toBe('检查下载文件校验失败');
      expect(buildHeuristicChannelTitle('帮我修复下单接口并发扣减问题')).toBe('修复下单接口并发扣减');
      expect(buildHeuristicChannelTitle('百度贴吧')).toBe('百度贴吧');

      // Guard: never empty out or leave degenerate bare verbs / demonstrative stubs
      expect(buildHeuristicChannelTitle('帮我排查一下问题')).toBe('排查问题');
      expect(buildHeuristicChannelTitle('帮我排查一下这个问题')).toBe('排查这个问题');
      expect(buildHeuristicChannelTitle('检查登录接口有没有问题吗')).toBe('检查登录接口有没有问题');
      expect(buildHeuristicChannelTitle('问题')).toBe('问题');
      expect(buildHeuristicChannelTitle('的问题')).toBe('的问题');
      expect(buildHeuristicChannelTitle('的情况')).toBe('的情况');
      expect(buildHeuristicChannelTitle('一下')).toBe('一下');
      expect(buildHeuristicChannelTitle('看一下')).toBe('看一下');
      expect(buildHeuristicChannelTitle('看下')).toBe('看下');
      expect(buildHeuristicChannelTitle('吧')).toBe('吧');
      expect(buildHeuristicChannelTitle('呢')).toBe('呢');
      expect(buildHeuristicChannelTitle('吗')).toBe('吗');
      expect(buildHeuristicChannelTitle('帮我看一下吧')).toBe('看一下');
    });

    it('truncates long mixed CJK/English titles smartly without orphaned single CJK chars or broken words', () => {
      // Cut hits "-超|时" (2-char CJK fragment <= 3, total 30 <= 32) -> extends cleanly to "-超时"
      expect(
        buildHeuristicChannelTitle('帮我排查一下生产环境 registry docker pull 超时的问题'),
      ).toBe('排查生产环境-registry-docker-pull-超时');

      // Cut hits "-不|可用" (3-char CJK fragment <= 3, total 31 <= 32) -> extends cleanly to "-不可用"
      expect(
        buildHeuristicChannelTitle('帮我排查一下生产环境 registry docker pull 不可用的情况'),
      ).toBe('排查生产环境-registry-docker-pull-不可用');

      // Cut hits "-超|时导致服务不可用" (8-char CJK fragment > 3) -> rolls back cleanly to previous "-"
      const rolledBackLongCjk = buildHeuristicChannelTitle(
        '帮我排查一下生产环境 registry docker pull 超时导致服务不可用',
      );
      expect(rolledBackLongCjk).toBe('排查生产环境-registry-docker-pull');
      expect(rolledBackLongCjk).not.toMatch(/-[\p{Script=Han}]$/u);

      // Cut hits char 32 right at "-超|时" (extending would be 33 > 32) -> rolls back cleanly, <= 32
      const rolledBackAtMaxLen = buildHeuristicChannelTitle(
        '排查 abcdefghijklmnopqrstuvwxyz1 超时',
      );
      expect(rolledBackAtMaxLen).toBe('排查-abcdefghijklmnopqrstuvwxyz1');
      expect(Array.from(rolledBackAtMaxLen!).length).toBeLessThanOrEqual(32);
      expect(rolledBackAtMaxLen).not.toMatch(/-[\p{Script=Han}]$/u);

      // Cut hits mid-Latin token that overflows 32 -> rolls back cleanly instead of emitting "-reg"
      const rolledBackLatin = buildHeuristicChannelTitle(
        '排查生产环境 kubernetes containerd registry timeout',
      );
      expect(rolledBackLatin).toBe('排查生产环境-kubernetes-containerd');
      expect(Array.from(rolledBackLatin!).length).toBeLessThanOrEqual(32);

      // No-space Latin+CJK boundary: short CJK extends, long CJK rolls back cleanly
      expect(buildHeuristicChannelTitle('排查生产环境 registry docker pull超时')).toBe(
        '排查生产环境-registry-docker-pull超时',
      );
      expect(buildHeuristicChannelTitle('排查生产环境 registry docker pull超时导致发布中断')).toBe(
        '排查生产环境-registry-docker-pull',
      );
    });

    it('strips English polite/request prefixes and produces <=5-word kebab-case titles', () => {
      expect(
        buildHeuristicChannelTitle(
          '@dev Please help me debug the Redis timeout issue in production',
        ),
      ).toBe('debug-the-redis-timeout-issue');
      expect(
        buildHeuristicChannelTitle('Could you please fix login redirect loop? Thanks!'),
      ).toBe('fix-login-redirect-loop');
      expect(buildHeuristicChannelTitle('I want to migrate schema to v2')).toBe(
        'migrate-schema-to-v2',
      );
    });

    it('strips code fences, URL protocols, and inline mentions', () => {
      expect(
        buildHeuristicChannelTitle(
          '帮我看看 https://docs.bubai.dev/guide 报错\n```ts\nthrow new Error("boom")\n```',
        ),
      ).toBe('docs-bubai-dev-guide-报错');

      expect(
        buildHeuristicChannelTitle('```sql\nSELECT * FROM channels\n```'),
      ).toBe('select-from-channels');

      expect(buildHeuristicChannelTitle('请 @qa 检查发布流水线')).toBe('检查发布流水线');
    });

    it('returns null for non-substantive input and builds titles from attachments', () => {
      expect(buildHeuristicChannelTitle('@bot ???')).toBeNull();
      expect(
        buildHeuristicChannelTitle('@bot', [{ name: 'Quarterly_Budget_Plan.xlsx' }]),
      ).toBe('quarterly_budget_plan');
    });
  });

  describe('summarizeChannelTitle', () => {
    it('short-circuits without calling fetch when message has no substantive content', async () => {
      const fetchMock = vi.fn();
      const result = await summarizeChannelTitle(
        { content: '@[BubAI] dev   !!!' },
        {
          endpoint: 'https://llm.example.com/v1/chat/completions',
          apiKey: 'sk-test',
          model: 'gpt-4o-mini',
          timeoutMs: 5000,
        },
        fetchMock as unknown as typeof fetch,
      );
      expect(result).toBeNull();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('uses OpenAI-compatible Chat Completions when endpoint and apiKey are configured', async () => {
      const calls: Array<{ url: string; init?: RequestInit }> = [];
      const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        calls.push({ url: String(input), init });
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: '  "#Redis 连接池超时排查"  ' } }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      });

      const result = await summarizeChannelTitle(
        { content: '@dev 请帮我排查生产环境 Redis 连接池频繁超时的问题' },
        {
          endpoint: 'https://llm.example.com/v1/chat/completions',
          apiKey: 'sk-title-key',
          model: 'gpt-4o-mini',
          timeoutMs: 3000,
        },
        fetchMock as unknown as typeof fetch,
      );

      expect(result).toEqual({ title: 'redis-连接池超时排查', source: 'llm' });
      expect(calls).toHaveLength(1);
      expect(calls[0].url).toBe('https://llm.example.com/v1/chat/completions');
      const headers = calls[0].init?.headers as Record<string, string>;
      expect(headers.Authorization).toBe('Bearer sk-title-key');
      const body = JSON.parse(String(calls[0].init?.body)) as Record<string, unknown>;
      expect(body.model).toBe('gpt-4o-mini');
      expect(body.temperature).toBe(0.2);
      expect(body.max_tokens).toBe(40);
      expect(calls[0].init?.signal).toBeDefined();
    });

    it('falls back to heuristic when apiKey is missing, LLM fails, times out, or returns untitled*', async () => {
      // 1. No API key
      const noKeyFetch = vi.fn();
      const noKeyResult = await summarizeChannelTitle(
        { content: 'Please fix websocket reconnect bug' },
        { endpoint: undefined, apiKey: undefined, model: 'gpt-4o-mini', timeoutMs: 5000 },
        noKeyFetch as unknown as typeof fetch,
      );
      expect(noKeyResult).toEqual({ title: 'fix-websocket-reconnect-bug', source: 'heuristic' });
      expect(noKeyFetch).not.toHaveBeenCalled();

      // 2. Non-2xx status
      const errorStatusFetch = vi.fn(async () => new Response('rate limited', { status: 429 }));
      const errorStatusResult = await summarizeChannelTitle(
        { content: '帮我修复 WebSocket 断线重连' },
        {
          endpoint: 'https://llm.example.com/v1/chat/completions',
          apiKey: 'sk-test',
          model: 'gpt-4o-mini',
          timeoutMs: 5000,
        },
        errorStatusFetch as unknown as typeof fetch,
      );
      expect(errorStatusResult).toEqual({ title: '修复-websocket-断线重连', source: 'heuristic' });

      // 3. Thrown timeout/network error
      const throwFetch = vi.fn(async () => {
        throw new DOMException('The operation timed out', 'TimeoutError');
      });
      const throwResult = await summarizeChannelTitle(
        { content: 'Please optimize SQL query plan' },
        {
          endpoint: 'https://llm.example.com/v1/chat/completions',
          apiKey: 'sk-test',
          model: 'gpt-4o-mini',
          timeoutMs: 100,
        },
        throwFetch as unknown as typeof fetch,
      );
      expect(throwResult).toEqual({ title: 'optimize-sql-query-plan', source: 'heuristic' });

      // 4. LLM returns untitled-* or empty -> rejected and falls back
      const untitledFetch = vi.fn(async () =>
        new Response(JSON.stringify({ choices: [{ message: { content: 'untitled-chat' } }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
      const untitledResult = await summarizeChannelTitle(
        { content: 'Please review auth token refresh' },
        {
          endpoint: 'https://llm.example.com/v1/chat/completions',
          apiKey: 'sk-test',
          model: 'gpt-4o-mini',
          timeoutMs: 5000,
        },
        untitledFetch as unknown as typeof fetch,
      );
      expect(untitledResult).toEqual({ title: 'review-auth-token-refresh', source: 'heuristic' });
    });
  });

  describe('AppConfigService.channelAutoTitleConfig', () => {
    const envKeys = [
      'BUBAI_TITLE_LLM_URL',
      'BUBAI_TITLE_LLM_API_KEY',
      'BUBAI_TITLE_LLM_MODEL',
      'BUBAI_TITLE_LLM_TIMEOUT_MS',
      'BUBAI_SMART_GATE_URL',
      'BUBAI_SMART_GATE_API_KEY',
      'BUBAI_SMART_GATE_MODEL',
    ] as const;

    function withEnv<T>(overrides: Partial<Record<(typeof envKeys)[number], string>>, fn: () => T): T {
      const saved: Record<string, string | undefined> = {};
      for (const key of envKeys) {
        saved[key] = process.env[key];
        delete process.env[key];
      }
      for (const [key, val] of Object.entries(overrides)) {
        if (val !== undefined) process.env[key] = val;
      }
      try {
        return fn();
      } finally {
        for (const key of envKeys) {
          if (saved[key] === undefined) delete process.env[key];
          else process.env[key] = saved[key];
        }
      }
    }

    it('prefers BUBAI_TITLE_LLM_* over BUBAI_SMART_GATE_* and falls back cleanly', () => {
      withEnv(
        {
          BUBAI_SMART_GATE_URL: 'https://smart.example.com/v1/chat/completions',
          BUBAI_SMART_GATE_API_KEY: 'sk-smart',
          BUBAI_SMART_GATE_MODEL: 'smart-mini',
        },
        () => {
          const cfg = new AppConfigService().channelAutoTitleConfig;
          expect(cfg).toEqual({
            endpoint: 'https://smart.example.com/v1/chat/completions',
            apiKey: 'sk-smart',
            model: 'smart-mini',
            timeoutMs: 5000,
          });
        },
      );

      withEnv(
        {
          BUBAI_TITLE_LLM_API_KEY: 'sk-title',
          BUBAI_TITLE_LLM_TIMEOUT_MS: '2500',
          BUBAI_SMART_GATE_URL: 'https://smart.example.com/v1/chat/completions',
          BUBAI_SMART_GATE_API_KEY: 'sk-smart',
          BUBAI_SMART_GATE_MODEL: 'smart-mini',
        },
        () => {
          const cfg = new AppConfigService().channelAutoTitleConfig;
          expect(cfg).toEqual({
            endpoint: 'https://api.openai.com/v1/chat/completions',
            apiKey: 'sk-title',
            model: 'gpt-4o-mini',
            timeoutMs: 2500,
          });
        },
      );

      withEnv({}, () => {
        const cfg = new AppConfigService().channelAutoTitleConfig;
        expect(cfg).toEqual({
          endpoint: undefined,
          apiKey: undefined,
          model: 'gpt-4o-mini',
          timeoutMs: 5000,
        });
      });
    });
  });
});
