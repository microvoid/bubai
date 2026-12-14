import { describe, expect, it, vi } from 'vitest';
import {
  CARD_EMBEDDED_PLACEHOLDER,
  CARD_UPGRADE_FALLBACK,
  FeishuProtocol,
  cardContentHasUpgradeFallback,
  isPureCardUpgradeFallback,
  mergeCardText,
  resolvePostBody,
  unwrapParagraphHtmlText,
  unwrapUserDslContent,
} from './feishu-protocol.policy.js';
import {
  ForwardFollowupBuffer,
  composeForwardFollowupContent,
  resolveForwardFollowupWaitMs,
} from './feishu-forward-followup.policy.js';
import {
  buildForwardedTreeNodes,
  renderForwardedXml,
  type ForwardedNode,
} from './feishu-forwarded-renderer.policy.js';

describe('feishu-forwarded-renderer.policy', () => {
  it('renders empty list as self-closing tag', () => {
    expect(renderForwardedXml([])).toBe('<forwarded_messages />');
  });

  it('deduplicates participants, backfills names, escapes attributes, supports nested merged_forward and multiline indent', () => {
    const nodes: ForwardedNode[] = [
      { senderOpenId: 'ou_1', senderType: 'user', content: '第一句' },
      {
        senderOpenId: 'ou_2',
        senderType: 'app',
        senderName: 'Bot <A&B>',
        content: '行一\n行二',
      },
      {
        senderOpenId: 'ou_1',
        senderType: 'user',
        senderName: 'Alice',
        children: [
          { senderOpenId: '', senderType: 'unknown', content: '匿名消息1' },
          { senderOpenId: '', senderType: 'unknown', content: '匿名消息2' },
        ],
      },
    ];
    const xml = renderForwardedXml(nodes);
    expect(xml).toBe(
      [
        '<forwarded_messages>',
        '  <participants>',
        '    <p id="A" open_id="ou_1" type="user" name="Alice" />',
        '    <p id="B" open_id="ou_2" type="app" name="Bot &lt;A&amp;B&gt;" />',
        '    <p id="C" type="unknown" />',
        '    <p id="D" type="unknown" />',
        '  </participants>',
        '  <msg from="A">第一句</msg>',
        '  <msg from="B">',
        '    行一',
        '    行二',
        '  </msg>',
        '  <msg from="A" type="merged_forward">',
        '    <msg from="C">匿名消息1</msg>',
        '    <msg from="D">匿名消息2</msg>',
        '  </msg>',
        '</forwarded_messages>',
      ].join('\n'),
    );
  });

  it('assigns aliases beyond Z (AA, AB) for >26 participants', () => {
    const nodes: ForwardedNode[] = Array.from({ length: 28 }, (_, i) => ({
      senderOpenId: `ou_${i}`,
      senderType: 'user',
      content: `m${i}`,
    }));
    const xml = renderForwardedXml(nodes);
    expect(xml).toContain('<p id="Z" open_id="ou_25" type="user" />');
    expect(xml).toContain('<p id="AA" open_id="ou_26" type="user" />');
    expect(xml).toContain('<p id="AB" open_id="ou_27" type="user" />');
    expect(xml).toContain('<msg from="AA">m26</msg>');
    expect(xml).toContain('<msg from="AB">m27</msg>');
  });

  it('preserves [图片] marker for mixed image+text post inside merge_forward without duplicating existing markers', () => {
    const { nodes, mediaRefs } = buildForwardedTreeNodes(
      [
        {
          message_id: 'om_mf_post_1',
          upper_message_id: 'om_mf_root',
          msg_type: 'post',
          sender: { id: 'ou_dev', sender_type: 'user', sender_name: 'Dev' },
          body: {
            content: JSON.stringify({
              zh_cn: {
                title: '',
                content: [
                  [
                    { tag: 'img', image_key: 'img_bug_shot_1' },
                    { tag: 'text', text: '就这种问题怎么出去的' },
                  ],
                ],
              },
            }),
          },
        },
        {
          message_id: 'om_mf_post_dup',
          upper_message_id: 'om_mf_root',
          msg_type: 'post',
          sender: { id: 'ou_qa', sender_type: 'user', sender_name: 'QA' },
          body: {
            content: JSON.stringify({
              zh_cn: {
                content: [
                  [
                    { tag: 'img', image_key: 'img_bug_shot_2' },
                    { tag: 'text', text: '[图片] 已有标记不重复' },
                  ],
                ],
              },
            }),
          },
        },
      ],
      'om_mf_root',
    );

    expect(nodes[0]?.content).toBe('[图片] 就这种问题怎么出去的');
    expect(nodes[1]?.content).toBe('[图片] 已有标记不重复');
    expect(mediaRefs).toEqual([
      { kind: 'image', key: 'img_bug_shot_1' },
      { kind: 'image', key: 'img_bug_shot_2' },
    ]);
  });
});

