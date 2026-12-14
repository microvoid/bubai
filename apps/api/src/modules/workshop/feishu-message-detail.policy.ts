import { Injectable } from '@nestjs/common';
import {
  CARD_EMBEDDED_PLACEHOLDER,
  FeishuContentParser,
  cardContentHasUpgradeFallback,
  isPureCardUpgradeFallback,
  mergeCardText,
  unwrapUserDslContent,
  type FeishuExtractOptions,
  type FeishuExtractedPayload,
  type FeishuMediaRef,
  type FeishuMention,
} from './feishu-content.policy.js';
import {
  FeishuForwardedRendererPolicy,
  buildForwardedTreeNodes,
  renderForwardedXml,
  type FeishuUserNameResolver,
  type RawFeishuForwardedItem,
} from './feishu-forwarded-renderer.policy.js';
import type { FeishuApiClient, FeishuCredentials } from './feishu-media.service.js';
import { FeishuProtocol } from './feishu-protocol.policy.js';

export type { FeishuUserNameResolver };

export interface ExpandMergeForwardOptions {
  maxDepth?: number;
  resolveUserName?: FeishuUserNameResolver;
}

export interface RawFeishuMessageItem extends RawFeishuForwardedItem {
  create_time?: string | number;
  update_time?: string | number;
  deleted?: boolean;
}

export interface FeishuMessageDetailResult {
  items: RawFeishuMessageItem[];
}

export interface EnrichableHistoryItem {
  externalMessageId: string;
  senderExternalId?: string;
  senderName?: string;
  msgType?: string;
  rawContent?: string;
  mentions?: FeishuMention[];
  content: string;
  createdAtMs?: number;
  isQuotedParent?: boolean;
  mediaRefs: FeishuMediaRef[];
}

const HISTORY_MAX_AGE_MS = 24 * 60 * 60 * 1000;

@Injectable()
export class FeishuMessageDetailPolicy {
  static parseTimestampMs(raw: string | number | undefined): number | undefined {
    if (raw === undefined || raw === null || raw === '') return undefined;
    const num = typeof raw === 'number' ? raw : Number(raw);
    if (!Number.isFinite(num) || num <= 0) return undefined;
    return num < 1e12 ? Math.floor(num * 1000) : Math.floor(num);
  }

  static parseHistoryItem(params: {
    raw: RawFeishuMessageItem;
    currentMessageId: string;
    triggerMs?: number;
    botOpenId?: string | null;
    appId: string;
    parentId?: string;
    rootId?: string;
    skipParentId?: string;
    mentionNames: Map<string, string>;
  }): EnrichableHistoryItem | null {
    const { raw, currentMessageId, triggerMs, botOpenId, appId, parentId, rootId, skipParentId, mentionNames } = params;
    if (raw.deleted === true || raw.msg_type === 'system') return null;
    const messageId = typeof raw.message_id === 'string' ? raw.message_id.trim() : '';
    if (!messageId || messageId === currentMessageId || (skipParentId && messageId === skipParentId)) {
      return null;
    }

    const senderExternalId =
      typeof raw.sender?.id === 'string' && raw.sender.id.trim() ? raw.sender.id.trim() : undefined;
    const senderType =
      typeof raw.sender?.sender_type === 'string' ? raw.sender.sender_type.trim() : '';
    const isSelfAppMessage =
      senderType === 'app' &&
      Boolean(senderExternalId && (senderExternalId === appId || (botOpenId && senderExternalId === botOpenId)));
    const isPinnedAncestor =
      (Boolean(parentId) && messageId === parentId) || (Boolean(rootId) && messageId === rootId);
    if (isSelfAppMessage && !isPinnedAncestor) return null;

    const createdAtMs = FeishuMessageDetailPolicy.parseTimestampMs(raw.create_time);
    if (triggerMs && createdAtMs && triggerMs - createdAtMs > HISTORY_MAX_AGE_MS) return null;

    for (const m of raw.mentions ?? []) {
      const id = FeishuContentParser.resolveMentionOpenId(m);
      const name = m.name?.trim();
      if (id && name) mentionNames.set(id, name);
    }

    const rawContent = raw.body?.content ?? raw.content;
    const extracted = FeishuProtocol.extractMessagePayload(raw.msg_type, rawContent, {
      mentions: raw.mentions,
      botOpenId,
    });
    if (!extracted.text && extracted.mediaRefs.length === 0) return null;

    const senderName =
      typeof raw.sender?.sender_name === 'string' && raw.sender.sender_name.trim()
        ? raw.sender.sender_name.trim()
        : undefined;

    return {
      externalMessageId: messageId,
      senderExternalId,
      ...(senderName ? { senderName } : {}),
      msgType: raw.msg_type,
      rawContent,
      mentions: raw.mentions,
      content: extracted.text,
      createdAtMs,
      mediaRefs: extracted.mediaRefs,
    };
  }

