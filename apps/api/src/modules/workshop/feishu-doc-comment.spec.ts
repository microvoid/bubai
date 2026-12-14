import { describe, expect, it, vi } from 'vitest';
import { FeishuBridgeAdapter } from './feishu-bridge.adapter.js';
import { FeishuContextService } from './feishu-context.service.js';
import { FeishuDocCommentPolicy } from './feishu-doc-comment.policy.js';
import { FeishuDocCommentService, type FeishuDocCommentClient } from './feishu-doc-comment.service.js';
import type { FeishuCredentials } from './feishu-media.service.js';
import type { ImBridgeInstallationContext } from './im-bridge-adapter.interface.js';

const CREDS: FeishuCredentials = { appId: 'cli_doc_unit', appSecret: 'sec_doc_unit', domain: 'feishu' };

function makeClient(fetchFn: typeof fetch, botOpenId: string | null = 'ou_bot_1'): FeishuDocCommentClient {
  let cached: string | null = null;
  return {
    getFetch: () => fetchFn,
    fetchTenantAccessToken: vi.fn(async () => 't-unit-token'),
    getCachedBotOpenId: () => cached,
    resolveBotOpenId: vi.fn(async () => {
      cached = botOpenId;
      return botOpenId;
    }),
  };
}

describe('FeishuDocCommentPolicy', () => {
  it('encodes and parses valid doc comment chat/message IDs across all allowed file types and rejects injections', () => {
    for (const ft of ['doc', 'docx', 'sheet', 'bitable', 'slides', 'file', 'apps'] as const) {
      const chatId = FeishuDocCommentPolicy.encodeChatId(ft, 'doxcn_Token-1.0');
      expect(chatId).toBe(`doc_comment:${ft}:doxcn_Token-1.0`);
      expect(FeishuDocCommentPolicy.isDocCommentChatId(chatId)).toBe(true);
      expect(FeishuDocCommentPolicy.parseChatId(chatId)).toEqual({ fileType: ft, fileToken: 'doxcn_Token-1.0' });
    }

    const msgId = FeishuDocCommentPolicy.encodeMessageId('cmt_123', 'rep_456');
    expect(msgId).toBe('doc_comment:cmt_123:rep_456');
    expect(FeishuDocCommentPolicy.parseMessageId(msgId)).toEqual({ commentId: 'cmt_123', replyId: 'rep_456' });
    expect(FeishuDocCommentPolicy.isDocCommentMessageId(msgId)).toBe(true);
    expect(FeishuDocCommentPolicy.isDocCommentMessageId('om_normal_msg')).toBe(false);

    // Reject illegal file types and injection characters
    expect(FeishuDocCommentPolicy.parseChatId('doc_comment:folder:abc')).toBeNull();
    expect(FeishuDocCommentPolicy.parseChatId('doc_comment:docx:abc:extra')).toBeNull();
    expect(FeishuDocCommentPolicy.parseChatId('doc_comment:docx:../etc')).toBeNull();
    expect(FeishuDocCommentPolicy.parseChatId('doc_comment:docx:tok?a=1')).toBeNull();
    expect(FeishuDocCommentPolicy.parseChatId('doc_comment:docx:tok#frag')).toBeNull();
    expect(FeishuDocCommentPolicy.parseChatId('doc_comment:docx:tok with space')).toBeNull();
    expect(FeishuDocCommentPolicy.parseChatId(`doc_comment:docx:${'a'.repeat(129)}`)).toBeNull();
    expect(FeishuDocCommentPolicy.parseMessageId('doc_comment:cmt/1:rep_1')).toBeNull();
    expect(FeishuDocCommentPolicy.parseMessageId('doc_comment:cmt_1:rep:2')).toBeNull();
  });

  it('validates event envelopes for both Webhook and WS shapes and blocks app_id mismatch / bad tokens', () => {
    const webhookRes = FeishuDocCommentPolicy.parseEventEnvelope(
      {
        header: { app_id: 'cli_a', event_type: 'drive.notice.comment_add_v1' },
        event: {
          notice_meta: {
            file_type: 'docx',
            file_token: 'doxcn123',
            from_user_id: { open_id: 'ou_alice' },
            notice_type: 'add_comment',
          },
          comment_id: 'cmt_1',
          reply_id: 'rep_1',
          is_mentioned: true,
        },
      },
      'cli_a',
    );
    expect(webhookRes).toEqual({
      ok: true,
      envelope: expect.objectContaining({
        appId: 'cli_a',
        fileType: 'docx',
        fileToken: 'doxcn123',
        commentId: 'cmt_1',
        replyId: 'rep_1',
        noticeType: 'add_comment',
        isMentioned: true,
        fromOpenId: 'ou_alice',
      }),
    });

    const mismatch = FeishuDocCommentPolicy.parseEventEnvelope(
      {
        app_id: 'cli_other',
        notice_meta: { file_type: 'docx', file_token: 'doxcn123', notice_type: 'add_comment' },
        comment_id: 'cmt_1',
      },
      'cli_a',
    );
    expect(mismatch).toEqual({ ok: false, reason: 'app_id_mismatch' });

    const badToken = FeishuDocCommentPolicy.parseEventEnvelope({
      notice_meta: { file_type: 'docx', file_token: 'doxcn:inject', notice_type: 'add_comment' },
      comment_id: 'cmt_1',
    });
    expect(badToken).toEqual({ ok: false, reason: 'invalid_doc_comment_file_token' });

    const badFileType = FeishuDocCommentPolicy.parseEventEnvelope({
      notice_meta: { file_type: 'wiki_invalid', file_token: 'doxcn123', notice_type: 'add_comment' },
      comment_id: 'cmt_1',
    });
    expect(badFileType).toEqual({ ok: false, reason: 'invalid_doc_comment_file_type' });
  });

  it('extracts reply elements, strips bot @mention, resolves other mentions, and falls back to [评论图片]', () => {
    const userNames = new Map([['ou_alice', 'Alice']]);
    const extracted = FeishuDocCommentPolicy.extractReplyContent(
      {
        content: {
          elements: [
            { type: 'person', person: { user_id: 'ou_bot' } },
            { type: 'text_run', text_run: { text: ' 请和 ' } },
            { type: 'person', person: { user_id: 'ou_alice' } },
            { type: 'text_run', text_run: { text: ' 一起看 ' } },
            { type: 'docs_link', docs_link: { url: 'https://acme.feishu.cn/docx/doxcnRef' } },
          ],
        },
      },
      { botOpenId: 'ou_bot', userNames },
    );
    expect(extracted.text).toBe('请和 @Alice 一起看 https://acme.feishu.cn/docx/doxcnRef');
    expect(extracted.mentionsBot).toBe(true);
    expect(extracted.mentionsOtherPerson).toBe(true);

    const imgOnly = FeishuDocCommentPolicy.extractReplyContent(
      {
        content: { elements: [{ type: 'person', person: { user_id: 'ou_bot' } }] },
        extra: { image_list: ['img_token_1'] },
      },
      { botOpenId: 'ou_bot' },
    );
    expect(imgOnly.text).toBe('[评论图片]');
    expect(imgOnly.hasImageFallback).toBe(true);
  });

  it('attaches doc title/url and selection quote to contextMessages[0] or trigger message when no history', () => {
    const header = FeishuDocCommentPolicy.buildCommentHeader({
      title: 'Q4 PRD',
      url: 'https://acme.feishu.cn/docx/doxcnPRD',
      isWhole: false,
      quote: '首行划词\n次行划词',
    });
    expect(header).toBe('[飞书文档] Q4 PRD (https://acme.feishu.cn/docx/doxcnPRD)\n> 划词引用：首行划词\n> 次行划词');

    const wholeHeader = FeishuDocCommentPolicy.buildCommentHeader({
      title: 'Q4 PRD',
      isWhole: true,
      quote: 'should be omitted',
    });
    expect(wholeHeader).toBe('[飞书文档] Q4 PRD');

    const noHistory = FeishuDocCommentPolicy.attachHeaderToContext(header, '请润色这段', []);
    expect(noHistory.content).toBe(`${header}\n\n请润色这段`);
    expect(noHistory.contextMessages).toEqual([]);

    const withHistory = FeishuDocCommentPolicy.attachHeaderToContext(header, '继续补充', [
      { externalMessageId: 'doc_comment:c1:r1', content: '第一条评论' },
      { externalMessageId: 'doc_comment:c1:r2', content: '第二条回复' },
    ]);
    expect(withHistory.content).toBe('继续补充');
    expect(withHistory.contextMessages[0]?.content).toBe(`${header}\n\n第一条评论`);
    expect(withHistory.contextMessages[1]?.content).toBe('第二条回复');
  });

  it('formats outbound markdown, builds docs_link only for Feishu/Lark domains, and chunks >3500 chars up to 3 replies', () => {
    expect(FeishuDocCommentPolicy.isFeishuDocsUrl('https://acme.feishu.cn/docx/doxcn1')).toBe(true);
    expect(FeishuDocCommentPolicy.isFeishuDocsUrl('https://team.larksuite.com/wiki/wik1')).toBe(true);
    expect(FeishuDocCommentPolicy.isFeishuDocsUrl('https://docs.larkoffice.com/sheets/sh1')).toBe(true);
    expect(FeishuDocCommentPolicy.isFeishuDocsUrl('https://internal.feishu.net/doc/d1')).toBe(true);
    expect(FeishuDocCommentPolicy.isFeishuDocsUrl('https://evil-feishu.cn/docx/x')).toBe(false);
    expect(FeishuDocCommentPolicy.isFeishuDocsUrl('https://feishu.cn.evil.com/docx/x')).toBe(false);
    expect(FeishuDocCommentPolicy.isFeishuDocsUrl('https://github.com/org/repo')).toBe(false);

    const formatted = FeishuDocCommentPolicy.formatOutboundText(
      '### 结论\n**重点**：参考 [PRD](https://acme.feishu.cn/docx/doxcn1) 和 [GitHub](https://github.com/org/repo)',
      [{ name: 'report.pdf', mimeType: 'application/pdf', buffer: Buffer.from('pdf') }],
    );
    expect(formatted).not.toContain('###');
    expect(formatted).not.toContain('**');
    expect(formatted).toContain('[附件] report.pdf');

    const built = FeishuDocCommentPolicy.buildReplyElements(formatted);
    expect(built.hasDocsLink).toBe(true);
    expect(built.elements).toEqual([
      { type: 'text_run', text_run: { text: '结论\n重点：参考 PRD ' } },
      { type: 'docs_link', docs_link: { url: 'https://acme.feishu.cn/docx/doxcn1' } },
      {
        type: 'text_run',
        text_run: {
          text: ' 和 GitHub (https://github.com/org/repo)\n\n[附件] report.pdf（飞书文档评论暂不支持直接上传文件，请前往 BubAI 查看）',
        },
      },
    ]);

    const flattened = FeishuDocCommentPolicy.flattenElementsToTextRun(built.elements);
    expect(flattened).toEqual([
      {
        type: 'text_run',
        text_run: {
          text: '结论\n重点：参考 PRD https://acme.feishu.cn/docx/doxcn1 和 GitHub (https://github.com/org/repo)\n\n[附件] report.pdf（飞书文档评论暂不支持直接上传文件，请前往 BubAI 查看）',
        },
      },
    ]);

    // Chunking >3500 chars into max 3 chunks
    const longParas = Array.from({ length: 12 }, (_, i) => `段落${i + 1}：${'内容'.repeat(600)}`).join('\n\n');
    const chunks = FeishuDocCommentPolicy.chunkReplyText(longParas, 3500, 3);
    expect(chunks.length).toBe(3);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(3500);
    expect(chunks[2]).toContain('已截断');
  });
});

