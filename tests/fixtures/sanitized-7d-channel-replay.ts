import { Prisma, type ChatPrismaClient, type MessageCardData } from '../../packages/db/src/index';

/**
 * Sanitized 7-day multi-channel replay dataset derived from the production
 * 7-day channel replay & PiBot L1–L4 + P0–P2 audit profile (window: 7 days,
 * 34 channels scanned -> 12 active channels, 741 messages, 76 threads,
 * 494 bot turns, 245 image attachments, 366 slow turns >=30s, 94 idle gaps >30m,
 * 13 scopes exceeding the 24KB sliding history window, 7 threads >20 messages,
 * 72 same-bot collisions, and 215 cross-bot concurrent overlaps).
 *
 * All real channel names, usernames, bot handles, project titles, local paths,
 * LAN IPs, production URLs, UUIDs, and credentials have been scrubbed and
 * replaced with deterministic synthetic placeholders.
 */

export interface SanitizedThreadReplaySummary {
  threadKey: string;
  rootPreview: string;
  replyCount: number;
  botTurnCount: number;
  imageCount: number;
  totalBytes: number;
  exceeds20Msgs: boolean;
  exceeds24KbWindow: boolean;
  exceedsPiHistoryLimits: boolean;
  idleEvictions30m: number;
  sameBotCollisions: number;
  branchSummaryPreview: string;
}

export interface SanitizedChannel7dProfile {
  channelKey: string;
  name: string;
  kind: 'channel';
  replyMode: 'follow_source';
  messages7d: number;
  threads7d: number;
  botTurns7d: number;
  humanMsgs7d: number;
  imageAttachments7d: number;
  totalAttachments7d: number;
  slowTurns30s7d: number;
  oversizedMsgs24Kb7d: number;
  oversizedMsgs32Kb7d: number;
  sameBotCollisions7d: number;
  crossBotConcurrent7d: number;
  piHistoryCacheBustScopes: number;
  piHistoryIdleEvictions30m: number;
  windowTruncatedScopes24Kb: number;
  threadsOver20Msgs: number;
  p2SummarizedThreads: number;
  botNames: readonly string[];
  topThreads: readonly SanitizedThreadReplaySummary[];
}

export interface Sanitized7dDataset {
  schemaVersion: 1;
  windowDays: 7;
  serverOrigin: string;
  channelsScanned: number;
  expectedTotals: {
    activeChannels7d: number;
    totalMessages7d: number;
    totalThreads7d: number;
    totalBotTurns7d: number;
    totalImageAttachments7d: number;
    totalAttachments7d: number;
    slowTurns30s7d: number;
    oversizedMsgs32Kb7d: number;
    sameBotCollisions7d: number;
    crossBotConcurrent7d: number;
    piHistoryCacheBustScopes: number;
    piHistoryIdleEvictions30m: number;
    windowTruncatedScopes24Kb: number;
    threadsOver20Msgs: number;
    p2SummarizedThreads: number;
  };
  channels: readonly SanitizedChannel7dProfile[];
}

