import type { BotTurnRequestedEvent } from '@bubai/chat-client';

export const DEFAULT_MAX_READONLY_SIDECARS_PER_BINDING = 2;
export const READ_ONLY_SIDECAR_PERMISSION_BLOCKED_CODE = 'READ_ONLY_SIDECAR_PERMISSION_BLOCKED';

export const READ_ONLY_SIDECAR_SYSTEM_ADDENDUM = [
  '[只读旁路并行模式]',
  '当前话题中主回合仍在后台执行任务；本回合以严格只读（read-only）旁路副本并行响应用户的独立查询/追问。',
  '约束：1) 严禁修改文件、提交代码、执行写/部署/发版命令或发送外部消息；2) 直接基于上下文与只读检查简明准确作答；3) 若用户的实际意图需要改动代码、执行命令或干预正在进行的主任务，请明确提示需等主任务完成或由用户发指令打断/引导主任务。',
].join('\n');

const READ_ONLY_PERMISSION_ERROR_RE =
  /(?:READ_ONLY_SIDECAR_PERMISSION_BLOCKED|permission_declined_readonly|当前为\s*read-only\s*模式，已拒绝工具授权|read-only permission denied)/i;

/**
 * Returns true when a turn error was caused by the strict `read-only` sandbox
 * rejecting a tool permission request (including across IPC worker serialization).
 */
export function isReadOnlySidecarPermissionError(err: unknown): boolean {
  const visited = new Set<unknown>();
  let cur: unknown = err;
  while (cur && !visited.has(cur)) {
    visited.add(cur);
    if (typeof cur === 'string') {
      return READ_ONLY_PERMISSION_ERROR_RE.test(cur);
    }
    if (typeof cur === 'object') {
      const rec = cur as { code?: unknown; message?: unknown; cause?: unknown };
      if (rec.code === READ_ONLY_SIDECAR_PERMISSION_BLOCKED_CODE) return true;
      if (typeof rec.message === 'string' && READ_ONLY_PERMISSION_ERROR_RE.test(rec.message)) {
        return true;
      }
      cur = rec.cause;
      continue;
    }
    break;
  }
  return false;
}

export interface ReadOnlySidecarClassification {
  eligible: boolean;
  reason:
    | 'disabled'
    | 'agent_sender'
    | 'empty_or_too_short'
    | 'explicit_prefix'
    | 'explicit_prefix_control_blocked'
    | 'confirmation_or_steering'
    | 'control_or_steer_cue'
    | 'mutating_request'
    | 'external_url_requires_tools'
    | 'readonly_query'
    | 'not_clearly_readonly';
  explicitPrefix?: boolean;
  normalizedText: string;
}

export function isThreadReadOnlySidecarEnabled(): boolean {
  return process.env.BUBAI_THREAD_READONLY_SIDECAR !== '0';
}

export function resolveMaxReadOnlySidecarsPerBinding(): number {
  const raw = process.env.BUBAI_THREAD_READONLY_SIDECAR_MAX;
  if (raw !== undefined && raw.trim() !== '') {
    const parsed = Number(raw);
    if (Number.isFinite(parsed)) {
      return Math.max(0, Math.min(8, Math.floor(parsed)));
    }
  }
  return DEFAULT_MAX_READONLY_SIDECARS_PER_BINDING;
}

export function buildReadOnlySidecarBindingKey(
  parentBindingKey: string,
  turnId: string,
): string {
  return JSON.stringify(['__ro_sidecar__', parentBindingKey, turnId]);
}

export function isReadOnlySidecarBindingKey(bindingKey: string): boolean {
  try {
    const parsed: unknown = JSON.parse(bindingKey);
    return Array.isArray(parsed) && parsed[0] === '__ro_sidecar__';
  } catch {
    return false;
  }
}

const LEADING_OR_INLINE_MENTION_RE = /(^|\s)@[\p{L}\p{N}_.-]+/gu;
const EXPLICIT_RO_PREFIX_RE = /^(?:\/ro|\/ask|\[只读\]|【只读】)(?:\s+|:|：)([\s\S]*)$/i;
const MENTION_THEN_EXPLICIT_RO_RE =
  /^@[^，,。；;！!？?\n]{1,80}?\s+(?:\/ro|\/ask|\[只读\]|【只读】)(?:\s+|:|：)([\s\S]*)$/i;

/**
 * Strip `@mentions` and detect an optional explicit `/ro ` / `/ask ` / `[只读]` prefix
 * (supporting both single-token mentions like `@bot` and multi-word / bracketed bot names
 * like `@Lead Ops Bot` or `@[LOCAL_XX] Novel Leader`).
 */
