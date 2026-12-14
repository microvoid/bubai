import { Injectable } from '@nestjs/common';
import {
  FeishuContentParser,
  type FeishuMediaRef,
  type FeishuMention,
} from './feishu-content.policy.js';

export type FeishuUserNameResolver = (openId: string) => Promise<string | undefined>;

export interface ForwardedNode {
  /** open_id (or app_id) of the sender. May be empty if Lark omits it. */
  senderOpenId: string;
  senderType: 'user' | 'app' | 'unknown';
  /** Optional human-readable name from with_sender_name=true or Contact API fallback. */
  senderName?: string;
  /** Leaf message text content — present when this is not a nested merged_forward. */
  content?: string;
  /** Children — present when this node IS a nested merged_forward. */
  children?: ForwardedNode[];
}

export interface RawFeishuForwardedItem {
  message_id?: string;
  upper_message_id?: string;
  msg_type?: string;
  body?: { content?: string };
  content?: string;
  sender?: {
    id?: string;
    sender_type?: string;
    id_type?: string;
    sender_name?: string;
  };
  mentions?: FeishuMention[];
}

interface ParticipantInfo {
  alias: string;
  type: 'user' | 'app' | 'unknown';
  name?: string;
}

const BASE_INDENT = '  ';

function xmlEscape(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** A -> Z -> AA -> AB -> ... so participant indexing never runs out. */
function aliasFor(index: number): string {
  let n = index;
  let s = '';
  do {
    s = String.fromCharCode(65 + (n % 26)) + s;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return s;
}

function collectParticipants(
  nodes: ForwardedNode[],
  map: Map<string, ParticipantInfo> = new Map(),
  unknownCounter: { n: number } = { n: 0 },
): Map<string, ParticipantInfo> {
  for (const node of nodes) {
    const key = node.senderOpenId || `__unknown_${unknownCounter.n++}__`;
    const existing = map.get(key);
    if (!existing) {
      const info: ParticipantInfo = {
        alias: aliasFor(map.size),
        type: node.senderType,
      };
      if (node.senderName) info.name = node.senderName;
      map.set(key, info);
    } else if (node.senderName && !existing.name) {
      existing.name = node.senderName;
    }
    if (node.children) collectParticipants(node.children, map, unknownCounter);
  }
  return map;
}

function renderParticipants(map: Map<string, ParticipantInfo>): string {
  const items: string[] = [];
  for (const [key, info] of map) {
    const openIdAttr = key.startsWith('__unknown_') ? '' : ` open_id="${xmlEscape(key)}"`;
    const nameAttr = info.name ? ` name="${xmlEscape(info.name)}"` : '';
    items.push(`${BASE_INDENT}  <p id="${info.alias}"${openIdAttr} type="${info.type}"${nameAttr} />`);
  }
  return `${BASE_INDENT}<participants>\n${items.join('\n')}\n${BASE_INDENT}</participants>`;
}

function renderNodes(
  nodes: ForwardedNode[],
  map: Map<string, ParticipantInfo>,
  unknownCounter: { n: number },
  indent = '',
): string {
  const lines: string[] = [];
  for (const node of nodes) {
    const key = node.senderOpenId || `__unknown_${unknownCounter.n++}__`;
    const alias = map.get(key)?.alias ?? '?';
    if (node.children) {
      lines.push(`${indent}<msg from="${alias}" type="merged_forward">`);
      if (node.children.length > 0) {
        lines.push(renderNodes(node.children, map, unknownCounter, `${indent}  `));
      }
      lines.push(`${indent}</msg>`);
    } else {
      const text = node.content ?? '';
      if (text.includes('\n')) {
        const inner = text
          .split('\n')
          .map((l) => `${indent}  ${l}`)
          .join('\n');
        lines.push(`${indent}<msg from="${alias}">`);
        lines.push(inner);
        lines.push(`${indent}</msg>`);
      } else {
        lines.push(`${indent}<msg from="${alias}">${text}</msg>`);
      }
    }
  }
  return lines.join('\n');
}

function pushUniqueMediaRef(target: FeishuMediaRef[], ref: FeishuMediaRef): void {
  if (!ref.key) return;
  if (target.some((m) => m.kind === ref.kind && m.key === ref.key)) return;
  target.push(ref);
}

@Injectable()
export class FeishuForwardedRendererPolicy {
  static renderForwardedXml(nodes: ForwardedNode[]): string {
    if (nodes.length === 0) return '<forwarded_messages />';
    const collectCounter = { n: 0 };
    const participants = collectParticipants(nodes, new Map(), collectCounter);
    const renderCounter = { n: 0 };
    const body = renderNodes(nodes, participants, renderCounter, BASE_INDENT);
    return [
      '<forwarded_messages>',
      renderParticipants(participants),
      body,
      '</forwarded_messages>',
    ].join('\n');
  }

  /**
   * Build a ForwardedNode tree purely in memory from the `items` returned by
   * `GET /open-apis/im/v1/messages/:rootMessageId`, indexing by `upper_message_id`.
   * All collected mediaRefs remain associated with `rootMessageId` (avoids Lark 234003).
   */
  static buildForwardedTreeNodes(
    allItems: RawFeishuForwardedItem[],
    rootMessageId: string,
    maxDepth = 5,
  ): { nodes: ForwardedNode[]; mediaRefs: FeishuMediaRef[] } {
    const childrenByParent = new Map<string, RawFeishuForwardedItem[]>();
    for (const msg of allItems) {
      const parent = typeof msg.upper_message_id === 'string' ? msg.upper_message_id.trim() : '';
      if (!parent) continue;
      const list = childrenByParent.get(parent) ?? [];
      list.push(msg);
      childrenByParent.set(parent, list);
    }

    const mediaRefs: FeishuMediaRef[] = [];
    const visited = new Set<string>([rootMessageId]);

    const walk = (parentId: string, depth: number): ForwardedNode[] => {
      const children = childrenByParent.get(parentId) ?? [];
      const nodes: ForwardedNode[] = [];
      for (const msg of children) {
        const senderType: ForwardedNode['senderType'] =
          msg.sender?.sender_type === 'app'
            ? 'app'
            : msg.sender?.sender_type === 'user'
              ? 'user'
              : 'unknown';
        const senderOpenId = typeof msg.sender?.id === 'string' ? msg.sender.id.trim() : '';
        const senderName =
          typeof msg.sender?.sender_name === 'string' && msg.sender.sender_name.trim()
            ? msg.sender.sender_name.trim()
            : undefined;
        const msgId = typeof msg.message_id === 'string' ? msg.message_id.trim() : '';

        if (msg.msg_type === 'merge_forward' && depth < maxDepth && msgId && !visited.has(msgId)) {
          visited.add(msgId);
          const inner = walk(msgId, depth + 1);
          nodes.push({
            senderOpenId,
            senderType,
            ...(senderName ? { senderName } : {}),
            children: inner,
          });
          continue;
        }

        const rawContent = msg.body?.content ?? msg.content ?? '';
        const extracted = FeishuContentParser.extractMessagePayload(
          msg.msg_type ?? 'text',
          rawContent,
          { mentions: msg.mentions },
        );
        for (const ref of extracted.mediaRefs) {
          pushUniqueMediaRef(mediaRefs, ref);
        }
        let content = extracted.text;
        const imageCount = extracted.mediaRefs.filter((r) => r.kind === 'image').length;
        if (!content && extracted.mediaRefs.length > 0) {
          content = extracted.mediaRefs
            .map((r) =>
              r.kind === 'image' ? '[图片]' : r.fileName ? `[文件: ${r.fileName}]` : '[文件]',
            )
            .join(' ');
        } else if (content && imageCount > 0 && !content.includes('[图片')) {
          const markers = Array.from({ length: imageCount }, () => '[图片]').join(' ');
          content = content.includes('\n') ? `${markers}\n${content}` : `${markers} ${content}`;
        }
        nodes.push({
          senderOpenId,
          senderType,
          ...(senderName ? { senderName } : {}),
          content,
        });
      }
      return nodes;
    };

    return { nodes: walk(rootMessageId, 0), mediaRefs };
  }
  static async backfillForwardedNodeNames(
    nodes: ForwardedNode[],
    resolveUserName: FeishuUserNameResolver,
  ): Promise<void> {
    const knownNames = new Map<string, string>();
    const collectKnown = (list: ForwardedNode[]): void => {
      for (const node of list) {
        if (node.senderOpenId && node.senderName && !knownNames.has(node.senderOpenId)) {
          knownNames.set(node.senderOpenId, node.senderName);
        }
        if (node.children) collectKnown(node.children);
      }
    };
    collectKnown(nodes);

    const missingIds = new Set<string>();
    const collectMissing = (list: ForwardedNode[]): void => {
      for (const node of list) {
        const resolvable =
          Boolean(node.senderOpenId) &&
          (node.senderType === 'user' ||
            (node.senderType === 'unknown' && node.senderOpenId.startsWith('ou_')));
        if (resolvable && !node.senderName && !knownNames.has(node.senderOpenId)) {
          missingIds.add(node.senderOpenId);
        }
        if (node.children) collectMissing(node.children);
      }
    };
    collectMissing(nodes);

    // Resolve sequentially so Contact API 403 negative cache short-circuits remaining lookups immediately.
    for (const openId of missingIds) {
      try {
        const name = (await resolveUserName(openId))?.trim();
        if (name) knownNames.set(openId, name);
      } catch {
        // Best-effort lookup
      }
    }

    if (knownNames.size === 0) return;
    const applyNames = (list: ForwardedNode[]): void => {
      for (const node of list) {
        if (!node.senderName && node.senderOpenId) {
          const resolved = knownNames.get(node.senderOpenId);
          if (resolved) node.senderName = resolved;
        }
        if (node.children) applyNames(node.children);
      }
    };
    applyNames(nodes);
  }
}

export const renderForwardedXml = FeishuForwardedRendererPolicy.renderForwardedXml;
export const buildForwardedTreeNodes = FeishuForwardedRendererPolicy.buildForwardedTreeNodes;