export const SANITIZED_7D_REPLAY_DATASET: Sanitized7dDataset = {
  schemaVersion: 1,
  windowDays: 7,
  serverOrigin: 'https://workspace.example.test',
  channelsScanned: 34,
  expectedTotals: {
    activeChannels7d: 12,
    totalMessages7d: 741,
    totalThreads7d: 76,
    totalBotTurns7d: 494,
    totalImageAttachments7d: 245,
    totalAttachments7d: 382,
    slowTurns30s7d: 366,
    oversizedMsgs32Kb7d: 0,
    sameBotCollisions7d: 72,
    crossBotConcurrent7d: 215,
    piHistoryCacheBustScopes: 0,
    piHistoryIdleEvictions30m: 94,
    windowTruncatedScopes24Kb: 13,
    threadsOver20Msgs: 7,
    p2SummarizedThreads: 76,
  },
  channels: [
    {
      channelKey: 'ch-01-studio-render-lab',
      name: 'studio-render-lab',
      kind: 'channel',
      replyMode: 'follow_source',
      messages7d: 265,
      threads7d: 23,
      botTurns7d: 182,
      humanMsgs7d: 83,
      imageAttachments7d: 133,
      totalAttachments7d: 185,
      slowTurns30s7d: 151,
      oversizedMsgs24Kb7d: 0,
      oversizedMsgs32Kb7d: 0,
      sameBotCollisions7d: 56,
      crossBotConcurrent7d: 154,
      piHistoryCacheBustScopes: 0,
      piHistoryIdleEvictions30m: 26,
      windowTruncatedScopes24Kb: 4,
      threadsOver20Msgs: 3,
      p2SummarizedThreads: 23,
      botNames: ['Lead Bot', 'Media Bot', 'Render Dev Bot', 'Render Lead Bot', 'Render QA Bot', 'Win Worker Bot'],
      topThreads: [
        {
          threadKey: 'th-render-01',
          rootPreview: 'Reviewed latest 3D render captures and modular mesh kit; switching from procedural boxes to authored PBR assets.',
          replyCount: 83,
          botTurnCount: 58,
          imageCount: 51,
          totalBytes: 96_060,
          exceeds20Msgs: true,
          exceeds24KbWindow: true,
          exceedsPiHistoryLimits: false,
          idleEvictions30m: 9,
          sameBotCollisions: 48,
          branchSummaryPreview: '[Render Dev Bot] All four rework items passed 1080p capture at 68.1 FPS and were handed off to QA with two negative checks.',
        },
        {
          threadKey: 'th-render-02',
          rootPreview: 'Milestone gate review: P1 greybox integration is 35% complete; P2–P5 remain blocked on collider alignment.',
          replyCount: 22,
          botTurnCount: 19,
          imageCount: 27,
          totalBytes: 43_618,
          exceeds20Msgs: true,
          exceeds24KbWindow: true,
          exceedsPiHistoryLimits: false,
          idleEvictions30m: 0,
          sameBotCollisions: 3,
          branchSummaryPreview: '[Lead Bot] Scheduled run skipped per pause request; build and QA schedules remain paused pending confirmation.',
        },
        {
          threadKey: 'th-render-03',
          rootPreview: 'Win Worker Bot can benchmark sightline and occlusion parameters while Render Dev Bot implements them in engine.',
          replyCount: 25,
          botTurnCount: 22,
          imageCount: 12,
          totalBytes: 31_334,
          exceeds20Msgs: true,
          exceeds24KbWindow: true,
          exceedsPiHistoryLimits: false,
          idleEvictions30m: 0,
          sameBotCollisions: 4,
          branchSummaryPreview: '[Win Worker Bot] Completed raw evidence verification across all benchmarked visibility parameters.',
        },
      ],
    },
    {
      channelKey: 'ch-02-indie-adventure-art',
      name: 'indie-adventure-art',
      kind: 'channel',
      replyMode: 'follow_source',
      messages7d: 175,
      threads7d: 26,
      botTurns7d: 139,
      humanMsgs7d: 36,
      imageAttachments7d: 69,
      totalAttachments7d: 130,
      slowTurns30s7d: 93,
      oversizedMsgs24Kb7d: 0,
      oversizedMsgs32Kb7d: 0,
      sameBotCollisions7d: 11,
      crossBotConcurrent7d: 58,
      piHistoryCacheBustScopes: 0,
      piHistoryIdleEvictions30m: 12,
      windowTruncatedScopes24Kb: 3,
      threadsOver20Msgs: 2,
      p2SummarizedThreads: 26,
      botNames: ['Lead Bot', 'Media Bot', 'Render Dev Bot', 'Render Lead Bot', 'Render QA Bot', 'Win Worker Bot'],
      topThreads: [
        {
          threadKey: 'th-art-01',
          rootPreview: 'Independent review of build 0.2 confirmed the core loop works, while terrain streaming still needs elevation fixes.',
          replyCount: 21,
          botTurnCount: 18,
          imageCount: 6,
          totalBytes: 28_062,
          exceeds20Msgs: true,
          exceeds24KbWindow: true,
          exceedsPiHistoryLimits: false,
          idleEvictions30m: 1,
          sameBotCollisions: 6,
          branchSummaryPreview: '[Win Worker Bot] Completed input control re-test; captured diagnostic traces for movement calibration.',
        },
        {
          threadKey: 'th-art-02',
          rootPreview: 'Identified four collision mesh root causes behind invisible walls and scheduled a clean 3D terrain pass.',
          replyCount: 31,
          botTurnCount: 29,
          imageCount: 2,
          totalBytes: 25_728,
          exceeds20Msgs: true,
          exceeds24KbWindow: true,
          exceedsPiHistoryLimits: false,
          idleEvictions30m: 2,
          sameBotCollisions: 0,
          branchSummaryPreview: '[Lead Bot] Fixed and merged regression patch to origin/main and triggered production verification.',
        },
      ],
    },
    {
      channelKey: 'ch-03-adapter-core',
      name: 'adapter-core',
      kind: 'channel',
      replyMode: 'follow_source',
      messages7d: 124,
      threads7d: 11,
      botTurns7d: 70,
      humanMsgs7d: 54,
      imageAttachments7d: 16,
      totalAttachments7d: 33,
      slowTurns30s7d: 51,
      oversizedMsgs24Kb7d: 0,
      oversizedMsgs32Kb7d: 0,
      sameBotCollisions7d: 4,
      crossBotConcurrent7d: 2,
      piHistoryCacheBustScopes: 0,
      piHistoryIdleEvictions30m: 20,
      windowTruncatedScopes24Kb: 2,
      threadsOver20Msgs: 1,
      p2SummarizedThreads: 11,
      botNames: ['Lead Bot', 'Win Worker Bot'],
      topThreads: [
        {
          threadKey: 'th-adapter-01',
          rootPreview: 'Thread queue stalls stem from strict FIFO serialization instead of live steering and single-inbox coalescing.',
          replyCount: 35,
          botTurnCount: 19,
          imageCount: 1,
          totalBytes: 75_796,
          exceeds20Msgs: true,
          exceeds24KbWindow: true,
          exceedsPiHistoryLimits: false,
          idleEvictions30m: 7,
          sameBotCollisions: 1,
          branchSummaryPreview: '[Lead Bot] All 9 L1–L4 and P0–P2 parity probes resolved with 0 open gaps across 12 active channels.',
        },
      ],
    },
    {
      channelKey: 'ch-04-win-node-ops',
      name: 'win-node-ops',
      kind: 'channel',
      replyMode: 'follow_source',
      messages7d: 46,
      threads7d: 3,
      botTurns7d: 25,
      humanMsgs7d: 21,
      imageAttachments7d: 2,
      totalAttachments7d: 4,
      slowTurns30s7d: 18,
      oversizedMsgs24Kb7d: 0,
      oversizedMsgs32Kb7d: 0,
      sameBotCollisions7d: 0,
      crossBotConcurrent7d: 1,
      piHistoryCacheBustScopes: 0,
      piHistoryIdleEvictions30m: 6,
      windowTruncatedScopes24Kb: 1,
      threadsOver20Msgs: 1,
      p2SummarizedThreads: 3,
      botNames: ['Lead Bot', 'Win Worker Bot'],
      topThreads: [
        {
          threadKey: 'th-win-01',
          rootPreview: 'Verify remote Windows node daemon autostart, junction symlink handling, and hosted snapshot preview.',
          replyCount: 25,
          botTurnCount: 13,
          imageCount: 2,
          totalBytes: 20_628,
          exceeds20Msgs: true,
          exceeds24KbWindow: true,
          exceedsPiHistoryLimits: false,
          idleEvictions30m: 3,
          sameBotCollisions: 0,
          branchSummaryPreview: '[Lead Bot] Merged cross-platform junction fix and verified smooth restart across both daemon profiles.',
        },
      ],
    },
    {
      channelKey: 'ch-05-e2e-regression',
      name: 'e2e-regression',
      kind: 'channel',
      replyMode: 'follow_source',
      messages7d: 23,
      threads7d: 2,
      botTurns7d: 20,
      humanMsgs7d: 3,
      imageAttachments7d: 0,
      totalAttachments7d: 0,
      slowTurns30s7d: 9,
      oversizedMsgs24Kb7d: 0,
      oversizedMsgs32Kb7d: 0,
      sameBotCollisions7d: 0,
      crossBotConcurrent7d: 0,
      piHistoryCacheBustScopes: 0,
      piHistoryIdleEvictions30m: 8,
      windowTruncatedScopes24Kb: 1,
      threadsOver20Msgs: 0,
      p2SummarizedThreads: 2,
      botNames: ['E2E Runner Bot', 'Lead Bot'],
      topThreads: [
        {
          threadKey: 'th-e2e-01',
          rootPreview: 'Triaged 11 failing E2E specs into 4 genuine UI/scroll regressions and 7 timing expectations.',
          replyCount: 1,
          botTurnCount: 1,
          imageCount: 0,
          totalBytes: 7_530,
          exceeds20Msgs: false,
          exceeds24KbWindow: false,
          exceedsPiHistoryLimits: false,
          idleEvictions30m: 0,
          sameBotCollisions: 0,
          branchSummaryPreview: '[Lead Bot] Fixed all 5 genuine UI regressions and confirmed full E2E suite green.',
        },
      ],
    },
    {
      channelKey: 'ch-06-mobile-engine-ci',
      name: 'mobile-engine-ci',
      kind: 'channel',
      replyMode: 'follow_source',
      messages7d: 38,
      threads7d: 3,
      botTurns7d: 19,
      humanMsgs7d: 19,
      imageAttachments7d: 1,
      totalAttachments7d: 1,
      slowTurns30s7d: 16,
      oversizedMsgs24Kb7d: 0,
      oversizedMsgs32Kb7d: 0,
      sameBotCollisions7d: 0,
      crossBotConcurrent7d: 0,
      piHistoryCacheBustScopes: 0,
      piHistoryIdleEvictions30m: 9,
      windowTruncatedScopes24Kb: 1,
      threadsOver20Msgs: 0,
      p2SummarizedThreads: 3,
      botNames: ['Lead Bot'],
      topThreads: [
        {
          threadKey: 'th-ci-01',
          rootPreview: 'Consolidate tag-triggered mobile CI build workflow and single-region CDN deployment.',
          replyCount: 5,
          botTurnCount: 3,
          imageCount: 0,
          totalBytes: 14_474,
          exceeds20Msgs: false,
          exceeds24KbWindow: false,
          exceedsPiHistoryLimits: false,
          idleEvictions30m: 1,
          sameBotCollisions: 0,
          branchSummaryPreview: '[Lead Bot] Merged tag-driven mobile CI workflow cleanly and removed temporary feature branch.',
        },
      ],
    },
    {
      channelKey: 'ch-07-product-design',
      name: 'product-design',
      kind: 'channel',
      replyMode: 'follow_source',
      messages7d: 17,
      threads7d: 3,
      botTurns7d: 11,
      humanMsgs7d: 6,
      imageAttachments7d: 3,
      totalAttachments7d: 3,
      slowTurns30s7d: 5,
      oversizedMsgs24Kb7d: 0,
      oversizedMsgs32Kb7d: 0,
      sameBotCollisions7d: 1,
      crossBotConcurrent7d: 0,
      piHistoryCacheBustScopes: 0,
      piHistoryIdleEvictions30m: 4,
      windowTruncatedScopes24Kb: 0,
      threadsOver20Msgs: 0,
      p2SummarizedThreads: 3,
      botNames: ['Lead Bot'],
      topThreads: [
        {
          threadKey: 'th-design-01',
          rootPreview: 'Compare agent runtime architecture tradeoffs and prioritize zero-migration context improvements.',
          replyCount: 2,
          botTurnCount: 2,
          imageCount: 0,
          totalBytes: 16_128,
          exceeds20Msgs: false,
          exceeds24KbWindow: false,
          exceedsPiHistoryLimits: false,
          idleEvictions30m: 0,
          sameBotCollisions: 1,
          branchSummaryPreview: '[Lead Bot] Prioritized P0–P2 roadmap with zero DB migrations and real integration coverage.',
        },
      ],
    },
    {
      channelKey: 'ch-08-store-release',
      name: 'store-release',
      kind: 'channel',
      replyMode: 'follow_source',
      messages7d: 15,
      threads7d: 2,
      botTurns7d: 8,
      humanMsgs7d: 7,
      imageAttachments7d: 9,
      totalAttachments7d: 9,
      slowTurns30s7d: 6,
      oversizedMsgs24Kb7d: 0,
      oversizedMsgs32Kb7d: 0,
      sameBotCollisions7d: 0,
      crossBotConcurrent7d: 0,
      piHistoryCacheBustScopes: 0,
      piHistoryIdleEvictions30m: 2,
      windowTruncatedScopes24Kb: 0,
      threadsOver20Msgs: 0,
      p2SummarizedThreads: 2,
      botNames: ['Lead Bot'],
      topThreads: [
        {
          threadKey: 'th-store-01',
          rootPreview: 'Audit store submission prerequisites, SDK compliance checklist, and build signing notes.',
          replyCount: 1,
          botTurnCount: 1,
          imageCount: 0,
          totalBytes: 4_589,
          exceeds20Msgs: false,
          exceeds24KbWindow: false,
          exceedsPiHistoryLimits: false,
          idleEvictions30m: 0,
          sameBotCollisions: 0,
          branchSummaryPreview: '[Lead Bot] Verified developer account requirements and documented submission checklist.',
        },
      ],
    },
    {
      channelKey: 'ch-09-bugfix-triage',
      name: 'bugfix-triage',
      kind: 'channel',
      replyMode: 'follow_source',
      messages7d: 14,
      threads7d: 1,
      botTurns7d: 8,
      humanMsgs7d: 6,
      imageAttachments7d: 8,
      totalAttachments7d: 8,
      slowTurns30s7d: 6,
      oversizedMsgs24Kb7d: 0,
      oversizedMsgs32Kb7d: 0,
      sameBotCollisions7d: 0,
      crossBotConcurrent7d: 0,
      piHistoryCacheBustScopes: 0,
      piHistoryIdleEvictions30m: 4,
      windowTruncatedScopes24Kb: 0,
      threadsOver20Msgs: 0,
      p2SummarizedThreads: 1,
      botNames: ['Lead Bot'],
      topThreads: [
        {
          threadKey: 'th-bugfix-01',
          rootPreview: 'Fix nested Markdown list Tab/Shift+Tab indentation behavior in composer.',
          replyCount: 3,
          botTurnCount: 2,
          imageCount: 0,
          totalBytes: 5_134,
          exceeds20Msgs: false,
          exceeds24KbWindow: false,
          exceedsPiHistoryLimits: false,
          idleEvictions30m: 1,
          sameBotCollisions: 0,
          branchSummaryPreview: '[Lead Bot] Verified nested list keyboard navigation and merged fix to main.',
        },
      ],
    },
    {
      channelKey: 'ch-10-team-ops',
      name: 'team-ops',
      kind: 'channel',
      replyMode: 'follow_source',
      messages7d: 11,
      threads7d: 2,
      botTurns7d: 6,
      humanMsgs7d: 5,
      imageAttachments7d: 0,
      totalAttachments7d: 0,
      slowTurns30s7d: 5,
      oversizedMsgs24Kb7d: 0,
      oversizedMsgs32Kb7d: 0,
      sameBotCollisions7d: 0,
      crossBotConcurrent7d: 0,
      piHistoryCacheBustScopes: 0,
      piHistoryIdleEvictions30m: 2,
      windowTruncatedScopes24Kb: 0,
      threadsOver20Msgs: 0,
      p2SummarizedThreads: 2,
      botNames: ['Lead Bot'],
      topThreads: [
        {
          threadKey: 'th-ops-01',
          rootPreview: 'Sync staging deployment (192.0.2.10:4000) and refresh team guardrail checklists.',
          replyCount: 5,
          botTurnCount: 3,
          imageCount: 0,
          totalBytes: 4_672,
          exceeds20Msgs: false,
          exceeds24KbWindow: false,
          exceedsPiHistoryLimits: false,
          idleEvictions30m: 1,
          sameBotCollisions: 0,
          branchSummaryPreview: '[Lead Bot] Deployed latest main to staging 192.0.2.10:4000 and verified zero config drift.',
        },
      ],
    },
    {
      channelKey: 'ch-11-window-mgr-proto',
      name: 'window-mgr-proto',
      kind: 'channel',
      replyMode: 'follow_source',
      messages7d: 11,
      threads7d: 0,
      botTurns7d: 5,
      humanMsgs7d: 6,
      imageAttachments7d: 3,
      totalAttachments7d: 7,
      slowTurns30s7d: 5,
      oversizedMsgs24Kb7d: 0,
      oversizedMsgs32Kb7d: 0,
      sameBotCollisions7d: 0,
      crossBotConcurrent7d: 0,
      piHistoryCacheBustScopes: 0,
      piHistoryIdleEvictions30m: 1,
      windowTruncatedScopes24Kb: 1,
      threadsOver20Msgs: 0,
      p2SummarizedThreads: 0,
      botNames: ['Lead Bot'],
      topThreads: [],
    },
    {
      channelKey: 'ch-12-media-pipeline',
      name: 'media-pipeline',
      kind: 'channel',
      replyMode: 'follow_source',
      messages7d: 2,
      threads7d: 0,
      botTurns7d: 1,
      humanMsgs7d: 1,
      imageAttachments7d: 1,
      totalAttachments7d: 2,
      slowTurns30s7d: 1,
      oversizedMsgs24Kb7d: 0,
      oversizedMsgs32Kb7d: 0,
      sameBotCollisions7d: 0,
      crossBotConcurrent7d: 0,
      piHistoryCacheBustScopes: 0,
      piHistoryIdleEvictions30m: 0,
      windowTruncatedScopes24Kb: 0,
      threadsOver20Msgs: 0,
      p2SummarizedThreads: 0,
      botNames: ['Media Bot'],
      topThreads: [],
    },
  ],
};