export function stripReadOnlySidecarPrefix(content: string): {
  explicit: boolean;
  cleaned: string;
  strippedWithoutMentions: string;
} {
  const trimmed = content.trim();
  const withoutMentions = trimmed
    .replace(LEADING_OR_INLINE_MENTION_RE, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  const explicitMatch =
    EXPLICIT_RO_PREFIX_RE.exec(withoutMentions) ?? MENTION_THEN_EXPLICIT_RO_RE.exec(trimmed);
  if (!explicitMatch) {
    return {
      explicit: false,
      cleaned: trimmed,
      strippedWithoutMentions: withoutMentions,
    };
  }
  const body = explicitMatch[1]?.trim() ?? '';
  // Preserve any original mentions outside the prefix for display, or use clean body.
  const cleanedRaw = trimmed
    .replace(/(?:^|\s)(?:\/ro|\/ask|\[只读\]|【只读】)(?:\s+|:|：)/i, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return {
    explicit: true,
    cleaned: cleanedRaw || body,
    strippedWithoutMentions: body,
  };
}

const PURE_CONFIRM_OR_STEER_RE =
  /^(?:好的?|可以|行|没问题|同意|确认|收到|继续|推进|开始吧?|就这样|是|对|嗯|ok|okay|yes|yep|sure|go ahead|proceed|lgtm|approved?|confirm(?:ed)?|continue|p\d+\s*推进|方案\s*[a-z0-9]+|[0-9]+)$/i;

const CN_CONTROL_OR_STEER_RE =
  /(?:停一下|先停|停止|暂停|取消|打断|中止|先别|别再|别做|别改|别推|别发|别跑|不要再|不要改|不要做|不要发|不要推|不用了|不用做|不用改|等等|等一下|改成|改为|换成|换用|顺便|顺手|再加|加上|补上|补一个|补个|补充一下|去掉|删掉|删除|移除|跳过|忽略|重试|重跑|继续做|继续跑|继续改|接着做|接着改|按这个|按上面|就按)/;

const CN_IMPERATIVE_MUTATE_RE =
  /(?:(?:帮我|请你?|麻烦|直接|顺带|马上|立刻|赶紧|现在就|去|来|重新|再|把.{0,24})(?:改|修改|修|修复|写|重写|新建|新增|创建|生成|删|删除|清|清理|提交|推送|推(?!断|理|荐)|合入|合并|合进|合了|部署|发版|发布|上线|打包|打\s*tag|打个.{0,8}包|重启|启动|停止|安装|卸载|升级|配置|开启|关闭|启用|禁用|跑|运行|执行|测|测试|重构|优化|实现|迁移|回滚|撤回|覆盖|转发|发送|发给|通知|加入|添加|加进来|加进去|加到|纳入|录入|同步|接入)|(?:修改一下|改一下|修一下|写一下|写一个|写个|新建一个|新增一个|创建一个|生成一个|删一下|清理一下|提交一下|推一下|推送一下|合并一下|合入一下|合了吧|部署一下|发布一下|重启一下|升级一下|配置一下|跑一下|跑个|测一下|测试一下|执行一下|运行一下|重构一下|优化一下|实现一下|回滚一下|打个\s*tag|打\s*tag|发个版|发新版|推到\s*origin|合入\s*main|合进\s*main|部署到(?!哪)|上线到(?!哪)|发给|转发给)|(?:都|也|全|一起|一并|可以|能够|需要|要)(?:加进来|加进去|加到|加入到?|添加(?:进来|进去|到)?|纳入(?:进来|到|监控|看板|列表)?|同步(?:进来|到)|接入(?:进来|到)?)|(?:^|[，,。；;！!\s])(?:修改|修复|重构|实现|新增|新建|创建|删除|移除|提交|推送|合入|部署|发布|发版|重启|安装|升级|回滚|执行|运行|添加|加入|纳入)(?:一下|这个|那个|这些|上面|下面|代码|文件|接口|脚本|服务|环境|分支|配置|测试|单测|daemon|bot|pr|tag))/i;

const EXTERNAL_URL_RE = /\bhttps?:\/\/\S+/i;

const EN_CONTROL_OR_STEER_RE =
  /\b(?:stop|cancel|abort|pause|hold\s+on|never\s?mind|instead|actually|switch\s+to|change\s+(?:it|this|that|to)|also\s+(?:add|fix|update|edit|change|run|deploy)|don'?t\s+(?:do|change|push|deploy|edit|run|merge))\b/i;

const EN_MUTATE_VERBS =
  '(?:fix|edit|modify|update|change|patch|refactor|implement|add|create|write|delete|remove|drop|revert|rollback|commit|push|merge|deploy|release|publish|tag|restart|start|stop|cancel|abort|install|uninstall|upgrade|configure|enable|disable|run|execute|build|test|send|post|notify|approve|confirm|proceed|continue|retry|rerun|skip|ignore)';

const EN_LEADING_MUTATE_RE = new RegExp(
  `^(?:please\\s+|go\\s+ahead\\s+and\\s+|just\\s+|now\\s+)?${EN_MUTATE_VERBS}\\b`,
  'i',
);

const EN_POLITE_MUTATE_RE = new RegExp(
  `\\b(?:(?:can|could|would|will)\\s+you\\s+(?:please\\s+)?(?:also\\s+)?|(?:please|let'?s|help\\s+me|need\\s+you\\s+to|want\\s+you\\s+to)\\s+)${EN_MUTATE_VERBS}\\b`,
  'i',
);

const CN_READONLY_QUERY_RE =
  /(?:什么|为什么|为啥|怎么|怎样|如何|哪个|哪些|哪里|在哪|多少|几个|几条|是否|是不是|有没有|能不能|可以吗|好了吗|完了吗|到哪了|到哪一步|进度|状态|解释|说明|介绍|分析|总结|归纳|梳理|对比|区别|差异|原理|机制|含义|意思|查一下|查下|查看|看下|看一下|看看|帮我看|帮我查|列出|列一下|告诉我|判断一下|核实一下|核对一下|确认一下.{0,16}(?:是不是|是否|有没有|能不|可以吗|在哪|多少|状态|进度)|确认下.{0,16}(?:是不是|是否|有没有|能不|可以吗|在哪|多少|状态|进度))/;

const EN_READONLY_QUERY_RE =
  /^(?:what|why|how|where|when|who|which|is|are|was|were|do|does|did|has|have|can|could|would|will|explain|describe|summarize|compare|list|show|check|inspect|tell\s+me|status|progress|any\s+update)\b/i;

/**
 * Precision-first classifier deciding whether a message arriving on a BUSY thread
 * can safely run in parallel via a Read-Only Sidecar copy instead of waiting on
 * Live Steer / Single-Inbox Coalesce.
 *
 * Invariant: False negatives safely fall back to Steer/Coalesce; write, steer,
 * control, confirmation, and agent-to-agent messages MUST return `eligible: false`.
 */
export function classifyReadOnlySidecarIntent(
  event: Pick<BotTurnRequestedEvent, 'triggerMessage'>,
): ReadOnlySidecarClassification {
  if (!isThreadReadOnlySidecarEnabled()) {
    return { eligible: false, reason: 'disabled', normalizedText: '' };
  }
  const msg = event.triggerMessage;
  if (msg.senderRole === 'agent') {
    return { eligible: false, reason: 'agent_sender', normalizedText: '' };
  }
  const { explicit, strippedWithoutMentions } = stripReadOnlySidecarPrefix(msg.content ?? '');
  if (!strippedWithoutMentions) {
    return { eligible: false, reason: 'empty_or_too_short', normalizedText: '' };
  }

  if (explicit) {
    // Even with explicit `/ro`, never divert stop/cancel/interrupt directives away from the host turn.
    if (
      /^(?:(?:停一下|先停|停止|暂停|取消|打断|中止)|(?:stop|cancel|abort|pause)\b)/i.test(
        strippedWithoutMentions,
      )
    ) {
      return {
        eligible: false,
        explicitPrefix: true,
        reason: 'explicit_prefix_control_blocked',
        normalizedText: strippedWithoutMentions,
      };
    }
    return {
      eligible: true,
      explicitPrefix: true,
      reason: 'explicit_prefix',
      normalizedText: strippedWithoutMentions,
    };
  }

  if (strippedWithoutMentions.length < 3) {
    return {
      eligible: false,
      reason: 'empty_or_too_short',
      normalizedText: strippedWithoutMentions,
    };
  }

  if (PURE_CONFIRM_OR_STEER_RE.test(strippedWithoutMentions)) {
    return {
      eligible: false,
      reason: 'confirmation_or_steering',
      normalizedText: strippedWithoutMentions,
    };
  }

  if (
    CN_CONTROL_OR_STEER_RE.test(strippedWithoutMentions) ||
    EN_CONTROL_OR_STEER_RE.test(strippedWithoutMentions)
  ) {
    return {
      eligible: false,
      reason: 'control_or_steer_cue',
      normalizedText: strippedWithoutMentions,
    };
  }

  if (
    CN_IMPERATIVE_MUTATE_RE.test(strippedWithoutMentions) ||
    EN_LEADING_MUTATE_RE.test(strippedWithoutMentions) ||
    EN_POLITE_MUTATE_RE.test(strippedWithoutMentions)
  ) {
    return {
      eligible: false,
      reason: 'mutating_request',
      normalizedText: strippedWithoutMentions,
    };
  }

  if (EXTERNAL_URL_RE.test(strippedWithoutMentions)) {
    return {
      eligible: false,
      reason: 'external_url_requires_tools',
      normalizedText: strippedWithoutMentions,
    };
  }

  const endsWithQuestionMark = /[?？]\s*$/.test(strippedWithoutMentions);
  if (
    endsWithQuestionMark ||
    CN_READONLY_QUERY_RE.test(strippedWithoutMentions) ||
    EN_READONLY_QUERY_RE.test(strippedWithoutMentions)
  ) {
    return {
      eligible: true,
      reason: 'readonly_query',
      normalizedText: strippedWithoutMentions,
    };
  }

  return {
    eligible: false,
    reason: 'not_clearly_readonly',
    normalizedText: strippedWithoutMentions,
  };
}