  static async fetchMessageDetail(
    client: FeishuApiClient,
    creds: FeishuCredentials,
    messageId: string,
    options?: { userCardContent?: boolean },
  ): Promise<FeishuMessageDetailResult> {
    const token = await client.fetchTenantAccessToken(creds.appId, creds.appSecret, creds.domain);
    const qs = new URLSearchParams({ with_sender_name: 'true' });
    if (options?.userCardContent) qs.set('card_msg_content_type', 'user_card_content');
    const url = `${FeishuProtocol.apiBase(creds.domain)}/open-apis/im/v1/messages/${encodeURIComponent(messageId)}?${qs.toString()}`;
    const parsed = await FeishuProtocol.parseFeishuApiResponse(
      await client.getFetch()(url, { headers: { Authorization: `Bearer ${token}` } }),
    );
    if (!parsed.ok || !parsed.data) {
      throw new Error(
        `Feishu message detail failed (HTTP ${parsed.status}, code=${parsed.code ?? 'unknown'}): ${parsed.msg || 'failed'}`,
      );
    }
    const items = Array.isArray(parsed.data.items)
      ? (parsed.data.items as RawFeishuMessageItem[])
      : [parsed.data as unknown as RawFeishuMessageItem];
    return { items };
  }

  static async expandMergeForward(
    client: FeishuApiClient,
    creds: FeishuCredentials,
    rootMessageId: string,
    maxDepthOrOptions: number | ExpandMergeForwardOptions = 5,
    extraOptions?: { resolveUserName?: FeishuUserNameResolver },
  ): Promise<FeishuExtractedPayload> {
    const maxDepth =
      typeof maxDepthOrOptions === 'number' ? maxDepthOrOptions : (maxDepthOrOptions.maxDepth ?? 5);
    const resolveUserName =
      typeof maxDepthOrOptions === 'number'
        ? extraOptions?.resolveUserName
        : (maxDepthOrOptions.resolveUserName ?? extraOptions?.resolveUserName);

    let detail: FeishuMessageDetailResult;
    try {
      detail = await FeishuMessageDetailPolicy.fetchMessageDetail(client, creds, rootMessageId, {
        userCardContent: true,
      });
    } catch {
      try {
        detail = await FeishuMessageDetailPolicy.fetchMessageDetail(client, creds, rootMessageId, {
          userCardContent: false,
        });
      } catch {
        return { text: '[合并转发消息]', mediaRefs: [] };
      }
    }

    const allItems: RawFeishuMessageItem[] = detail.items.map((item) => ({
      ...item,
      ...(item.body ? { body: { ...item.body } } : {}),
    }));

    await Promise.all(
      allItems
        .filter((m) => {
          const content = m.body?.content ?? m.content ?? '';
          return (
            m.msg_type === 'interactive' &&
            Boolean(m.message_id) &&
            cardContentHasUpgradeFallback(content)
          );
        })
        .map(async (m) => {
          try {
            const real = await FeishuMessageDetailPolicy.fetchMessageDetail(
              client,
              creds,
              m.message_id!,
              { userCardContent: true },
            );
            const content = real.items[0]?.body?.content ?? real.items[0]?.content;
            if (
              content &&
              !isPureCardUpgradeFallback(content) &&
              !isPureCardUpgradeFallback(
                FeishuContentParser.extractMessagePayload('interactive', content).text,
              )
            ) {
              m.body = { ...(m.body ?? {}), content };
            }
          } catch {
            // Cross-tenant or unavailable sub-card: keep simplified shape
          }
        }),
    );

    const { nodes, mediaRefs } = buildForwardedTreeNodes(allItems, rootMessageId, maxDepth);
    if (nodes.length === 0) return { text: '[合并转发消息]', mediaRefs: [] };
    if (resolveUserName) {
      await FeishuForwardedRendererPolicy.backfillForwardedNodeNames(nodes, resolveUserName);
    }
    return { text: renderForwardedXml(nodes), mediaRefs };
  }

  static async resolveInteractiveCard(
    client: FeishuApiClient,
    creds: FeishuCredentials,
    messageId: string,
    options?: FeishuExtractOptions,
  ): Promise<FeishuExtractedPayload | null> {
    const [aRes, bRes] = await Promise.all([
      FeishuMessageDetailPolicy.fetchMessageDetail(client, creds, messageId, {
        userCardContent: false,
      }).catch(() => null),
      FeishuMessageDetailPolicy.fetchMessageDetail(client, creds, messageId, {
        userCardContent: true,
      }).catch(() => null),
    ]);
    const aContent = aRes?.items[0]?.body?.content ?? aRes?.items[0]?.content;
    const bContent = bRes?.items[0]?.body?.content ?? bRes?.items[0]?.content;
    if (!aContent && !bContent) return null;

    const parsedA = aContent
      ? FeishuContentParser.extractMessagePayload('interactive', aContent, options)
      : null;
    const parsedB = bContent
      ? FeishuContentParser.extractMessagePayload('interactive', bContent, options)
      : null;

    const mergedRaw = mergeCardText(parsedA?.text ?? '', parsedB?.text ?? '');
    const text = !mergedRaw
      ? ''
      : isPureCardUpgradeFallback(mergedRaw)
        ? CARD_EMBEDDED_PLACEHOLDER
        : mergedRaw;

    let mediaRefs: FeishuMediaRef[] = [];
    if (parsedB && !isPureCardUpgradeFallback(parsedB.text)) {
      mediaRefs = parsedB.mediaRefs;
    } else if (parsedA && !isPureCardUpgradeFallback(parsedA.text)) {
      mediaRefs = parsedA.mediaRefs;
    }

    if (!text && mediaRefs.length === 0) return null;
    return { text: text || CARD_EMBEDDED_PLACEHOLDER, mediaRefs };
  }