export interface SanitizationLeakFinding {
  rule: string;
  match: string;
}

const SANITIZATION_FORBIDDEN_RULES: ReadonlyArray<{ rule: string; regex: RegExp }> = [
  { rule: 'private_rfc1918_10_ip', regex: /\b10\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/g },
  { rule: 'private_rfc1918_192_168_ip', regex: /\b192\.168\.\d{1,3}\.\d{1,3}\b/g },
  { rule: 'private_rfc1918_172_ip', regex: /\b172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}\b/g },
  { rule: 'real_user_home_path', regex: /(?:\/Users\/|\/home\/|[A-Z]:\\Users\\)[A-Za-z0-9._-]+/g },
  { rule: 'bearer_token', regex: /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}\b/gi },
  { rule: 'bubai_bot_token', regex: /\b(?:bot-server|bot)_[A-Za-z0-9_-]{12,}\b/g },
  { rule: 'openai_like_key', regex: /\bsk-[A-Za-z0-9_-]{16,}\b/g },
  { rule: 'github_pat', regex: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g },
  { rule: 'private_key_pem', regex: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g },
  { rule: 'prod_origin_url', regex: /https?:\/\/(?:www\.)?bubai\.app\b/gi },
  { rule: 'real_uuid_v4', regex: /\b[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/gi },
  { rule: 'non_example_email', regex: /\b[A-Za-z0-9._%+-]+@(?!example\.(?:test|com|org)\b)[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/gi },
];

/**
 * Audits serialized fixture JSON or text to prove no real LAN IPs, user home paths,
 * production domains, credentials, real emails, or raw production UUIDs leaked in.
 */
export function auditSanitizedFixtureText(text: string): SanitizationLeakFinding[] {
  const findings: SanitizationLeakFinding[] = [];
  for (const { rule, regex } of SANITIZATION_FORBIDDEN_RULES) {
    regex.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = regex.exec(text)) !== null) {
      findings.push({ rule, match: m[0] });
      if (findings.length >= 25) return findings;
    }
  }
  return findings;
}

