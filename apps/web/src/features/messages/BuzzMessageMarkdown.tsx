/**
 * Markdown renderer using Buzz's copied Messages.module.css (.text / .mention),
 * CodeFence, observeTableOverflow, rehypeMarkupNewlines, and pre-Markdown
 * nonce-protected @mention pill restoration.
 */
import { type ComponentPropsWithoutRef, memo, useMemo, useRef } from 'react';
import Markdown, { type Components } from 'react-markdown';
import remarkBreaks from 'remark-breaks';
import remarkGfm from 'remark-gfm';
import type { MessageMention } from '@buzz-botmux/chat-client';
import messageStyles from './Messages.module.css';
import { CodeFence, observeTableOverflow } from '../markdown/CodeFence';
import { UploadImage } from './upload-image';
import type { Participant } from './types';

type HtmlNode = {
  type: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: HtmlNode[];
  value?: string;
};

export type MentionTarget = {
  id: string;
  name: string;
  role: 'human' | 'agent' | 'broadcast';
  isSelf: boolean;
};

export type MentionLookup = {
  targets: MentionTarget[];
  structuredQueues: Map<string, MentionTarget[]>;
  fallbackByLowerName: Map<string, MentionTarget>;
};

type ProtectedMentionToken = {
  id: string;
  role: 'human' | 'agent' | 'broadcast';
  label: string;
  kind: 'self' | 'agent' | 'human' | 'broadcast';
  text: string;
};

const blockTags = new Set([
  'p',
  'ul',
  'ol',
  'li',
  'blockquote',
  'pre',
  'hr',
  'section',
  'table',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
]);

const skipMentionTags = new Set(['code', 'pre', 'a', 'kbd', 'samp', 'button']);
const TOKEN_OPEN = '\uE000M';
const TOKEN_CLOSE = '\uE001';
const TOKEN_RE = /\uE000M(\d+)\uE001/g;

const isBlock = (node: HtmlNode | undefined) =>
  node?.type === 'root' || blockTags.has(node?.tagName ?? '');

/** Bodies keep authored spaces (`white-space: pre-wrap`), so drop the newlines
 * the renderer writes only as markup: between blocks and after a `<br>`. */
