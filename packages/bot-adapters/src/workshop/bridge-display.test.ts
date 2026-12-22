import { describe, expect, it } from 'bun:test';
import {
  extractSubstantiveTextFromMessage,
  formatShortExternalChatId,
  isRawExternalChatId,
  parseForwardedMessageContent,
  serializeBridgeChatTitle,
  serializeMessagePreview,
  stripMarkdownForPreview,
} from './bridge-display.js';

describe('workshop bridge unified display serializer', () => {
  it('parses full forwarded_context + forwarded_messages + user_request XML cleanly', () => {
    const xml = [
      '[许星] <forwarded_context>',
      '<forwarded_messages>',
      '  <participants>',
      '    <p id="A" open_id="ou_111" type="user" name="张三" />',
      '    <p id="B" open_id="ou_222" type="user" name="李四" />',
      '  </participants>',
      '  <msg from="A">看看这个 **空画布** 技能推荐 &amp; 状态</msg>',
      '  <msg from="B" type="merged_forward">',
      '    <msg from="A">',
      '      第一行细节',
      '      第二行细节',
      '    </msg>',
      '  </msg>',
      '</forwarded_messages>',
      '</forwarded_context>',
      '',
      '<user_request>',
      '帮我分析一下 **502** 报错和 `CONVERSATION_SKILL_RECOMMENDATIONS`',
      '</user_request>',
    ].join('\n');

    const parsed = parseForwardedMessageContent(xml);
    expect(parsed.hasForwarded).toBe(true);
    expect(parsed.truncated).toBe(false);
    expect(parsed.participantNames).toEqual(['张三', '李四']);
    expect(parsed.leafCount).toBe(2);
    expect(parsed.firstSenderName).toBe('张三');
    expect(parsed.firstSnippet).toContain('看看这个 **空画布** 技能推荐 & 状态');
    expect(parsed.userRequest).toBe('帮我分析一下 **502** 报错和 `CONVERSATION_SKILL_RECOMMENDATIONS`');

    const preview = serializeMessagePreview(xml);
    expect(preview).toBe('[转发] 帮我分析一下 502 报错和 CONVERSATION_SKILL_RECOMMENDATIONS');
    expect(preview).not.toContain('<forwarded_context>');
    expect(preview).not.toContain('**');
    expect(preview).not.toContain('`');
  });

  it('serializes standalone forwarded_messages without user_request and truncated forwarded snippets safely', () => {
    const bareForward = [
      '<forwarded_messages>',
      '  <participants>',
      '    <p id="A" type="user" name="Alice" />',
      '  </participants>',
      '  <msg from="A">排查 **线上回归** 问题</msg>',
      '  <msg from="A">补充日志</msg>',
      '</forwarded_messages>',
    ].join('\n');
    expect(serializeMessagePreview(bareForward)).toBe('[转发 2 条消息] Alice: 排查 线上回归 问题');

    // Counterexample: pre-truncated raw XML string stored or mocked at 140 chars
    const truncated = '<forwarded_context> <forwarded_messa';
    const truncatedParsed = parseForwardedMessageContent(truncated);
    expect(truncatedParsed.hasForwarded).toBe(true);
    expect(truncatedParsed.truncated).toBe(true);
    expect(serializeMessagePreview(truncated)).toBe('[转发消息]');

    // Self-closing empty forwarded block
    expect(serializeMessagePreview('<forwarded_messages />')).toBe('[转发消息]');
  });

  it('does NOT misclassify fenced code blocks discussing forwarded XML as forwarded messages', () => {
    const codeMessage = [
      '请检查下面的 XML 模板：',
      '```xml',
      '<forwarded_context><forwarded_messages /></forwarded_context>',
      '```',
    ].join('\n');

    const parsed = parseForwardedMessageContent(codeMessage);
    expect(parsed.hasForwarded).toBe(false);
    const preview = serializeMessagePreview(codeMessage);
    expect(preview).toContain('请检查下面的 XML 模板');
    expect(preview).not.toContain('<forwarded_context>');
  });

  it('strips markdown formatting while preserving snake_case identifiers', () => {
    expect(
      stripMarkdownForPreview(
        '**结论**：已对照 `origin/master` 命中 CONVERSATION_SKILL_RECOMMENDATIONS.scriptStart 与 [MR !3981](https://example.com)',
      ),
    ).toBe('结论：已对照 origin/master 命中 CONVERSATION_SKILL_RECOMMENDATIONS.scriptStart 与 MR !3981');

    // Truncated bold markers still stripped cleanly
    expect(stripMarkdownForPreview('**结论**：**不是从短剧直接拷贝一份，而...')).toBe(
      '结论：不是从短剧直接拷贝一份，而...',
    );

    // Bridge sender prefix only stripped when matching bridgeSenderName
    expect(
      serializeMessagePreview('[许星] **排查** 接口超时', { bridgeSenderName: '许星' }),
    ).toBe('排查 接口超时');
    expect(
      serializeMessagePreview('[即梦漫画] 流式输出已完成'),
    ).toBe('[即梦漫画] 流式输出已完成');
  });

  it('serializes bridge chat titles deterministically across explicit names, DMs, unnamed groups, and forwarded messages', () => {
    // Tier 1: Explicit non-ID chat name wins
    expect(
      serializeBridgeChatTitle({
        externalChatId: 'oc_569b91dccd3a4b4bfa0601234',
        externalChatName: '即梦短剧发布群',
        chatType: 'group',
        participantNames: ['许星'],
      }),
    ).toBe('即梦短剧发布群');

    // Raw oc_ ID stored as externalChatName is treated as unnamed
    expect(isRawExternalChatId('oc_569b91dccd3a4b4bfa0601234', 'oc_569b91dccd3a4b4bfa0601234')).toBe(true);
    expect(formatShortExternalChatId('oc_569b91dccd3a4b4bfa0601234')).toBe('569b91');

    // Tier 2: DM without externalChatName uses participant name
    expect(
      serializeBridgeChatTitle({
        externalChatId: 'oc_569b91dccd3a4b4bfa0601234',
        externalChatName: null,
        chatType: 'dm',
        participantNames: ['许星'],
        lastMessagePreview: '<forwarded_context> <forwarded_messa',
      }),
    ).toBe('私聊 · 许星');

    // Tier 2: Unnamed multi-person group uses participant list
    expect(
      serializeBridgeChatTitle({
        externalChatId: 'oc_569b91dccd3a4b4bfa0601234',
        externalChatName: 'oc_569b91dccd3a4b4bfa0601234',
        chatType: 'group',
        participantNames: ['许星', '王智勇', '刘汪洋'],
      }),
    ).toBe('许星, 王智勇, 刘汪洋');

    // Tier 3: Unnamed DM with Contact API 403 (no participants) derives topic from forwarded user_request
    expect(
      serializeBridgeChatTitle({
        externalChatId: 'oc_569b91dccd3a4b4bfa0601234',
        externalChatName: null,
        chatType: 'dm',
        participantNames: [],
        fallbackTopic:
          '<forwarded_context><forwarded_messages /></forwarded_context>\n<user_request>排查空画布技能推荐</user_request>',
      }),
    ).toBe('私聊 · 排查空画布技能推荐');

    // Tier 3: Unnamed DM with truncated forwarded preview falls back to clean label, never raw XML or oc_ ID
    const titleFromTruncated = serializeBridgeChatTitle({
      externalChatId: 'oc_569b91dccd3a4b4bfa0601234',
      externalChatName: null,
      chatType: 'dm',
      lastMessagePreview: '<forwarded_context> <forwarded_messa',
    });
    expect(titleFromTruncated).toBe('私聊 · 转发消息');
    expect(titleFromTruncated).not.toContain('oc_569b');
    expect(titleFromTruncated).not.toContain('<forwarded');

    // Tier 4: Unnamed chat with zero messages falls back to compact kind + short ID
    expect(
      serializeBridgeChatTitle(
        {
          externalChatId: 'oc_569b91dccd3a4b4bfa0601234',
          externalChatName: null,
          chatType: 'dm',
        },
        { dm: 'DM' },
      ),
    ).toBe('DM · 569b91');
  });

  it('extracts substantive text from forwarded messages for Channel auto-title', () => {
    expect(
      extractSubstantiveTextFromMessage(
        '<forwarded_context><forwarded_messages><msg from="A">日志细节</msg></forwarded_messages></forwarded_context>\n<user_request>帮我排查线上 502</user_request>',
      ),
    ).toBe('帮我排查线上 502');
    expect(
      extractSubstantiveTextFromMessage(
        '<forwarded_messages><participants><p id="A" name="张三" /></participants><msg from="A">画布技能推荐失效</msg></forwarded_messages>',
      ),
    ).toBe('画布技能推荐失效');
  });
});