/**
 * Generates synthetic sanitized long-thread messages modeled on the hotspot
 * `studio-render-lab` 83-reply / 96KB thread (`>20` messages, `>24KB` window,
 * `>30m` idle gaps) for deterministic replay through `PiHistory` and
 * `buildDirectTurnPromptWithMeta`.
 */
export function buildSanitizedLongThreadMessages(count = 80, payloadCharsPerMsg = 1_200): Array<{
  id: string;
  sender: string;
  senderId: string;
  role: 'human' | 'agent';
  content: string;
  createdAt: number;
}> {
  const baseMs = Date.UTC(2026, 11, 22, 9, 0, 0);
  const out: Array<{
    id: string;
    sender: string;
    senderId: string;
    role: 'human' | 'agent';
    content: string;
    createdAt: number;
  }> = [];
  for (let i = 0; i < count; i += 1) {
    const isAgent = i % 2 === 1;
    // Inject deterministic >30m idle gap every 10 turns (matching 94 real 7d idle resumes)
    const gapOffsetMs = Math.floor(i / 10) * 35 * 60_000 + (i % 10) * 90_000;
    const filler = `block-${i.toString().padStart(2, '0')} `.repeat(Math.ceil(payloadCharsPerMsg / 10)).slice(0, payloadCharsPerMsg);
    out.push({
      id: `syn-msg-${i + 1}`,
      sender: isAgent ? 'Render Dev Bot' : 'Alex',
      senderId: isAgent ? 'bot-render-dev' : 'u-alex',
      role: isAgent ? 'agent' : 'human',
      content: isAgent
        ? `[Turn ${i + 1}] Verified synthetic scene pass #${i + 1}: ${filler}`
        : `[Turn ${i + 1}] Please audit synthetic asset batch #${i + 1}: ${filler}`,
      createdAt: baseMs + gapOffsetMs,
    });
  }
  return out;
}