describe('FeishuDocCommentService runtime & adapter isolation', () => {
  it('caches metas/batch_query for 10m and silently degrades to fallback title when meta fails', async () => {
    const service = new FeishuDocCommentService(new FeishuContextService());
    let metaCalls = 0;
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/comments/batch_query')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              items: [
                {
                  comment_id: 'cmt_1',
                  is_whole: false,
                  quote: '划词片段',
                  reply_list: {
                    replies: [
                      {
                        reply_id: 'rep_1',
                        user_id: 'ou_u1',
                        content: {
                          elements: [
                            { type: 'person', person: { user_id: 'ou_bot_1' } },
                            { type: 'text_run', text_run: { text: ' 看看这段' } },
                          ],
                        },
                      },
                    ],
                  },
                },
              ],
            },
          }),
          { status: 200 },
        );
      }
      if (url.includes('/metas/batch_query')) {
        metaCalls += 1;
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              metas: [{ doc_token: 'doxcn_meta1', doc_type: 'docx', title: '架构文档', url: 'https://acme.feishu.cn/docx/doxcn_meta1' }],
            },
          }),
          { status: 200 },
        );
      }
      if (url.includes('/contact/v3/users/')) {
        return new Response(JSON.stringify({ code: 0, data: { user: { name: '张三' } } }), { status: 200 });
      }
      return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 });
    }) as typeof fetch;

    const client = makeClient(fetchMock);
    const ev = {
      app_id: CREDS.appId,
      notice_meta: { file_type: 'docx', file_token: 'doxcn_meta1', from_user_id: { open_id: 'ou_u1' }, notice_type: 'add_comment' },
      comment_id: 'cmt_1',
      reply_id: 'rep_1',
      is_mentioned: true,
    };

    const first = await service.parseCommentEvent(client, CREDS, 'inst-1', ev);
    const second = await service.parseCommentEvent(client, CREDS, 'inst-1', ev);
    expect(first.kind).toBe('message');
    expect(second.kind).toBe('message');
    expect(metaCalls).toBe(1);
    if (first.kind === 'message') {
      expect(first.message.externalChatName).toBe('架构文档');
      expect(first.message.senderName).toBe('张三');
      expect(first.message.content).toContain('[飞书文档] 架构文档 (https://acme.feishu.cn/docx/doxcn_meta1)');
      expect(first.message.content).toContain('> 划词引用：划词片段');
    }

    // Fallback title when metas/batch_query fails
    const failFetch = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/metas/batch_query')) return new Response(JSON.stringify({ code: 99991672, msg: 'no scope' }), { status: 403 });
      return fetchMock(input);
    }) as typeof fetch;
    const degraded = await service.parseCommentEvent(makeClient(failFetch), CREDS, 'inst-1', {
      ...ev,
      notice_meta: { ...ev.notice_meta, file_token: 'doxcn_fallback99' },
    });
    expect(degraded.kind).toBe('message');
    if (degraded.kind === 'message') {
      expect(degraded.message.externalChatName).toBe('飞书文档 (docx:doxcn_fa)');
      expect(degraded.message.content).toContain('[飞书文档] 飞书文档 (docx:doxcn_fa)');
    }
    expect(service.getPermissionWarnings('inst-1')).toEqual([]);
  });

  it('bounds has_more pagination to at most 4 pages and tracks all multi-chunk outbound reply IDs against self-loop', async () => {
    const service = new FeishuDocCommentService();
    let replyPageCalls = 0;
    const postedBodies: unknown[] = [];
    let outSeq = 0;

    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method || 'GET').toUpperCase();
      if (url.includes('/comments/batch_query')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              items: [{ comment_id: 'cmt_pg', has_more: true, page_token: 'pt_1', reply_list: { replies: [{ reply_id: 'r0' }] } }],
            },
          }),
          { status: 200 },
        );
      }
      if (url.includes('/comments/cmt_pg/replies') && method === 'GET') {
        replyPageCalls += 1;
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              has_more: true,
              page_token: `pt_${replyPageCalls + 1}`,
              items: [{ reply_id: `r_page_${replyPageCalls}` }],
            },
          }),
          { status: 200 },
        );
      }
      if (url.includes('/comments/cmt_chunk/replies') && method === 'POST') {
        outSeq += 1;
        postedBodies.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ code: 0, data: { reply_id: `bot_chunk_${outSeq}` } }), { status: 200 });
      }
      return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 });
    }) as typeof fetch;

    const client = makeClient(fetchMock);
    const missing = await service.parseCommentEvent(client, CREDS, 'inst-pg', {
      app_id: CREDS.appId,
      notice_meta: { file_type: 'docx', file_token: 'doxcn_pg', from_user_id: { open_id: 'ou_u1' }, notice_type: 'add_reply' },
      comment_id: 'cmt_pg',
      reply_id: 'r_never_found',
      is_mentioned: true,
    });
    expect(missing).toEqual({ kind: 'ignore', reason: 'doc_comment_reply_not_found' });
    expect(replyPageCalls).toBe(4);

    // Multi-chunk send records all chunk reply_ids so none self-loop
    const twoChunkText = `${'甲'.repeat(2200)}\n\n${'乙'.repeat(2200)}`;
    const sent = await service.sendCommentReply(client, CREDS, 'inst-pg', {
      chatId: 'doc_comment:docx:doxcn_pg',
      replyToMessageId: 'doc_comment:cmt_chunk:rep_user',
      content: twoChunkText,
    });
    expect(sent).toEqual({ httpStatus: 200, externalMessageId: 'doc_comment:cmt_chunk:bot_chunk_1' });
    expect(postedBodies).toHaveLength(2);

    for (const rid of ['bot_chunk_1', 'bot_chunk_2']) {
      const loopRes = await service.parseCommentEvent(client, CREDS, 'inst-pg', {
        app_id: CREDS.appId,
        notice_meta: { file_type: 'docx', file_token: 'doxcn_pg', from_user_id: { open_id: 'ou_other' }, notice_type: 'add_reply' },
        comment_id: 'cmt_chunk',
        reply_id: rid,
        is_mentioned: true,
      });
      expect(loopRes).toEqual({ kind: 'ignore', reason: 'bot_comment_reply' });
    }
  });

  it('short-circuits addReaction and removeReaction for doc_comment:* IDs with 0 HTTP calls and 0 warnings', async () => {
    const vault = { getSecret: vi.fn(async () => 'sec_1') };
    const adapter = new FeishuBridgeAdapter(vault as never);
    const fetchMock = vi.fn();
    adapter.setFetchForTest(fetchMock as unknown as typeof fetch);

    const inst: ImBridgeInstallationContext = {
      id: 'inst-rxn',
      organizationId: 'org-1',
      pluginId: 'bub.feishu-bridge',
      botId: 'bot-1',
      configJson: JSON.stringify({ appId: 'cli_rxn' }),
      createdBy: 'u-1',
    };

    expect(await adapter.addReaction(inst, { messageId: 'doc_comment:cmt_1:rep_1', emojiType: 'OnIt' })).toEqual({
      reactionId: null,
    });
    expect(await adapter.removeReaction(inst, { messageId: 'doc_comment:cmt_1:rep_1', reactionId: 'rxn_1' })).toBe(
      false,
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(vault.getSecret).not.toHaveBeenCalled();
    expect(adapter.getPermissionWarnings(inst)).toEqual([]);
  });
});