  static async resolveTriggerPayload(
    client: FeishuApiClient,
    creds: FeishuCredentials,
    params: {
      messageId: string;
      messageType?: string;
      rawContent?: string;
      triggerText: string;
      triggerMediaRefs: FeishuMediaRef[];
      mentions?: FeishuMention[];
      botOpenId?: string | null;
      resolveUserName?: FeishuUserNameResolver;
    },
  ): Promise<FeishuExtractedPayload> {
    let messageType = params.messageType;
    let rawContent = params.rawContent;
    let text = params.triggerText;
    let mediaRefs = params.triggerMediaRefs;
    const extractOpts: FeishuExtractOptions = {
      mentions: params.mentions,
      botOpenId: params.botOpenId,
    };

    if (messageType === 'nonsupport') {
      const detail = await FeishuMessageDetailPolicy.fetchMessageDetail(
        client,
        creds,
        params.messageId,
        { userCardContent: true },
      )
        .catch(() =>
          FeishuMessageDetailPolicy.fetchMessageDetail(client, creds, params.messageId, {
            userCardContent: false,
          }),
        )
        .catch(() => null);
      const realMsg = detail?.items[0];
      const realType = realMsg?.msg_type;
      const realContent = realMsg?.body?.content ?? realMsg?.content;
      if (realType && realType !== 'nonsupport' && realContent !== undefined) {
        messageType = realType;
        rawContent = realContent;
        const reExtracted = FeishuContentParser.extractMessagePayload(
          messageType,
          rawContent,
          extractOpts,
        );
        text = reExtracted.text;
        mediaRefs = reExtracted.mediaRefs;
      }
    }

    if (messageType === 'merge_forward') {
      return FeishuMessageDetailPolicy.expandMergeForward(client, creds, params.messageId, {
        resolveUserName: params.resolveUserName,
      });
    }

    if (messageType === 'interactive') {
      const normalizedRaw = rawContent ? (unwrapUserDslContent(rawContent) ?? rawContent) : '';
      if (cardContentHasUpgradeFallback(text) || cardContentHasUpgradeFallback(normalizedRaw)) {
        const resolved = await FeishuMessageDetailPolicy.resolveInteractiveCard(
          client,
          creds,
          params.messageId,
          extractOpts,
        );
        if (resolved) return resolved;
        if (isPureCardUpgradeFallback(text)) {
          return { text: CARD_EMBEDDED_PLACEHOLDER, mediaRefs: [] };
        }
      }
    }

    return { text, mediaRefs };
  }

  static async enrichHistoryItems(
    client: FeishuApiClient,
    creds: FeishuCredentials,
    items: EnrichableHistoryItem[],
    botOpenId: string | null | undefined,
    resolveUserName?: FeishuUserNameResolver,
  ): Promise<void> {
    await Promise.all(
      items.map(async (item) => {
        if (item.msgType === 'merge_forward') {
          const expanded = await FeishuMessageDetailPolicy.expandMergeForward(
            client,
            creds,
            item.externalMessageId,
            { resolveUserName },
          );
          item.content = expanded.text;
          item.mediaRefs = expanded.mediaRefs;
          return;
        }
        if (item.msgType === 'interactive') {
          const normalizedRaw = item.rawContent
            ? (unwrapUserDslContent(item.rawContent) ?? item.rawContent)
            : '';
          if (
            cardContentHasUpgradeFallback(item.content) ||
            cardContentHasUpgradeFallback(normalizedRaw)
          ) {
            const resolved = await FeishuMessageDetailPolicy.resolveInteractiveCard(
              client,
              creds,
              item.externalMessageId,
              { mentions: item.mentions, botOpenId },
            );
            if (resolved) {
              item.content = resolved.text;
              item.mediaRefs = resolved.mediaRefs;
            } else if (isPureCardUpgradeFallback(item.content)) {
              item.content = CARD_EMBEDDED_PLACEHOLDER;
              item.mediaRefs = [];
            }
          }
        }
      }),
    );
  }
}
