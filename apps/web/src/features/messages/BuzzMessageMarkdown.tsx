/**
 * Markdown renderer using Buzz's copied Messages.module.css (.text / .mention),
 * CodeFence, observeTableOverflow, rehypeMarkupNewlines, and pre-Markdown
 * nonce-protected @mention pill restoration (so names containing Markdown syntax
 * like `**Bot**` stay intact and duplicate-named agents bind to their exact ID).
 */
import { memo, useMemo } from 'react';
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

type MentionTarget = {
  id: string;
  name: string;
  role: 'human' | 'agent' | 'broadcast';
  isSelf: boolean;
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

export function buildMentionTargets(
  mentions?: readonly MessageMention[],
  participantMap?: ReadonlyMap<string, Participant>,
  currentUserId?: string,
): MentionTarget[] {
  const byLowerName = new Map<string, MentionTarget>();

  const register = (target: MentionTarget) => {
    const key = target.name.trim().toLowerCase();
    if (!key || byLowerName.has(key)) return;
    byLowerName.set(key, { ...target, name: target.name.trim() });
  };

  // Structured mentions take highest priority (exact ID survives duplicate names & renames)
  for (const m of mentions ?? []) {
    const participant = participantMap?.get(m.id);
    const name = m.name?.trim() || participant?.name?.trim() || '';
    if (!name) continue;
    const role = m.role === 'agent' || participant?.role === 'agent' ? 'agent' : 'human';
    register({
      id: m.id,
      name,
      role,
      isSelf: Boolean(currentUserId && m.id === currentUserId),
    });
  }

  // Fallback to known channel participants so historical / typed @mentions also render pills
  if (participantMap) {
    for (const p of participantMap.values()) {
      if (!p.name?.trim()) continue;
      register({
        id: p.id,
        name: p.name.trim(),
        role: p.role,
        isSelf: Boolean(currentUserId && p.id === currentUserId),
      });
    }
  }

  // Broadcast mentions get their own distinct `broadcast` kind (not `self`)
  for (const keyword of ['all', 'channel', 'here']) {
    register({ id: keyword, name: keyword, role: 'broadcast', isSelf: false });
  }

  // Longest name first so `@AGY Gemini 4 Neon Medium` matches before `@AGY`
  return Array.from(byLowerName.values()).sort((a, b) => b.name.length - a.name.length);
}

/**
 * Protect @mention tokens BEFORE remark/react-markdown parses inline syntax
 * (so names like `**Bot**` or `a_b_c` aren't broken into `<strong>`/`<em>`),
 * while leaving fenced code blocks, inline code, and markdown links untouched.
 */
export function protectMentionsBeforeMarkdown(
  content: string,
  targets: readonly MentionTarget[],
): { text: string; tokens: ProtectedMentionToken[] } {
  if (!content.includes('@') || targets.length === 0) {
    return { text: content, tokens: [] };
  }

  const byLowerName = new Map(targets.map((t) => [t.name.toLowerCase(), t]));
  const alternation = targets.map((t) => escapeRegExp(t.name)).join('|');
  const mentionRe = new RegExp(
    `(^|[\\s([{"'，。！？、])@(${alternation})(?=$|[\\s)\\]}"'，。！？、:：,.;!?])`,
    'gi',
  );

  // Split out fenced code blocks, inline code spans, and markdown links/URLs
  const protectedRegionRe =
    /(```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]+`|\[[^\]\n]*\]\([^)\n]+\)|https?:\/\/[^\s<>()]+)/g;

  const tokens: ProtectedMentionToken[] = [];
  let out = '';
  let lastIdx = 0;
  let regionMatch: RegExpExecArray | null;

  const replaceProse = (prose: string): string => {
    if (!prose.includes('@')) return prose;
    mentionRe.lastIndex = 0;
    return prose.replace(mentionRe, (full, prefix: string, matchedName: string) => {
      const target = byLowerName.get(matchedName.toLowerCase());
      if (!target) return full;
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
      return `${prefix}${TOKEN_OPEN}${idx}${TOKEN_CLOSE}`;
    });
  };

  while ((regionMatch = protectedRegionRe.exec(content)) !== null) {
    if (regionMatch.index > lastIdx) {
      out += replaceProse(content.slice(lastIdx, regionMatch.index));
    }
    out += regionMatch[0];
    lastIdx = regionMatch.index + regionMatch[0].length;
  }
  if (lastIdx < content.length) {
    out += replaceProse(content.slice(lastIdx));
  }

  return { text: out, tokens };
}

function createRehypeRestoreMentionPills(tokens: readonly ProtectedMentionToken[]) {
  if (tokens.length === 0) return () => {};

  return function rehypeRestoreMentionPills() {
    return function visit(node: HtmlNode) {
      const children = node.children;
      if (!children) return;
      if (node.tagName && skipMentionTags.has(node.tagName)) return;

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
  const mentionTargets = useMemo(
    () => buildMentionTargets(mentions, participantMap, currentUserId),
    [mentions, participantMap, currentUserId],
  );

  const prepared = useMemo(
    () => protectMentionsBeforeMarkdown(content, mentionTargets),
    [content, mentionTargets],
  );

  const rehypePlugins = useMemo(
    () => [rehypeMarkupNewlines, createRehypeRestoreMentionPills(prepared.tokens)],
    [prepared.tokens],
  );

  const markdownComponents = useMemo<Components>(
    () => ({
      pre: CodeFence,
      img({ node: _node, ...props }) {
        return <UploadImage {...props} />;
      },
      table({ node: _node, ...props }) {
        return <table ref={observeTableOverflow} {...props} />;
      },
      a({ node: _node, href, ...props }) {
        return (
          <a
            href={href}
            target={href?.startsWith('#channel=') ? undefined : '_blank'}
            rel="noreferrer noopener"
            {...props}
          />
        );
      },
      span({ node: _node, children, ...props }) {
        const rawProps = props as Record<string, unknown>;
        if (rawProps['data-mention-pill'] === 'true') {
          const mentionId = String(rawProps['data-mention-id'] || '');
          const mentionRole = String(rawProps['data-mention-role'] || '');
          const mentionLabel = String(rawProps['data-mention-label'] || '');
          const mentionKind = String(rawProps['data-mention-kind'] || 'human');
          const clickable =
            (mentionRole === 'agent' && Boolean(onOpenAgentProfile)) ||
            ((mentionRole === 'agent' || mentionRole === 'human') && Boolean(onMentionParticipant));

          if (clickable) {
            return (
              <button
                type="button"
                className={messageStyles.mention}
                data-mention-id={mentionId}
                data-mention-role={mentionRole}
                data-mention-kind={mentionKind}
                onClick={() => {
                  if (mentionRole === 'agent' && onOpenAgentProfile) {
                    onOpenAgentProfile(mentionId);
                  } else if ((mentionRole === 'agent' || mentionRole === 'human') && onMentionParticipant) {
                    onMentionParticipant({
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
    [onOpenAgentProfile, onMentionParticipant],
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