export interface SeededSanitized7dWorkspace {
  oversizedCanvasFull: string;
  canvasRevision: number;
  expectedTotalPins: number;
  exactSearchMessageId: string;
  pinnedThreadRootId: string;
  pinnedThreadWinnerId: string;
  noisyThreadRootId: string;
  isolatedBridgeRootId: string;
  longThreadRootId: string;
}

/**
 * Seeds a real PGlite channel with sanitized 7-day production stress patterns:
 * - Oversized 4,200-char Canvas (revision 5) + 7 Pins (>5 cap, >400-char content)
 * - Wildcard-sensitive message (`100%_7d_exact`) + decoy (`100XX7dXexact`) +
 *   deleted / progress / running noise rows
 * - Thread A (pinned agent conclusion beats trailing human chatter)
 * - Thread B (only `[[NO_REPLY]]` / running / deleted -> zero bogus summary)
 * - Thread C (isolated bridge thread -> must NEVER leak into main history or `/threads`)
 * - Thread D (24-reply sanitized long thread >20 msgs & >24KB window with >30m gaps)
 */
export async function seedSanitized7dChannelInDb(
  prisma: ChatPrismaClient,
  params: {
    channelId: string;
    humanUserId: string;
    agentId: string;
    agentName: string;
    nowMs?: number;
  },
): Promise<SeededSanitized7dWorkspace> {
  const nowMs = params.nowMs ?? Date.now();
  const baseMs = nowMs - 4 * 24 * 60 * 60_000;

  const canvasHeader = '# Sanitized 7-Day Operations Charter\n- Rule 1: Keep schema migrations zero for context improvements.\n- Rule 2: Enforce beforeToolCall workspace boundaries.\n\n';
  const oversizedCanvasFull = canvasHeader + 'Operational note: verify replay invariants across all 12 active workspace channels. '.repeat(55);
  const canvasRevision = 5;

  await prisma.channelCanvas.upsert({
    where: { channelId: params.channelId },
    update: { content: oversizedCanvasFull, revision: canvasRevision },
    create: { channelId: params.channelId, content: oversizedCanvasFull, revision: canvasRevision },
  });

  // 6 channel-level pins (plus 1 pinned thread reply below = 7 total pins > MAX_CHANNEL_PINS=5)
  for (let i = 1; i <= 6; i += 1) {
    const createdAt = new Date(baseMs + i * 60_000);
    const msg = await prisma.message.create({
      data: {
        channelId: params.channelId,
        senderUserId: params.humanUserId,
        content: `Pinned architectural decision #${i}: ` + `invariant-${i} `.repeat(45),
        createdAt,
        updatedAt: createdAt,
      },
    });
    await prisma.messagePin.create({
      data: {
        channelId: params.channelId,
        messageId: msg.id,
        pinnedByUserId: params.humanUserId,
        pinnedAt: new Date(baseMs + i * 60_000 + 1_000),
      },
    });
  }

  // Wildcard escaping & noise filtering records
  const exactCreated = new Date(baseMs + 20 * 60_000);
  const exactMsg = await prisma.message.create({
    data: {
      channelId: params.channelId,
      senderUserId: params.humanUserId,
      content: 'Audit baseline 100%_7d_exact verified with zero credential leaks',
      attachments: [
        {
          id: 'syn-att-1',
          name: 'sanitized-7d-summary.json',
          mimeType: 'application/json',
          size: 512,
          url: '/api/uploads/syn-att-1',
        },
      ] as unknown as Prisma.InputJsonValue,
      createdAt: exactCreated,
      updatedAt: exactCreated,
    },
  });

  await prisma.message.createMany({
    data: [
      {
        channelId: params.channelId,
        senderUserId: params.humanUserId,
        content: 'Decoy baseline 100XX7dXexact must NOT match escaped ILIKE wildcard',
        createdAt: new Date(baseMs + 21 * 60_000),
      },
      {
        channelId: params.channelId,
        senderAgentId: params.agentId,
        content: 'Progress ping 100%_7d_exact should be filtered out',
        adapterMeta: { messageKind: 'progress' } as unknown as Prisma.InputJsonValue,
        createdAt: new Date(baseMs + 22 * 60_000),
      },
      {
        channelId: params.channelId,
        senderAgentId: params.agentId,
        content: 'Deleted secret 100%_7d_exact should never appear',
        deletedAt: new Date(baseMs + 23 * 60_000),
        createdAt: new Date(baseMs + 23 * 60_000),
      },
    ],
  });

  // Thread A: pinned conclusion wins over trailing chatter
  const threadARoot = await prisma.message.create({
    data: {
      channelId: params.channelId,
      senderUserId: params.humanUserId,
      content: 'Investigate 7-day long-thread cache busting and idle-eviction amnesia',
      createdAt: new Date(baseMs + 40 * 60_000),
    },
  });
  const threadAPinned = await prisma.message.create({
    data: {
      channelId: params.channelId,
      threadId: threadARoot.id,
      senderAgentId: params.agentId,
      content: '**Confirmed resolution**: Append-Only JSONL tree eliminates 94 idle evictions and keeps cache prefix intact.',
      adapterMeta: { messageKind: 'final' } as unknown as Prisma.InputJsonValue,
      card: {
        title: params.agentName,
        status: 'completed',
        startedAt: baseMs + 41 * 60_000,
        finishedAt: baseMs + 42 * 60_000,
      } satisfies MessageCardData as unknown as Prisma.InputJsonValue,
      createdAt: new Date(baseMs + 41 * 60_000),
    },
  });
  await prisma.messagePin.create({
    data: {
      channelId: params.channelId,
      messageId: threadAPinned.id,
      pinnedByUserId: params.humanUserId,
      pinnedAt: new Date(baseMs + 42 * 60_000),
    },
  });
  await prisma.message.create({
    data: {
      channelId: params.channelId,
      threadId: threadARoot.id,
      senderUserId: params.humanUserId,
      content: 'Looks solid, thanks!',
      createdAt: new Date(baseMs + 43 * 60_000),
    },
  });

  // Thread B: noisy / deleted / running / [[NO_REPLY]] only -> must yield NO summary
  const threadBRoot = await prisma.message.create({
    data: {
      channelId: params.channelId,
      senderUserId: params.humanUserId,
      content: 'Pending diagnostic thread with only noise replies',
      createdAt: new Date(baseMs + 50 * 60_000),
    },
  });
  await prisma.message.createMany({
    data: [
      {
        channelId: params.channelId,
        threadId: threadBRoot.id,
        senderAgentId: params.agentId,
        content: '[[NO_REPLY]]',
        createdAt: new Date(baseMs + 51 * 60_000),
      },
      {
        channelId: params.channelId,
        threadId: threadBRoot.id,
        senderAgentId: params.agentId,
        content: 'Running placeholder 100%_7d_exact should never appear',
        card: { title: params.agentName, status: 'running' } as unknown as Prisma.InputJsonValue,
        createdAt: new Date(baseMs + 52 * 60_000),
      },
      {
        channelId: params.channelId,
        threadId: threadBRoot.id,
        senderUserId: params.humanUserId,
        content: 'Deleted internal draft should not become summary',
        deletedAt: new Date(baseMs + 53 * 60_000),
        createdAt: new Date(baseMs + 53 * 60_000),
      },
    ],
  });

  // Thread C: isolated bridge thread -> must NEVER leak into main channel or /threads
  const threadCRoot = await prisma.message.create({
    data: {
      channelId: params.channelId,
      senderUserId: params.humanUserId,
      content: 'Isolated external bridge thread',
      adapterMeta: { bridge: { isolatedThread: true } } as unknown as Prisma.InputJsonValue,
      createdAt: new Date(baseMs + 60 * 60_000),
    },
  });
  await prisma.message.create({
    data: {
      channelId: params.channelId,
      threadId: threadCRoot.id,
      senderAgentId: params.agentId,
      content: 'PRIVATE_BRIDGE_DECISION_MUST_NOT_LEAK',
      createdAt: new Date(baseMs + 61 * 60_000),
    },
  });

  // Thread D: sanitized 24-reply >24KB long thread with >30m idle gaps
  const threadDRoot = await prisma.message.create({
    data: {
      channelId: params.channelId,
      senderUserId: params.humanUserId,
      content: 'Long-running 7-day replay hotspot thread (>20 messages & >24KB sliding window)',
      createdAt: new Date(baseMs + 80 * 60_000),
    },
  });
  const longThreadMsgs = buildSanitizedLongThreadMessages(24, 1_300);
  await prisma.message.createMany({
    data: longThreadMsgs.map((m, idx) => ({
      channelId: params.channelId,
      threadId: threadDRoot.id,
      senderUserId: m.role === 'human' ? params.humanUserId : null,
      senderAgentId: m.role === 'agent' ? params.agentId : null,
      content: m.content,
      ...(m.role === 'agent'
        ? {
            adapterMeta: { messageKind: 'final' } as unknown as Prisma.InputJsonValue,
            card: {
              title: params.agentName,
              status: 'completed',
              startedAt: baseMs + (81 + idx * 35) * 60_000,
              finishedAt: baseMs + (81 + idx * 35) * 60_000 + 45_000,
            } satisfies MessageCardData as unknown as Prisma.InputJsonValue,
          }
        : {}),
      createdAt: new Date(baseMs + (81 + idx * 35) * 60_000),
    })),
  });

  return {
    oversizedCanvasFull,
    canvasRevision,
    expectedTotalPins: 7,
    exactSearchMessageId: exactMsg.id,
    pinnedThreadRootId: threadARoot.id,
    pinnedThreadWinnerId: threadAPinned.id,
    noisyThreadRootId: threadBRoot.id,
    isolatedBridgeRootId: threadCRoot.id,
    longThreadRootId: threadDRoot.id,
  };
}