describe('feishu-forward-followup.policy', () => {
  it('composes forwarded_context and user_request cleanly', () => {
    expect(composeForwardFollowupContent('  <forwarded_messages />  ', '  帮我总结  ')).toBe(
      '<forwarded_context>\n<forwarded_messages />\n</forwarded_context>\n\n<user_request>\n帮我总结\n</user_request>',
    );
    expect(composeForwardFollowupContent('', 'only followup')).toBe('only followup');
    expect(composeForwardFollowupContent('only seed', '  ')).toBe('only seed');
  });

  it('resolves waitMs with default 2000, explicit 0 disable, upper cap 10000, and invalid fallback', () => {
    expect(resolveForwardFollowupWaitMs(undefined)).toBe(2000);
    expect(resolveForwardFollowupWaitMs({})).toBe(2000);
    expect(resolveForwardFollowupWaitMs({ BUBAI_FEISHU_FORWARD_FOLLOWUP_WAIT_MS: '0' })).toBe(0);
    expect(resolveForwardFollowupWaitMs({ BUBAI_FEISHU_FORWARD_FOLLOWUP_WAIT_MS: '3500' })).toBe(3500);
    expect(resolveForwardFollowupWaitMs({ BUBAI_FEISHU_FORWARD_FOLLOWUP_WAIT_MS: '99999' })).toBe(10_000);
    expect(resolveForwardFollowupWaitMs({ BUBAI_FEISHU_FORWARD_FOLLOWUP_WAIT_MS: '-10' })).toBe(2000);
    expect(resolveForwardFollowupWaitMs({ BUBAI_FEISHU_FORWARD_FOLLOWUP_WAIT_MS: 'abc' })).toBe(2000);
  });

  it('validates installationId, chatId, senderExternalId on take and unrefs timers', async () => {
    vi.useFakeTimers();
    try {
      const buffer = new ForwardFollowupBuffer<string>(50);
      const flushed: string[] = [];
      expect(
        buffer.hold({
          installationId: 'inst-1',
          chatId: 'oc_1',
          senderExternalId: 'ou_alice',
          seedMessageId: 'om_seed_1',
          payload: 'seed-payload',
          flush: (p) => {
            flushed.push(p);
          },
        }),
      ).toBe(true);
      expect(buffer.size).toBe(1);

      // Mismatched installation / chat / sender must NOT take the seed
      expect(
        buffer.take({
          installationId: 'inst-2',
          chatId: 'oc_1',
          senderExternalId: 'ou_alice',
          seedMessageId: 'om_seed_1',
        }),
      ).toBeUndefined();
      expect(
        buffer.take({
          installationId: 'inst-1',
          chatId: 'oc_2',
          senderExternalId: 'ou_alice',
          seedMessageId: 'om_seed_1',
        }),
      ).toBeUndefined();
      expect(
        buffer.take({
          installationId: 'inst-1',
          chatId: 'oc_1',
          senderExternalId: 'ou_bob',
          seedMessageId: 'om_seed_1',
        }),
      ).toBeUndefined();
      expect(buffer.size).toBe(1);

      // Exact match takes and cancels timer
      const taken = buffer.take({
        installationId: 'inst-1',
        chatId: 'oc_1',
        senderExternalId: 'ou_alice',
        seedMessageId: 'om_seed_1',
      });
      expect(taken?.payload).toBe('seed-payload');
      expect(buffer.size).toBe(0);

      await vi.advanceTimersByTimeAsync(100);
      expect(flushed).toEqual([]);

      // Second seed flushes on timeout
      buffer.hold(
        {
          installationId: 'inst-1',
          chatId: 'oc_1',
          senderExternalId: 'ou_alice',
          seedMessageId: 'om_seed_2',
          payload: 'seed-timeout',
          flush: (p) => {
            flushed.push(p);
          },
        },
        40,
      );
      await vi.advanceTimersByTimeAsync(50);
      expect(flushed).toEqual(['seed-timeout']);
      expect(buffer.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('feishu-content.policy upgrades (botmux alignment)', () => {
  it('handles merge_forward, sticker, and audio BEFORE JSON.parse so non-JSON literal never leaks', () => {
    expect(
      FeishuProtocol.extractMessagePayload('merge_forward', 'Merged and Forwarded Message'),
    ).toEqual({ text: '[合并转发消息]', mediaRefs: [] });
    expect(FeishuProtocol.extractMessagePayload('sticker', 'not-json-sticker')).toEqual({
      text: '[贴图]',
      mediaRefs: [],
    });
    expect(FeishuProtocol.extractMessagePayload('audio', 'not-json-audio')).toEqual({
      text: '[语音]',
      mediaRefs: [],
    });
  });

  it('unwraps <p>...</p> edited text and inner <br>/<br/> cleanly without mangling ordinary text containing <p>', () => {
    expect(unwrapParagraphHtmlText('<p>单段编辑文本</p>')).toBe('单段编辑文本');
    expect(unwrapParagraphHtmlText('<p>第一段</p><p>第二段</p>')).toBe('第一段\n第二段');
    expect(unwrapParagraphHtmlText('  <p>A</p>\n<p>B</p>  ')).toBe('A\nB');
    expect(unwrapParagraphHtmlText('<p>第一行<br>第二行<br/>第三行<br />第四行</p>')).toBe(
      '第一行\n第二行\n第三行\n第四行',
    );
    expect(unwrapParagraphHtmlText('<p>段一A<BR/>段一B</p><p>段二</p>')).toBe(
      '段一A\n段一B\n段二',
    );
    // Negative cases: ordinary text mentioning <p> or <br> must NOT be unwrapped
    expect(unwrapParagraphHtmlText('请在 HTML 中写 <p>hello</p> 标签')).toBe(
      '请在 HTML 中写 <p>hello</p> 标签',
    );
    expect(unwrapParagraphHtmlText('保留普通消息中的 <br/> 标签')).toBe(
      '保留普通消息中的 <br/> 标签',
    );
    expect(unwrapParagraphHtmlText('<p>hello</p> trailing')).toBe('<p>hello</p> trailing');
    expect(unwrapParagraphHtmlText('unclosed <p> tag')).toBe('unclosed <p> tag');

    // Works in text JSON and non-JSON fallback BEFORE applyMentions
    expect(
      FeishuProtocol.extractMessagePayload(
        'text',
        JSON.stringify({ text: '<p>@_user_1 /solve 42<br/>补充说明</p>' }),
        {
          botOpenId: 'ou_bot_1',
          mentions: [{ key: '@_user_1', name: 'Bub', id: { open_id: 'ou_bot_1' } }],
        },
      ),
    ).toEqual({ text: '/solve 42\n补充说明', mediaRefs: [] });

    expect(
      FeishuProtocol.extractMessagePayload('text', '<p>非 JSON 兜底</p><p>第二行</p>'),
    ).toEqual({ text: '非 JSON 兜底\n第二行', mediaRefs: [] });
  });

  it('unwraps user_dsl and parses Format A + Format B interactive cards completely', () => {
    const v2Card = {
      schema: '2.0',
      header: {
        title: { content: '线上告警' },
        text_tag_list: [{ text: { content: 'P0' } }, { text: { content: '支付域' } }],
      },
      body: {
        elements: [
          {
            tag: 'div',
            text: { tag: 'lark_md', content: '集群延迟升高' },
            fields: [{ text: { tag: 'lark_md', content: '**服务**: order-api' } }],
          },
          {
            tag: 'table',
            columns: [
              { name: 'svc', display_name: '服务' },
              { name: 'p99', display_name: 'P99' },
            ],
            rows: [{ svc: 'order-api', p99: '920ms' }],
          },
          {
            tag: 'column_set',
            columns: [
              {
                tag: 'column',
                elements: [
                  {
                    tag: 'button',
                    text: { content: '查看监控' },
                    behaviors: [{ type: 'open_url', default_url: 'https://metrics.example.com' }],
                  },
                ],
              },
            ],
          },
          {
            tag: 'action',
            actions: [
              {
                tag: 'button',
                text: { content: '多端链接' },
                multi_url: { url: '', pc_url: 'https://pc.example.com' },
              },
            ],
          },
          { tag: 'img', image_key: 'img_v2_chart', alt: { content: '趋势图' } },
          { tag: 'note', elements: [{ tag: 'plain_text', content: '来自 Argos' }] },
        ],
      },
    };

    const wrapped = JSON.stringify({
      elements: [[{ tag: 'text', text: `${CARD_UPGRADE_FALLBACK}，以查看内容` }]],
      user_dsl: JSON.stringify(v2Card),
    });

    expect(unwrapUserDslContent(wrapped)).toBeTruthy();
    const resB = FeishuProtocol.extractMessagePayload('interactive', wrapped);
    expect(resB.text).toContain('线上告警');
    expect(resB.text).toContain('[标签: P0]');
    expect(resB.text).toContain('[标签: 支付域]');
    expect(resB.text).toContain('集群延迟升高');
    expect(resB.text).toContain('**服务**: order-api');
    expect(resB.text).toContain('| 服务 | P99 |\n| --- | --- |\n| order-api | 920ms |');
    expect(resB.text).toContain('[查看监控](https://metrics.example.com)');
    expect(resB.text).toContain('[多端链接](https://pc.example.com)');
    expect(resB.text).toContain('[图片: 趋势图]');
    expect(resB.text).toContain('来自 Argos');
    expect(resB.mediaRefs).toEqual([{ kind: 'image', key: 'img_v2_chart' }]);

    // Format A simplified array-of-arrays
    const formatARaw = JSON.stringify({
      title: '简版卡片',
      elements: [
        [
          { tag: 'text', text: '查看 ' },
          { tag: 'a', text: 'Trace', href: 'https://trace.example.com/1' },
          { tag: 'img', image_key: 'img_fmt_a' },
          { tag: 'button', text: '详情', url: 'https://detail.example.com' },
        ],
      ],
    });
    const resA = FeishuProtocol.extractMessagePayload('interactive', formatARaw);
    expect(resA.text).toBe('简版卡片\n查看 [Trace](https://trace.example.com/1)\n[详情](https://detail.example.com)');
    expect(resA.mediaRefs).toEqual([{ kind: 'image', key: 'img_fmt_a' }]);
  });

  it('detects upgrade fallbacks and merges Format A + Format B card text cleanly', () => {
    expect(cardContentHasUpgradeFallback(`正文\n${CARD_UPGRADE_FALLBACK}，以查看内容`)).toBe(true);
    expect(isPureCardUpgradeFallback(`[图片 1]${CARD_UPGRADE_FALLBACK}，以查看内容`)).toBe(true);
    expect(isPureCardUpgradeFallback(`讨论 ${CARD_UPGRADE_FALLBACK} 问题`)).toBe(false);

    const textA = `[标签: P1]\n值班人: 张三\n${CARD_UPGRADE_FALLBACK}，以查看内容`;
    const textB = `[卡片: 故障单]\n值班人:\n[查看详情](https://ops.example.com)`;
    const merged = mergeCardText(textA, textB);
    expect(merged).toContain('[卡片: 故障单]');
    expect(merged).toContain('[标签: P1]');
    expect(merged).toContain('值班人: 张三');
    expect(merged).toContain('[查看详情](https://ops.example.com)');
    expect(merged).toContain(CARD_EMBEDDED_PLACEHOLDER);

    // Pure fallback on both sides becomes embedded placeholder
    expect(mergeCardText(`${CARD_UPGRADE_FALLBACK}，以查看内容`, '')).toBe(CARD_EMBEDDED_PLACEHOLDER);
  });

  it('parses post with arbitrary locale key, code_block, file, media, and top-level files', () => {
    const raw = JSON.stringify({
      ko_kr: {
        title: '배포 보고',
        content: [
          [
            { tag: 'text', text: '코드:' },
            { tag: 'code_block', language: 'ts', text: '  const x = 1;\n  return x;\n' },
          ],
          [
            { tag: 'file', file_key: 'file_inline_1', file_name: 'log.txt' },
            { tag: 'media', file_key: 'vid_1', file_name: 'demo.mp4', image_key: 'poster_1' },
          ],
        ],
      },
      files: [
        { file_key: 'file_inline_1', file_name: 'log.txt' },
        { file_key: 'file_top_2', file_name: 'report.pdf' },
      ],
    });
    expect(resolvePostBody(JSON.parse(raw)).title).toBe('배포 보고');
    const res = FeishuProtocol.extractMessagePayload('post', raw);
    expect(res.text).toContain('배포 보고');
    expect(res.text).toContain('```ts\n  const x = 1;\n  return x;\n```');
    expect(res.text).toContain('[文件: log.txt]');
    expect(res.text).toContain('[视频]');
    expect(res.mediaRefs).toEqual([
      { kind: 'file', key: 'file_inline_1', fileName: 'log.txt' },
      { kind: 'file', key: 'vid_1', fileName: 'demo.mp4' },
      { kind: 'file', key: 'file_top_2', fileName: 'report.pdf' },
    ]);
  });
});