function rehypeMarkupNewlines() {
  return function visit(node: HtmlNode) {
    const children = node.children;
    if (!children) return;
    node.children = children.flatMap((child, index) => {
      if (child.type !== 'text') {
        visit(child);
        return [child];
      }
      const before = index ? children[index - 1] : node;
      const after = children[index + 1] ?? node;
      let value = child.value ?? '';
      if (before?.tagName === 'br' || isBlock(before)) {
        value = value.replace(/^\n/, '');
      }
      if (isBlock(after)) {
        value = value.replace(/\n$/, '');
      }
      return value ? [{ ...child, value }] : [];
    });
  };
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function buildMentionLookup(
  mentions?: readonly MessageMention[],
  participantMap?: ReadonlyMap<string, Participant>,
  currentUserId?: string,
): MentionLookup {
  const structuredQueues = new Map<string, MentionTarget[]>();
  const fallbackByLowerName = new Map<string, MentionTarget>();

  // 1. Keep every structured mention in exact FIFO order (supports multiple duplicate-named agents in one message)
  for (const m of mentions ?? []) {
    const participant = participantMap?.get(m.id);
    const name = m.name?.trim() || participant?.name?.trim() || '';
    if (!name) continue;
    const role = m.role === 'agent' || participant?.role === 'agent' ? 'agent' : 'human';
    const target: MentionTarget = {
      id: m.id,
      name,
      role,
      isSelf: Boolean(currentUserId && m.id === currentUserId),
    };
    const key = name.toLowerCase();
    const queue = structuredQueues.get(key) ?? [];
    queue.push(target);
    structuredQueues.set(key, queue);
    if (!fallbackByLowerName.has(key)) {
      fallbackByLowerName.set(key, target);
    }
  }

  // 2. Fallback to known channel participants
  if (participantMap) {
    for (const p of participantMap.values()) {
      const name = p.name?.trim();
      if (!name) continue;
      const key = name.toLowerCase();
      if (!fallbackByLowerName.has(key)) {
        fallbackByLowerName.set(key, {
          id: p.id,
          name,
          role: p.role,
          isSelf: Boolean(currentUserId && p.id === currentUserId),
        });
      }
    }
  }

  // 3. Broadcast mentions get their own distinct `broadcast` kind (not `self`)
  for (const keyword of ['all', 'channel', 'here']) {
    if (!fallbackByLowerName.has(keyword)) {
      fallbackByLowerName.set(keyword, {
        id: keyword,
        name: keyword,
        role: 'broadcast',
        isSelf: false,
      });
    }
  }

  // Longest name first so `@AGY Gemini 4 Neon Medium` matches before `@AGY`
  const targets = Array.from(fallbackByLowerName.values()).sort(
    (a, b) => b.name.length - a.name.length,
  );

  return { targets, structuredQueues, fallbackByLowerName };
}

// Backward-compatible export
export function buildMentionTargets(
  mentions?: readonly MessageMention[],
  participantMap?: ReadonlyMap<string, Participant>,
  currentUserId?: string,
): MentionTarget[] {
  return buildMentionLookup(mentions, participantMap, currentUserId).targets;
}

const LEADING_BOUNDARY_RE = /^$|^[\s([{"'，。！？、]$/;
const TRAILING_BOUNDARY_RE = /^$|^[\s)\]}"'，。！？、:：,.;!?]$/;

/**
 * Protect @mention tokens BEFORE remark/react-markdown parses inline syntax
 * (so names containing `**Bot**`, `` `Bot` ``, or `[Bot](url)` stay intact),
 * while leaving fenced code blocks (closed or unclosed), indented code,
 * inline code, markdown links, reference link definitions, and URLs untouched.
 */
export function protectMentionsBeforeMarkdown(
  content: string,
  lookupOrTargets: MentionLookup | readonly MentionTarget[],
): { text: string; tokens: ProtectedMentionToken[] } {
  const lookup: MentionLookup = Array.isArray(lookupOrTargets)
    ? {
        targets: [...lookupOrTargets],
        structuredQueues: new Map(),
        fallbackByLowerName: new Map(lookupOrTargets.map((t) => [t.name.toLowerCase(), t])),
      }
    : (lookupOrTargets as MentionLookup);

  if (!content.includes('@') || lookup.targets.length === 0) {
    return { text: content, tokens: [] };
  }

  const consumedCounts = new Map<string, number>();
  const resolveTarget = (lowerName: string): MentionTarget | undefined => {
    const queue = lookup.structuredQueues.get(lowerName);
    if (queue && queue.length > 0) {
      const idx = consumedCounts.get(lowerName) ?? 0;
      consumedCounts.set(lowerName, idx + 1);
      return queue[Math.min(idx, queue.length - 1)];
    }
    return lookup.fallbackByLowerName.get(lowerName);
  };

  const alternation = lookup.targets.map((t) => escapeRegExp(t.name)).join('|');
  // Single left-to-right scanner:
  // - Block-level code (closed/unclosed fences, indented code lines, ref-link defs) skipped first
  // - Inline code/links/URLs skipped when they start BEFORE an @mention
  // - Registered @mentions starting at `@` win over backticks/link syntax INSIDE the agent's own name
  const scannerRe = new RegExp(
    [
      '(?:```[\\s\\S]*?(?:```|$))',
      '(?:~~~[\\s\\S]*?(?:~~~|$))',
      '(?:(?:^|\\n)(?: {4}|\\t)[^\\n]*)',
      '(?:(?:^|\\n) {0,3}\\[[^\\]\\n]+\\]:[ \\t]+\\S+[^\\n]*)',
      '(?:`[^`\\n]+`)',
      '(?:\\[[^\\]\\n]*\\]\\([^)\\n]+\\))',
      '(?:https?:\\/\\/[^\\s<>()]+)',
      `(?:@(${alternation}))`,
    ].join('|'),
    'gi',
  );

  const tokens: ProtectedMentionToken[] = [];
  let out = '';
  let lastIdx = 0;
  let match: RegExpExecArray | null;

  while ((match = scannerRe.exec(content)) !== null) {
    const full = match[0];
    const matchedName = match[1];
    if (matchedName !== undefined) {
      const charBefore = match.index > 0 ? content[match.index - 1]! : '';
      const charAfter = match.index + full.length < content.length ? content[match.index + full.length]! : '';
      const target =
        LEADING_BOUNDARY_RE.test(charBefore) && TRAILING_BOUNDARY_RE.test(charAfter)
          ? resolveTarget(matchedName.toLowerCase())
          : undefined;
      if (target) {
        if (match.index > lastIdx) {
          out += content.slice(lastIdx, match.index);
        }
        const kind: ProtectedMentionToken['kind'] = target.isSelf
          ? 'self'
          : target.role === 'agent'
            ? 'agent'
            : target.role === 'broadcast'
              ? 'broadcast'
              : 'human';
        const idx = tokens.length;
        tokens.push({
          id: target.id,
          role: target.role,
          label: target.name,
          kind,
          text: `@${matchedName}`,
        });
        out += `${TOKEN_OPEN}${idx}${TOKEN_CLOSE}`;
        lastIdx = match.index + full.length;
      }
    }
  }

  if (lastIdx < content.length) {
    out += content.slice(lastIdx);
  }

  return { text: out, tokens };
}

function restoreLiteralTokens(node: HtmlNode, tokens: readonly ProtectedMentionToken[]) {
  if (node.type === 'text' && node.value && node.value.includes(TOKEN_OPEN)) {
    TOKEN_RE.lastIndex = 0;
    node.value = node.value.replace(TOKEN_RE, (full, idxStr: string) => tokens[Number(idxStr)]?.text ?? full);
    return;
  }
  if (node.children) {
    for (const child of node.children) {
      restoreLiteralTokens(child, tokens);
    }
  }
}

function createRehypeRestoreMentionPills(tokens: readonly ProtectedMentionToken[]) {
  if (tokens.length === 0) return () => {};

  return function rehypeRestoreMentionPills() {
    return function visit(node: HtmlNode) {
      const children = node.children;
      if (!children) return;
      // Defense-in-depth: if any placeholder ever landed inside code/pre/a/etc.,
      // restore its literal `@Name` text so internal placeholders can NEVER leak.
      if (node.tagName && skipMentionTags.has(node.tagName)) {
        restoreLiteralTokens(node, tokens);
        return;
      }

      node.children = children.flatMap((child) => {
        if (child.type !== 'text') {
          visit(child);
          return [child];
        }
        const value = child.value ?? '';
        if (!value.includes(TOKEN_OPEN)) return [child];

        const out: HtmlNode[] = [];
        let lastIndex = 0;
        TOKEN_RE.lastIndex = 0;
        let match: RegExpExecArray | null;

        while ((match = TOKEN_RE.exec(value)) !== null) {
          const token = tokens[Number(match[1])];
          if (!token) continue;
          if (match.index > lastIndex) {
            out.push({ type: 'text', value: value.slice(lastIndex, match.index) });
          }
          out.push({
            type: 'element',
            tagName: 'span',
            properties: {
              'data-mention-pill': 'true',
              'data-mention-id': token.id,
              'data-mention-role': token.role,
              'data-mention-label': token.label,
              'data-mention-kind': token.kind,
            },
            children: [{ type: 'text', value: token.text }],
          });
          lastIndex = match.index + match[0].length;
        }

        if (out.length === 0) return [child];
        if (lastIndex < value.length) {
          out.push({ type: 'text', value: value.slice(lastIndex) });
        }
        return out;
      });
    };
  };
}

function MarkdownImage({ node: _node, ...props }: ComponentPropsWithoutRef<'img'> & { node?: unknown }) {
  return <UploadImage {...props} />;
}

function MarkdownTable({ node: _node, ...props }: ComponentPropsWithoutRef<'table'> & { node?: unknown }) {
  return <table ref={observeTableOverflow} {...props} />;
}

function isInternalChannelHref(href: string | undefined): boolean {
  if (!href) return false;
  if (href.startsWith('/channel/')) return true;
  try {
    const parsed = new URL(href, window.location.origin);
    return parsed.origin === window.location.origin && parsed.pathname.startsWith('/channel/');
  } catch {
    return false;
  }
}

function MarkdownLink({ node: _node, href, onClick, ...props }: ComponentPropsWithoutRef<'a'> & { node?: unknown }) {
  const internal = isInternalChannelHref(href);
  return (
    <a
      href={href}
      target={internal ? undefined : '_blank'}
      rel="noreferrer noopener"
      onClick={(event) => {
        onClick?.(event);
        if (
          event.defaultPrevented ||
          !internal ||
          !href ||
          event.metaKey ||
          event.ctrlKey ||
          event.shiftKey ||
          event.altKey ||
          event.button !== 0
        ) {
          return;
        }
        const parsed = new URL(href, window.location.origin);
        event.preventDefault();
        window.history.pushState(null, '', parsed.pathname + parsed.search);
        window.dispatchEvent(new PopStateEvent('popstate'));
      }}
      {...props}
    />
  );
}

export const BuzzMessageMarkdown = memo(function BuzzMessageMarkdown({
  content,
  edited = false,
  mentions,
  participantMap,
  currentUserId,
  onOpenAgentProfile,
  onMentionParticipant,
}: {
  content: string;
  edited?: boolean;
  mentions?: readonly MessageMention[];
  participantMap?: ReadonlyMap<string, Participant>;
  currentUserId?: string;
  onOpenAgentProfile?: (agentId: string) => void;
  onMentionParticipant?: (participant: { id: string; name: string; role: 'human' | 'agent' }) => void;
}) {
  const mentionLookup = useMemo(
    () => buildMentionLookup(mentions, participantMap, currentUserId),
    [mentions, participantMap, currentUserId],
  );

  const prepared = useMemo(
    () => protectMentionsBeforeMarkdown(content, mentionLookup),
    [content, mentionLookup],
  );

  const rehypePlugins = useMemo(
    () => [rehypeMarkupNewlines, createRehypeRestoreMentionPills(prepared.tokens)],
    [prepared.tokens],
  );

  const callbacksRef = useRef({ onOpenAgentProfile, onMentionParticipant });
  callbacksRef.current = { onOpenAgentProfile, onMentionParticipant };

  const markdownComponents = useMemo<Components>(
    () => ({
      pre: CodeFence,
      img: MarkdownImage,
      table: MarkdownTable,
      a: MarkdownLink,
      span({ node: _node, children, ...props }) {
        const rawProps = props as Record<string, unknown>;
        if (rawProps['data-mention-pill'] === 'true') {
          const mentionId = String(rawProps['data-mention-id'] || '');
          const mentionRole = String(rawProps['data-mention-role'] || '');
          const mentionLabel = String(rawProps['data-mention-label'] || '');
          const mentionKind = String(rawProps['data-mention-kind'] || 'human');
          const { onOpenAgentProfile: openProfile, onMentionParticipant: mentionParticipant } =
            callbacksRef.current;
          const clickable =
            (mentionRole === 'agent' && Boolean(openProfile)) ||
            ((mentionRole === 'agent' || mentionRole === 'human') && Boolean(mentionParticipant));

          if (clickable) {
            return (
              <button
                type="button"
                className={messageStyles.mention}
                data-mention-id={mentionId}
                data-mention-role={mentionRole}
                data-mention-kind={mentionKind}
                onClick={() => {
                  const current = callbacksRef.current;
                  if (mentionRole === 'agent' && current.onOpenAgentProfile) {
                    current.onOpenAgentProfile(mentionId);
                  } else if (
                    (mentionRole === 'agent' || mentionRole === 'human') &&
                    current.onMentionParticipant
                  ) {
                    current.onMentionParticipant({
                      id: mentionId,
                      name: mentionLabel,
                      role: mentionRole,
                    });
                  }
                }}
              >
                {children}
              </button>
            );
          }

          return (
            <span
              className={messageStyles.mention}
              data-mention-id={mentionId}
              data-mention-role={mentionRole}
              data-mention-kind={mentionKind}
            >
              {children}
            </span>
          );
        }
        return <span {...props}>{children}</span>;
      },
    }),
    [],
  );

  return (
    <div className={messageStyles.text}>
      <Markdown
        remarkPlugins={[remarkGfm, remarkBreaks]}
        rehypePlugins={rehypePlugins}
        components={markdownComponents}
      >
        {prepared.text}
      </Markdown>
      {edited && <span className={messageStyles.edited}> (edited)</span>}
    </div>
  );
});
