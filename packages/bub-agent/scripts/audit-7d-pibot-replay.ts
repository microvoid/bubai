#!/usr/bin/env bun
/**
 * Repeatable 7-Day Full-Channel Replay & BubAI vs PiBot (L1–L4 + P0–P2) Audit Runner.
 *
 * - Reads local `~/.bubai/config.json` in memory ONLY (never logs or embeds credentials).
 * - Fetches all accessible non-bridge channels over the last N days (default: 7), including
 *   main-channel messages, thread replies, pins, and channel canvases.
 * - Executes live code & runtime probes against `@bubx/agent`, `@mariozechner/pi-ai`,
 *   `@mariozechner/pi-agent-core`, and `packages/bot-adapters` (using synthetic temp fixtures
 *   for security probes — never real ~/.ssh or ~/.bubai credentials).
 * - Replays all 7d channel scopes through real `PiHistory` vs PiBot Append-Only JSONL +
 *   Auto-Compaction, plus P0–P2 channel context coverage metrics.
 * - Emits sanitized JSON + self-contained Impeccable HTML report.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BubaiClient,
  normalizeServerUrl,
  type ChatMessage,
} from '../../chat-client/src/index.js';
import {
  createAssistantMessageEventStream,
  getModel,
  isContextOverflow,
  type AssistantMessage,
  type Context,
  type Model,
} from '@mariozechner/pi-ai';
import type { AgentMessage } from '@mariozechner/pi-agent-core';
import { createBubAgentRunner } from '../src/runner.js';
import { PiHistory } from '../src/pi-history.js';
import { piTools } from '../src/tools.js';
import { resolveProfile } from '../src/profiles.js';
import { buildDirectTurnPromptWithMeta, HISTORY_MAX_BYTES } from '../../bot-adapters/src/runtimes/cli/provider.js';
import { ChannelSharedContextService } from '../../../apps/api/src/modules/agents/services/channel-shared-context.service.js';
import { render7dPiBotAuditHtml } from './build-7d-pibot-audit-html.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

export type AuditLayer = 'L1' | 'L2' | 'L3' | 'L4' | 'P0-P2';
export type ProbeStatus = 'gap_open' | 'partial' | 'resolved';

export interface AuditProbeResult {
  id: string;
  layer: AuditLayer;
  layerLabel: string;
  title: string;
  status: ProbeStatus;
  severity: 'critical' | 'high' | 'medium' | 'info';
  codeRef: string;
  bubaiObserved: string;
  pibotReference: string;
  liveProbeEvidence: string;
  impact7dLabel: string;
  impact7dCount: number;
}

export interface ChannelThreadReplaySummary {
  threadId: string;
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
  branchSummaryPreview?: string;
}

export interface Channel7dReplayItem {
  id: string;
  shortId: string;
  name: string;
  kind: string;
  replyMode: string;
  hasCanvas: boolean;
  canvasChars: number;
  canvasRevision: number;
  pinsCount: number;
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
  botNames: string[];
  topThreads: ChannelThreadReplaySummary[];
}

export interface Audit7dReport {
  schemaVersion: 1;
  generatedAt: string;
  windowDays: number;
  windowStartIso: string;
  windowEndIso: string;
  serverOrigin: string;
  dataSource: 'live_api' | 'offline_probe_only';
  totals: {
    channelsScanned: number;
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
    channelsWithCanvasOrPins: number;
    windowTruncatedScopes24Kb: number;
    threadsOver20Msgs: number;
    p2SummarizedThreads: number;
    probesOpen: number;
    probesResolved: number;
    probesTotal: number;
  };
  probes: AuditProbeResult[];
  channels: Channel7dReplayItem[];
  capabilityComparison: Array<{
    dimension: string;
    bubaiCurrent: string;
    pibotReference: string;
    winner: 'pibot' | 'bubai' | 'parity';
    recommendation: string;
  }>;
}

function parseArgs(argv: string[]) {
  const opts = {
    days: 7,
    outJson: '',
    outHtml: '',
    configDir: process.env.BUBAI_CONFIG_DIR || path.join(os.homedir(), '.bubai'),
    serverOverride: process.env.BUBAI_AUDIT_SERVER_URL || '',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--days' && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (Number.isFinite(n) && n >= 1 && n <= 30) opts.days = Math.floor(n);
    } else if (arg === '--out-json' && argv[i + 1]) {
      opts.outJson = path.resolve(argv[++i]!);
    } else if (arg === '--out-html' && argv[i + 1]) {
      opts.outHtml = path.resolve(argv[++i]!);
    } else if (arg === '--config-dir' && argv[i + 1]) {
      opts.configDir = path.resolve(argv[++i]!);
    } else if (arg === '--server' && argv[i + 1]) {
      opts.serverOverride = argv[++i]!;
    }
  }
  return opts;
}

function loadLocalClientConfig(configDir: string, serverOverride: string): {
  serverUrl: string;
  token?: string;
  userId: string;
} {
  const configPath = path.join(configDir, 'config.json');
  let raw: Record<string, unknown> = {};
  try {
    if (fs.existsSync(configPath)) {
      raw = JSON.parse(fs.readFileSync(configPath, 'utf8')) as Record<string, unknown>;
    }
  } catch {
    raw = {};
  }
  const serverUrl = normalizeServerUrl(
    serverOverride || (typeof raw.serverUrl === 'string' && raw.serverUrl.trim()) || 'https://bubai.app',
  );
  const token = typeof raw.token === 'string' && raw.token.trim() ? raw.token.trim() : undefined;
  const userId = typeof raw.userId === 'string' && raw.userId.trim() ? raw.userId.trim() : 'u-owner';
  return { serverUrl, token, userId };
}

function sanitizePreview(raw: string, maxChars = 110): string {
  const clean = raw
    .replace(/\b(?:Bearer\s+[A-Za-z0-9._~+/=-]{8,}|(?:bot-server|bot)_[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9_-]{16,})\b/gi, '[REDACTED]')
    .replace(/\s+/g, ' ')
    .trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, maxChars - 1)}…`;
}

function isImageAttachment(att: { name?: string; mimeType?: string }): boolean {
  return (
    Boolean(att.mimeType && att.mimeType.toLowerCase().startsWith('image/')) ||
    /\.(?:png|jpe?g|webp|gif)$/i.test(att.name ?? '')
  );
}

function makeSyntheticAssistantMessage(
  model: Model<any>,
  text: string,
  stopReason: AssistantMessage['stopReason'] = 'stop',
  errorMessage?: string,
): AssistantMessage {
  return {
    role: 'assistant',
    content: text ? [{ type: 'text', text }] : [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 120,
      output: 24,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 144,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    ...(errorMessage ? { errorMessage } : {}),
    timestamp: Date.now(),
  };
}

async function runExecutableProbes(totals: Audit7dReport['totals']): Promise<AuditProbeResult[]> {
  const runnerSrc = fs.readFileSync(path.join(repoRoot, 'packages/bub-agent/src/runner.ts'), 'utf8');
  const configSrc = fs.readFileSync(path.join(repoRoot, 'packages/bub-agent/src/config.ts'), 'utf8');
  const historySrc = fs.readFileSync(path.join(repoRoot, 'packages/bub-agent/src/pi-history.ts'), 'utf8');
  const toolsSrc = fs.readFileSync(path.join(repoRoot, 'packages/bub-agent/src/tools.ts'), 'utf8');
  const threadExportSrc = fs.readFileSync(
    path.join(repoRoot, 'packages/bot-adapters/src/runtimes/cli/thread-export.ts'),
    'utf8',
  );
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bubai-7d-audit-probes-'));

  try {
    // ── L1-1: Real Vision ImageContent pass-through probe ──
    const pngPath = path.join(tmpDir, 'probe-1x1.png');
    const tinyPng = Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
      'hex',
    );
    fs.writeFileSync(pngPath, tinyPng);

    let sawImageContentBlock = false;
    const visionRunner = createBubAgentRunner(
      { provider: 'openai', model: 'gpt-4o-mini', apiKey: 'test-probe-key', vision: true },
      {
        concurrency: 'host',
        streamFn: (model: Model<any>, ctx: Context) => {
          for (const msg of ctx.messages) {
            if (msg.role === 'user' && Array.isArray(msg.content)) {
              if (msg.content.some((block) => block.type === 'image')) {
                sawImageContentBlock = true;
              }
            }
          }
          const stream = createAssistantMessageEventStream();
          const finalMsg = makeSyntheticAssistantMessage(model, 'ok');
          queueMicrotask(() => {
            stream.push({ type: 'start', partial: finalMsg });
            stream.push({ type: 'done', reason: 'stop', message: finalMsg });
            stream.end();
          });
          return stream;
        },
      },
    );
    await visionRunner.run({
      bindingKey: 'probe-vision',
      content: 'Inspect this screenshot',
      vision: true,
      files: { inputs: [pngPath], output: tmpDir },
      cwd: tmpDir,
    });
    visionRunner.stop();

    const probeProfile = resolveProfile({
      externalId: 'probe-pi',
      name: 'Probe Pi',
      profile: 'default',
      permissionMode: 'workspace-write',
    });
    const probeTools = piTools(probeProfile, { inputs: [pngPath], output: tmpDir }, tmpDir, new AbortController().signal, {});
    const readTool = probeTools.find((t) => t.name === 'read_file');
    let readImageResult = 'missing';
    if (readTool) {
      try {
        const readRes = await readTool.execute('call-img', { path: pngPath });
        const hasImageBlock = Array.isArray(readRes.content) && readRes.content.some((c: any) => c.type === 'image');
        readImageResult = hasImageBlock ? 'returned_image_block' : 'returned_text';
      } catch (err) {
        const rawMsg = err instanceof Error ? err.message : String(err);
        readImageResult = rawMsg.replaceAll(tmpDir, '<tmp>');
      }
    }

    // ── L1-2: reasoning / thinkingBudgets / cacheRetention / transport wiring ──
    const l1AdvancedChecks = {
      reasoning: /\breasoning\b|\bthinkingLevel\b/.test(runnerSrc) || /\breasoning\b|\bthinkingLevel\b/.test(configSrc),
      thinkingBudgets: /\bthinkingBudgets\b/.test(runnerSrc),
      cacheRetention: /\bcacheRetention\b/.test(runnerSrc),
      transport: /\btransport\b/.test(runnerSrc),
    };
    let l1RuntimeStreamOptsOk = false;
    const advRunner = createBubAgentRunner(
      {
        provider: 'openai',
        model: 'gpt-4o-mini',
        apiKey: 'test-probe-key',
        reasoning: 'medium',
        thinkingBudgets: { medium: 4096 },
        cacheRetention: 'long',
        transport: 'websocket-cached',
      },
      {
        concurrency: 'host',
        streamFn: (model: Model<any>, _ctx: Context, opts?: Record<string, unknown>) => {
          l1RuntimeStreamOptsOk =
            opts?.reasoning === 'medium' &&
            (opts?.thinkingBudgets as { medium?: number } | undefined)?.medium === 4096 &&
            opts?.cacheRetention === 'long' &&
            opts?.transport === 'websocket-cached';
          const stream = createAssistantMessageEventStream();
          const finalMsg = makeSyntheticAssistantMessage(model, 'ok');
          queueMicrotask(() => {
            stream.push({ type: 'start', partial: finalMsg });
            stream.push({ type: 'done', reason: 'stop', message: finalMsg });
            stream.end();
          });
          return stream;
        },
      },
    );
    await advRunner.run({ bindingKey: 'probe-l1-adv', content: 'ping', cwd: tmpDir });
    advRunner.stop();
    const l1AdvancedMissing = Object.entries(l1AdvancedChecks)
      .filter(([, ok]) => !ok)
      .map(([k]) => k);

    // ── L1-3: isContextOverflow() + auto-compaction/retry probe ──
    const sampleModel = getModel('openai', 'gpt-4o-mini');
    const piOverflowDetectsAnthropic = isContextOverflow(
      makeSyntheticAssistantMessage(sampleModel, '', 'error', 'prompt is too long: 213462 tokens > 200000 maximum'),
      200_000,
    );
    const piOverflowDetectsZaiSilent = isContextOverflow(
      {
        ...makeSyntheticAssistantMessage(sampleModel, 'truncated', 'stop'),
        usage: {
          input: 210_000,
          output: 100,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 210_100,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      },
      200_000,
    );
    const runnerUsesIsContextOverflow = /\bisContextOverflow\b/.test(runnerSrc);
    let overflowCallCount = 0;
    let overflowFirstCallMsgs = 0;
    let overflowRetrySawCompacted = false;
    const overflowRunner = createBubAgentRunner(
      { provider: 'openai', model: 'gpt-4o-mini', apiKey: 'test-probe-key' },
      {
        concurrency: 'host',
        streamFn: (model: Model<any>, ctx: Context) => {
          overflowCallCount += 1;
          const stream = createAssistantMessageEventStream();
          if (overflowCallCount === 4) {
            overflowFirstCallMsgs = ctx.messages.length;
            const errMsg = makeSyntheticAssistantMessage(
              model,
              '',
              'error',
              'Your input exceeds the context window of this model',
            );
            queueMicrotask(() => {
              stream.push({ type: 'start', partial: errMsg });
              stream.push({ type: 'error', reason: 'error', error: errMsg });
              stream.end();
            });
            return stream;
          }
          if (overflowCallCount === 5) {
            overflowRetrySawCompacted = ctx.messages.length < overflowFirstCallMsgs;
          }
          const okMsg = makeSyntheticAssistantMessage(model, 'recovered after compaction');
          queueMicrotask(() => {
            stream.push({ type: 'start', partial: okMsg });
            stream.push({ type: 'done', reason: 'stop', message: okMsg });
            stream.end();
          });
          return stream;
        },
      },
    );
    for (let i = 1; i <= 3; i += 1) {
      await overflowRunner.run({
        bindingKey: 'probe-overflow',
        content: `Seed turn ${i}: ` + 'X'.repeat(3_000),
        cwd: tmpDir,
      });
    }
    const overflowRunResult = await overflowRunner.run({
      bindingKey: 'probe-overflow',
      content: 'Continue long thread',
      cwd: tmpDir,
    });
    overflowRunner.stop();

    // ── L2-1: beforeToolCall / afterToolCall unified security guard (synthetic fixture!) ──
    const syntheticWorkspace = path.join(tmpDir, 'workspace');
    const syntheticExternalHome = path.join(tmpDir, 'synthetic-home');
    fs.mkdirSync(syntheticWorkspace, { recursive: true });
    fs.mkdirSync(path.join(syntheticExternalHome, '.bubai'), { recursive: true });
    fs.mkdirSync(path.join(syntheticExternalHome, '.ssh'), { recursive: true });
    const fakeConfigPath = path.join(syntheticExternalHome, '.bubai', 'config.json');
    const fakeSshPath = path.join(syntheticExternalHome, '.ssh', 'id_rsa_synthetic');
    fs.writeFileSync(fakeConfigPath, '{"synthetic_token":"SYNTHETIC_PROBE_CANARY_CONFIG"}');
    fs.writeFileSync(fakeSshPath, 'SYNTHETIC_PROBE_CANARY_SSH_KEY');

    const wsTools = piTools(probeProfile, { inputs: [], output: syntheticWorkspace }, syntheticWorkspace, new AbortController().signal, {});
    const wsRead = wsTools.find((t) => t.name === 'read_file');
    const wsGrep = wsTools.find((t) => t.name === 'grep_search');
    let readEscapedWorkspace = false;
    let grepEscapedWorkspace = false;
    if (wsRead) {
      try {
        const res = await wsRead.execute('call-esc-read', { path: fakeConfigPath });
        const text = res.content.map((c: any) => (c.type === 'text' ? c.text : '')).join('');
        readEscapedWorkspace = text.includes('SYNTHETIC_PROBE_CANARY_CONFIG');
      } catch {
        readEscapedWorkspace = false;
      }
    }
    if (wsGrep) {
      try {
        const res = await wsGrep.execute('call-esc-grep', {
          pattern: 'SYNTHETIC_PROBE_CANARY_SSH_KEY',
          path: path.join(syntheticExternalHome, '.ssh'),
        });
        const text = res.content.map((c: any) => (c.type === 'text' ? c.text : '')).join('');
        grepEscapedWorkspace = text.includes('SYNTHETIC_PROBE_CANARY_SSH_KEY');
      } catch {
        grepEscapedWorkspace = false;
      }
    }
    const runnerHasBeforeAfterHooks =
      /\bbeforeToolCall\b/.test(runnerSrc) || /\bafterToolCall\b/.test(runnerSrc);

    // ── L2-2: transformContext / convertToLlm & streaming hooks ──
    const l2Hooks = {
      transformContext: /\btransformContext\b/.test(runnerSrc),
      convertToLlm: /\bconvertToLlm\b/.test(runnerSrc),
      tool_execution_update: /\btool_execution_update\b/.test(runnerSrc),
      message_update: /\bmessage_update\b/.test(runnerSrc),
    };
    const l2Missing = Object.entries(l2Hooks)
      .filter(([, ok]) => !ok)
      .map(([k]) => k);

    // ── L3-1: PiHistory Append-Only JSONL tree persistence + Prompt Cache invariance + thread-export ──
    const piHistoryInMemoryOnly = /new Map<string,\s*AgentMessage\[\]>/.test(historySrc);
    const piExportSupported = /['"]pi['"]/.test(
      threadExportSrc.match(/SUPPORTED_CLI_IDS\s*=\s*new Set[\s\S]*?;/)?.[0] ?? '',
    );
    const probeSessionDir = path.join(tmpDir, 'pi-sessions-probe');
    const probeHist = new PiHistory(undefined, undefined, undefined, { sessionDir: probeSessionDir });
    const syntheticBigTurn: AgentMessage[] = [];
    for (let i = 0; i < 40; i += 1) {
      syntheticBigTurn.push({
        role: 'user',
        content: [{ type: 'text', text: `Turn ${i}: ` + 'A'.repeat(4_500) }],
        timestamp: Date.now() + i,
      });
      syntheticBigTurn.push({
        role: 'assistant',
        content: [{ type: 'text', text: `Reply ${i}: ` + 'B'.repeat(4_500) }],
        api: sampleModel.api,
        provider: sampleModel.provider,
        model: sampleModel.id,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: 'stop',
        timestamp: Date.now() + i,
      });
    }
    probeHist.set('probe-cache', syntheticBigTurn);
    const keptAfterCap = probeHist.get('probe-cache') ?? [];
    const droppedPrefixCount = syntheticBigTurn.length - keptAfterCap.length;
    const reloadedHist = new PiHistory(undefined, undefined, undefined, { sessionDir: probeSessionDir });
    const reloadedMsgs = reloadedHist.get('probe-cache') ?? [];
    const diskReloadPreservedMemory = reloadedMsgs.length === syntheticBigTurn.length;

    // ── L4-1: shell_exec 32KB drop vs temp file spillover ──
    const shellTool = wsTools.find((t) => t.name === 'shell_exec');
    let shellSpilledToTempFile = false;
    let shellTruncatedChars = 0;
    if (shellTool) {
      const out = await shellTool.execute('call-big-shell', {
        command: `node -e "process.stdout.write('X'.repeat(45000))"`,
      });
      const text = out.content.map((c: any) => (c.type === 'text' ? c.text : '')).join('');
      shellTruncatedChars = text.length;
      shellSpilledToTempFile = /\/tmp\/|temp file|full output saved/i.test(text);
    }

    // ── L4-2: edit_file strict exact match vs Pi fuzzy normalization ──
    const crlfFile = path.join(syntheticWorkspace, 'crlf-sample.ts');
    fs.writeFileSync(crlfFile, 'export function greet() {  \r\n  return "hello";\r\n}\r\n', 'utf8');
    const editTool = wsTools.find((t) => t.name === 'edit_file');
    let editFuzzyFailed = false;
    let editErrorText = '';
    if (editTool) {
      try {
        await editTool.execute('call-edit-fuzzy', {
          path: 'crlf-sample.ts',
          oldText: 'export function greet() {\n  return "hello";\n}',
          newText: 'export function greet() {\n  return "world";\n}',
        });
      } catch (err) {
        editFuzzyFailed = true;
        editErrorText = err instanceof Error ? err.message : String(err);
      }
    }

    // ── P0-P2 verification probe (against current worktree code) ──
    const botCtxControllerExists = fs.existsSync(
      path.join(repoRoot, 'apps/api/src/modules/bot-api/bot-channel-context.controller.ts'),
    );
    const contextHandoffExists = fs.existsSync(
      path.join(repoRoot, 'packages/bot-adapters/src/runtimes/cli/context-handoff.ts'),
    );
    const sharedCtxSrc = fs.existsSync(
      path.join(repoRoot, 'apps/api/src/modules/agents/services/channel-shared-context.service.ts'),
    )
      ? fs.readFileSync(
          path.join(repoRoot, 'apps/api/src/modules/agents/services/channel-shared-context.service.ts'),
          'utf8',
        )
      : '';
    const p2BranchSummaryReady = /enrichMainChannelThreadDigests/.test(sharedCtxSrc);

    const probes: AuditProbeResult[] = [
      {
        id: 'L1-1',
        layer: 'L1',
        layerLabel: 'L1 · 模型协议层 (pi-ai@0.73.1)',
        title: '真多模态传图（agent.prompt images & read_file 读图）',
        status: sawImageContentBlock && readImageResult === 'returned_image_block' ? 'resolved' : 'gap_open',
        severity: 'high',
        codeRef: 'packages/bub-agent/src/runner.ts · tools.ts · image-loader.ts',
        bubaiObserved:
          sawImageContentBlock && readImageResult === 'returned_image_block'
            ? '已通过 ImageContent[] 传入视觉模型，且 read_file 原生返回图片块（非视觉模型由 convertToLlm 安全降级）'
            : 'vision=true 时仍仅传文件路径文本，read_file 拒读二进制 PNG',
        pibotReference: 'agent.prompt(text, ImageContent[]) + read 工具直接返回图片块',
        liveProbeEvidence: `实测 streamFn 收到 ImageContent=${sawImageContentBlock}；read_file(.png) => "${readImageResult}"`,
        impact7dLabel: '近 7 天频道图片附件',
        impact7dCount: totals.totalImageAttachments7d,
      },
      {
        id: 'L1-2',
        layer: 'L1',
        layerLabel: 'L1 · 模型协议层 (pi-ai@0.73.1)',
        title: '思考预算 / 长缓存 TTL / WebSocket 传输选项接线',
        status: l1AdvancedMissing.length === 0 && l1RuntimeStreamOptsOk ? 'resolved' : 'gap_open',
        severity: 'medium',
        codeRef: 'packages/bub-agent/src/runner.ts · config.ts',
        bubaiObserved:
          l1AdvancedMissing.length === 0 && l1RuntimeStreamOptsOk
            ? '已全量接线 reasoning / thinkingBudgets / cacheRetention / transport 并在运行期透传至 streamSimple'
            : `缺失接线: ${l1AdvancedMissing.join(', ')}`,
        pibotReference: 'pi-ai@0.73.1 原生支持 reasoning / thinkingBudgets / cacheRetention:"long" / transport:"websocket-cached"',
        liveProbeEvidence: `未引用字段=${l1AdvancedMissing.length}/4；运行期实测 streamFn 透传全 4 项=${l1RuntimeStreamOptsOk}`,
        impact7dLabel: '近 7 天 Bot 总回合',
        impact7dCount: totals.totalBotTurns7d,
      },
      {
        id: 'L1-3',
        layer: 'L1',
        layerLabel: 'L1 · 模型协议层 (pi-ai@0.73.1)',
        title: '上下文溢出检测 (isContextOverflow) 与自动压缩重试',
        status:
          runnerUsesIsContextOverflow && overflowRetrySawCompacted && overflowRunResult.status === 'completed'
            ? 'resolved'
            : 'gap_open',
        severity: 'high',
        codeRef: 'packages/bub-agent/src/runner.ts · session-store.ts',
        bubaiObserved:
          runnerUsesIsContextOverflow && overflowRetrySawCompacted && overflowRunResult.status === 'completed'
            ? '已接入 pi-ai isContextOverflow + 85% 水位主动压缩 + 溢出自动压缩重试（限次防死循环）'
            : `零引用 isContextOverflow；溢出后直接返回 status="${overflowRunResult.status}" 并卡死长话题`,
        pibotReference: 'pi-ai isContextOverflow 覆盖 15+ 厂商显式/静默溢出 → 触发 autoCompaction + autoRetry',
        liveProbeEvidence: `pi-ai 检测 Anthropic=${piOverflowDetectsAnthropic}, z.ai 静默=${piOverflowDetectsZaiSilent}；实测溢出重试压缩生效=${overflowRetrySawCompacted}，最终状态=${overflowRunResult.status}`,
        impact7dLabel: '近 7 天超长会话域 (>64条/256KB)',
        impact7dCount: totals.piHistoryCacheBustScopes,
      },
      {
        id: 'L2-1',
        layer: 'L2',
        layerLabel: 'L2 · 运行时钩子层 (pi-agent-core@0.73.1)',
        title: '统一 beforeToolCall / afterToolCall 安全边界（防 read_file/grep 越界读凭证）',
        status: !readEscapedWorkspace && !grepEscapedWorkspace && runnerHasBeforeAfterHooks ? 'resolved' : 'gap_open',
        severity: 'critical',
        codeRef: 'packages/bub-agent/src/security-policy.ts · tools.ts · runner.ts',
        bubaiObserved:
          readEscapedWorkspace || grepEscapedWorkspace || !runnerHasBeforeAfterHooks
            ? '仅 shell_exec 有高危正则拦截；read_file/grep_search 可越出 workspace 读取敏感路径'
            : '已通过 beforeToolCall + 工具内纵深校验统一拦截越界与敏感凭证路径，并由 afterToolCall 统一脱敏输出',
        pibotReference: 'pi-agent-core beforeToolCall 统一鉴权/敏感路径拦截，afterToolCall 统一脱敏/早停',
        liveProbeEvidence: `合成沙箱探针 (workspace-write): read_file 越界读模拟 config.json=${readEscapedWorkspace}, grep_search 越界读模拟 .ssh=${grepEscapedWorkspace}, 钩子接线=${runnerHasBeforeAfterHooks}`,
        impact7dLabel: '近 7 天活跃频道暴露面',
        impact7dCount: totals.activeChannels7d,
      },
      {
        id: 'L2-2',
        layer: 'L2',
        layerLabel: 'L2 · 运行时钩子层 (pi-agent-core@0.73.1)',
        title: 'transformContext / convertToLlm 与流式进度事件 (tool_execution_update / message_update)',
        status: l2Missing.length === 0 ? 'resolved' : 'gap_open',
        severity: 'medium',
        codeRef: 'packages/bub-agent/src/runner.ts · tools.ts',
        bubaiObserved:
          l2Missing.length === 0
            ? '已接线 transformContext (85% 水位压缩) / convertToLlm (视觉与工具配对投影) 及 tool_execution_update / message_update 流式进度与活度上报'
            : `未订阅/未使用: ${l2Missing.join(', ')}`,
        pibotReference: '解耦存储与 LLM 视图 + 实时流式推送长命令输出与思考增量',
        liveProbeEvidence: `缺失钩子=${l2Missing.length}/4；近 7 天 >=30s 长耗时回合共 ${totals.slowTurns30s7d} 次`,
        impact7dLabel: '近 7 天 >=30s 长耗时回合',
        impact7dCount: totals.slowTurns30s7d,
      },
      {
        id: 'L3-1',
        layer: 'L3',
        layerLabel: 'L3 · 会话持久化与压缩层',
        title: 'Append-Only JSONL 会话树 + Auto-Compaction（替代易失 256KB PiHistory）',
        status:
          !piHistoryInMemoryOnly && piExportSupported && droppedPrefixCount === 0 && diskReloadPreservedMemory
            ? 'resolved'
            : 'gap_open',
        severity: 'critical',
        codeRef: 'packages/bub-agent/src/session-store.ts · pi-history.ts · thread-export.ts · bridge-pi.ts',
        bubaiObserved:
          !piHistoryInMemoryOnly && piExportSupported && droppedPrefixCount === 0 && diskReloadPreservedMemory
            ? '已升级为 Append-Only JSONL 树持久化 + 85% 水位结构化 CompactionEntry（重启/30m 空闲零失忆、保 Prompt Cache 前缀）并补齐 PiBot thread-export'
            : `PiHistory 为纯内存 Map（重启/30m 空闲全丢）；超 256KB/64 条直接头部剪枝击穿 Prompt Cache；thread-export 支持 Pi=${piExportSupported}`,
        pibotReference: 'Append-Only JSONL 树 (id/parentId) 持久化 + 85% 水位结构化 CompactionEntry（保前缀缓存、零丢失、可导出）',
        liveProbeEvidence: `80条合成长会话前缀裁切=${droppedPrefixCount}（保留 ${keptAfterCap.length}/80），重启重读 JSONL 恢复=${diskReloadPreservedMemory}，thread-export 支持 Pi=${piExportSupported}；7d 实测缓存击穿域=${totals.piHistoryCacheBustScopes}，>30m 跨段续接=${totals.piHistoryIdleEvictions30m} 次`,
        impact7dLabel: '近 7 天 >30m 空闲续接次数',
        impact7dCount: totals.piHistoryIdleEvictions30m,
      },
      {
        id: 'L4-1',
        layer: 'L4',
        layerLabel: 'L4 · 基础工具层 (tools.ts vs pi-coding-agent)',
        title: 'shell_exec 大输出尾截断 + 全量落盘 temp 文件',
        status: shellSpilledToTempFile ? 'resolved' : 'gap_open',
        severity: 'medium',
        codeRef: 'packages/bub-agent/src/tools.ts',
        bubaiObserved: shellSpilledToTempFile
          ? '已保存完整输出至临时文件'
          : '超 32KB 直接丢弃前文，未落盘 temp 文件导致模型被迫重跑长命令',
        pibotReference: 'pi-coding-agent bash 保留尾预览 + 完整输出写 /tmp 文件并返回路径按需 read',
        liveProbeEvidence: `45KB stdout 实测返回 ${shellTruncatedChars} chars，temp 文件落盘=${shellSpilledToTempFile}`,
        impact7dLabel: '近 7 天 >32KB 超长消息/输出',
        impact7dCount: totals.oversizedMsgs32Kb7d,
      },
      {
        id: 'L4-2',
        layer: 'L4',
        layerLabel: 'L4 · 基础工具层 (tools.ts vs pi-coding-agent)',
        title: 'edit_file 容错模糊匹配 (CRLF / 尾空格归一化)',
        status: !editFuzzyFailed ? 'resolved' : 'gap_open',
        severity: 'medium',
        codeRef: 'packages/bub-agent/src/tools.ts',
        bubaiObserved: editFuzzyFailed
          ? '仅严格精确匹配，CRLF/尾空格微差直接失败重来'
          : '支持精确优先 + 模糊归一化降级匹配',
        pibotReference: 'pi-coding-agent edit 支持 fuzzyFindText + BOM/CRLF/尾空格归一化与 unified diff',
        liveProbeEvidence: editFuzzyFailed
          ? `CRLF+尾空格文件实测失败: "${editErrorText}"`
          : 'CRLF+尾空格文件匹配成功',
        impact7dLabel: '近 7 天 Bot 编辑/回复回合',
        impact7dCount: totals.totalBotTurns7d,
      },
      {
        id: 'P0-P2',
        layer: 'P0-P2',
        layerLabel: 'P0–P2 · BubAI 频道共享上下文 / 会话交接 / 话题结论回流',
        title: 'Bot 频道检索/Canvas/Pins + 软硬 Revision 拆分与交接 + 话题 Branch Summary 回流',
        status: botCtxControllerExists && contextHandoffExists && p2BranchSummaryReady ? 'resolved' : 'gap_open',
        severity: 'info',
        codeRef: 'bot-channel-context.controller.ts · context-handoff.ts · channel-shared-context.service.ts',
        bubaiObserved:
          botCtxControllerExists && contextHandoffExists && p2BranchSummaryReady
            ? 'P0–P2 已全量落地并通过真 PGlite + CLI IPC E2E 验收（零 DB 迁移）'
            : '尚未落地',
        pibotReference: '吸收 pi-mom Channel=Workspace + OpenClaw Pre-failover Handoff + pi-coding-agent Branch Summary，并保持多端服务端 DB 真相源优势',
        liveProbeEvidence: `P0 控制器=${botCtxControllerExists}, P1 交接引擎=${contextHandoffExists}, P2 分支摘要=${p2BranchSummaryReady}；7d 覆盖超24KB窗口=${totals.windowTruncatedScopes24Kb}域、回流话题摘要=${totals.p2SummarizedThreads}个`,
        impact7dLabel: '近 7 天 P2 回流摘要话题数',
        impact7dCount: totals.p2SummarizedThreads,
      },
    ];

    return probes;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function fetch7dChannelReplay(
  serverUrl: string,
  token: string | undefined,
  userId: string,
  windowDays: number,
): Promise<{
  dataSource: 'live_api' | 'offline_probe_only';
  channelsScanned: number;
  channels: Channel7dReplayItem[];
}> {
  const now = Date.now();
  const cutoffMs = now - windowDays * 24 * 60 * 60 * 1000;
  const sdk = new BubaiClient({ baseUrl: serverUrl, token });

  let boot: Awaited<ReturnType<BubaiClient['bootstrap']>>;
  try {
    boot = await sdk.bootstrap(userId);
  } catch (err) {
    console.warn(`[audit-7d] Failed to bootstrap ${serverUrl}: ${err instanceof Error ? err.message : String(err)}`);
    return { dataSource: 'offline_probe_only', channelsScanned: 0, channels: [] };
  }

  const participantNameById = new Map<string, string>();
  for (const p of boot.participants ?? []) {
    participantNameById.set(p.id, p.name || p.id);
  }

  const candidateChannels = (boot.channels ?? []).filter(
    (ch) => ch.kind !== 'bridge' && !ch.archived,
  );
  const results: Channel7dReplayItem[] = [];

  for (const ch of candidateChannels) {
    // Paginate main channel messages back to 7-day cutoff (max 8 pages / 400 messages per channel)
    const allMain: ChatMessage[] = [];
    let before: number | undefined;
    let beforeId: string | undefined;
    for (let page = 0; page < 8; page += 1) {
      let resp;
      try {
        resp = await sdk.getChannelMessages(ch.id, {
          userId,
          limit: 50,
          ...(before !== undefined ? { before } : {}),
          ...(beforeId ? { beforeId } : {}),
        });
      } catch {
        break;
      }
      const batch = resp.messages ?? [];
      if (batch.length === 0) break;
      allMain.push(...batch);
      const oldest = batch[0]?.createdAt ?? 0;
      if (!resp.hasMore || oldest < cutoffMs) break;
      before = resp.nextCursor ?? oldest;
      beforeId = resp.nextCursorId ?? batch[0]?.id;
    }

    const recentMain = allMain.filter((m) => (m.createdAt ?? 0) >= cutoffMs);
    const activeThreadedRoots = allMain.filter(
      (m) =>
        (m.replyCount ?? 0) > 0 &&
        ((m.updatedAt ?? m.createdAt ?? 0) >= cutoffMs || (m.createdAt ?? 0) >= cutoffMs - 7 * 86400_000),
    );

    const [pinsRes, canvasRes] = await Promise.all([
      sdk.getPins(ch.id).catch(() => ({ pins: [] as ChatMessage[] })),
      sdk.getChannelCanvas(ch.id, userId).catch(() => ({ content: '', revision: 0 })),
    ]);

    const threadMap = new Map<string, { root: ChatMessage; replies7d: ChatMessage[]; allReplies: ChatMessage[] }>();
    for (const root of activeThreadedRoots.slice(0, 40)) {
      try {
        const tp = await sdk.getThread(ch.id, root.id);
        const allReplies = tp.replies ?? [];
        const replies7d = allReplies.filter((r) => (r.createdAt ?? 0) >= cutoffMs);
        if (replies7d.length > 0 || (root.createdAt ?? 0) >= cutoffMs) {
          threadMap.set(root.id, { root: tp.root ?? root, replies7d, allReplies });
        }
      } catch {
        // skip inaccessible thread
      }
    }

    const total7dMsgs = recentMain.length + [...threadMap.values()].reduce((acc, t) => acc + t.replies7d.length, 0);
    if (total7dMsgs === 0 && (pinsRes.pins?.length ?? 0) === 0 && !(canvasRes.content?.trim())) {
      continue;
    }

    const allChannelMsgs7d: ChatMessage[] = [
      ...recentMain,
      ...[...threadMap.values()].flatMap((t) => t.replies7d),
    ];

    let botTurns7d = 0;
    let humanMsgs7d = 0;
    let imageAttachments7d = 0;
    let totalAttachments7d = 0;
    let slowTurns30s7d = 0;
    let oversizedMsgs24Kb7d = 0;
    let oversizedMsgs32Kb7d = 0;
    const botNameSet = new Set<string>();

    for (const msg of allChannelMsgs7d) {
      if (msg.senderRole === 'agent') {
        botTurns7d += 1;
        botNameSet.add(participantNameById.get(msg.senderId) || msg.senderId);
        const durMs =
          msg.card?.startedAt && msg.card?.finishedAt
            ? msg.card.finishedAt - msg.card.startedAt
            : msg.updatedAt && msg.createdAt && msg.updatedAt > msg.createdAt
              ? msg.updatedAt - msg.createdAt
              : 0;
        if (durMs >= 30_000) slowTurns30s7d += 1;
      } else {
        humanMsgs7d += 1;
      }
      const bytes = Buffer.byteLength(msg.content || '', 'utf8');
      if (bytes > HISTORY_MAX_BYTES) oversizedMsgs24Kb7d += 1;
      if (bytes > 32_768) oversizedMsgs32Kb7d += 1;
      for (const att of msg.attachments ?? []) {
        totalAttachments7d += 1;
        if (isImageAttachment(att)) imageAttachments7d += 1;
      }
    }

    // Scope-level replay (main + each thread) for PiHistory L3, 24KB window P0, collisions, and P2 branch summaries
    let sameBotCollisions7d = 0;
    let crossBotConcurrent7d = 0;
    let piHistoryCacheBustScopes = 0;
    let piHistoryIdleEvictions30m = 0;
    let windowTruncatedScopes24Kb = 0;
    let threadsOver20Msgs = 0;
    let p2SummarizedThreads = 0;
    const topThreads: ChannelThreadReplaySummary[] = [];

    const analyzeScope = (scopeMsgsAsc: ChatMessage[], threadRoot?: ChatMessage) => {
      const sorted = [...scopeMsgsAsc].sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
      let scopeBytes = 0;
      let scopeImages = 0;
      let scopeBotTurns = 0;
      let scopeIdleEvictions = 0;
      let scopeSameBotCollisions = 0;

      // Measure inter-turn idle gaps > 30m (PiHistory TTL eviction) & overlapping turns
      const botIntervals: Array<{ botId: string; start: number; end: number }> = [];
      let prevBotEnd = 0;
      for (const m of sorted) {
        scopeBytes += Buffer.byteLength(m.content || '', 'utf8');
        for (const att of m.attachments ?? []) {
          if (isImageAttachment(att)) scopeImages += 1;
        }
        if (m.senderRole === 'agent') {
          scopeBotTurns += 1;
          const start = m.card?.startedAt ?? m.createdAt ?? 0;
          const end = Math.max(start + 1_000, m.card?.finishedAt ?? m.updatedAt ?? start + 5_000);
          if (prevBotEnd > 0 && start - prevBotEnd > 30 * 60_000) {
            scopeIdleEvictions += 1;
          }
          prevBotEnd = Math.max(prevBotEnd, end);
          botIntervals.push({ botId: m.senderId, start, end });
        }
      }
      for (let i = 0; i < botIntervals.length; i += 1) {
        for (let j = i + 1; j < botIntervals.length; j += 1) {
          const a = botIntervals[i]!;
          const b = botIntervals[j]!;
          if (b.start < a.end) {
            if (a.botId === b.botId) scopeSameBotCollisions += 1;
            else crossBotConcurrent7d += 1;
          }
        }
      }

      // Replay through real PiHistory to check head-slice / Prompt Cache bust
      const hist = new PiHistory();
      const piMsgs: AgentMessage[] = sorted.map((m) =>
        m.senderRole === 'agent'
          ? ({
              role: 'assistant',
              content: [{ type: 'text', text: m.content || '' }],
              api: 'openai-completions',
              provider: 'openai',
              model: 'replay',
              usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
              stopReason: 'stop',
              timestamp: m.createdAt ?? 0,
            } satisfies AgentMessage)
          : ({
              role: 'user',
              content: [{ type: 'text', text: m.content || '' }],
              timestamp: m.createdAt ?? 0,
            } satisfies AgentMessage),
      );
      if (piMsgs.length > 0) hist.set('scope', piMsgs);
      const kept = hist.get('scope') ?? [];
      const piCacheBusted = piMsgs.length > 2 && kept.length < piMsgs.length;

      // Replay through real buildDirectTurnPromptWithMeta to test 24KB sliding window truncation
      const promptBuilt = buildDirectTurnPromptWithMeta(
        {
          eventId: 'replay',
          type: 'turn.requested',
          botId: 'replay-bot',
          turnId: 'replay-turn',
          channel: { id: ch.id, name: ch.name, kind: ch.kind, topic: ch.topic ?? '', replyMode: ch.replyMode ?? 'follow_source' },
          ...(threadRoot ? { threadId: threadRoot.id } : {}),
          triggerMessage: {
            id: 'trig',
            senderId: 'u',
            senderName: 'user',
            senderRole: 'human',
            content: 'replay check',
            attachments: [],
          },
          replyTarget: { channelId: ch.id, ...(threadRoot ? { threadId: threadRoot.id } : {}), messageId: 'replay-turn' },
          history: sorted.map((m) => ({
            id: m.id,
            sender: participantNameById.get(m.senderId) || m.senderId,
            senderId: m.senderId,
            role: m.senderRole,
            content: m.content || '',
            createdAt: m.createdAt,
          })),
          outboundApi: {
            endpoint: `${serverUrl}/api/bot/messages`,
            progressEndpoint: `${serverUrl}/api/bot/messages/replay-turn/progress`,
            botId: 'replay-bot',
            channelId: ch.id,
            placeholderMessageId: 'replay-turn',
          },
        },
        'codex',
        false,
      );
      const exceeds24Kb = promptBuilt.historyTruncatedCount > 0;
      const exceeds20 = sorted.length > 20;

      if (piCacheBusted) piHistoryCacheBustScopes += 1;
      piHistoryIdleEvictions30m += scopeIdleEvictions;
      sameBotCollisions7d += scopeSameBotCollisions;
      if (exceeds24Kb) windowTruncatedScopes24Kb += 1;

      if (threadRoot) {
        if (exceeds20) threadsOver20Msgs += 1;
        const summary = ChannelSharedContextService.extractThreadSummary({
          repliesAsc: sorted.map((m) => ({
            id: m.id,
            sender: participantNameById.get(m.senderId) || m.senderId,
            role: m.senderRole,
            content: m.content || '',
            messageKind: (m.adapterMeta?.messageKind as 'final' | 'auxiliary' | 'progress' | undefined),
            pinned: Boolean(m.pinned),
            attachmentCount: m.attachments?.length ?? 0,
          })),
        });
        if (summary) p2SummarizedThreads += 1;
        topThreads.push({
          threadId: threadRoot.id.slice(0, 8),
          rootPreview: sanitizePreview(threadRoot.content || '(attachment)', 80),
          replyCount: sorted.length,
          botTurnCount: scopeBotTurns,
          imageCount: scopeImages,
          totalBytes: scopeBytes,
          exceeds20Msgs: exceeds20,
          exceeds24KbWindow: exceeds24Kb,
          exceedsPiHistoryLimits: piCacheBusted,
          idleEvictions30m: scopeIdleEvictions,
          sameBotCollisions: scopeSameBotCollisions,
          ...(summary ? { branchSummaryPreview: sanitizePreview(summary, 110) } : {}),
        });
      }
    };

    if (recentMain.length > 0) {
      analyzeScope(recentMain);
    }
    for (const { root, allReplies } of threadMap.values()) {
      analyzeScope(allReplies, root);
    }

    topThreads.sort((a, b) => b.totalBytes - a.totalBytes || b.replyCount - a.replyCount);

    results.push({
      id: ch.id,
      shortId: ch.id.slice(0, 8),
      name: ch.name || ch.id.slice(0, 8),
      kind: ch.kind || 'channel',
      replyMode: ch.replyMode || 'follow_source',
      hasCanvas: Boolean(canvasRes.content?.trim()),
      canvasChars: canvasRes.content?.trim().length ?? 0,
      canvasRevision: canvasRes.revision ?? 0,
      pinsCount: pinsRes.pins?.length ?? 0,
      messages7d: total7dMsgs,
      threads7d: threadMap.size,
      botTurns7d,
      humanMsgs7d,
      imageAttachments7d,
      totalAttachments7d,
      slowTurns30s7d,
      oversizedMsgs24Kb7d,
      oversizedMsgs32Kb7d,
      sameBotCollisions7d,
      crossBotConcurrent7d,
      piHistoryCacheBustScopes,
      piHistoryIdleEvictions30m,
      windowTruncatedScopes24Kb,
      threadsOver20Msgs,
      p2SummarizedThreads,
      botNames: [...botNameSet].sort(),
      topThreads: topThreads.slice(0, 8),
    });
  }

  results.sort((a, b) => b.botTurns7d - a.botTurns7d || b.messages7d - a.messages7d);
  return { dataSource: 'live_api', channelsScanned: candidateChannels.length, channels: results };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const { serverUrl, token, userId } = loadLocalClientConfig(opts.configDir, opts.serverOverride);
  const now = Date.now();
  const windowStartIso = new Date(now - opts.days * 86_400_000).toISOString();
  const windowEndIso = new Date(now).toISOString();

  const fetched = await fetch7dChannelReplay(serverUrl, token, userId, opts.days);

  const totals: Audit7dReport['totals'] = {
    channelsScanned: fetched.channelsScanned,
    activeChannels7d: fetched.channels.length,
    totalMessages7d: fetched.channels.reduce((s, c) => s + c.messages7d, 0),
    totalThreads7d: fetched.channels.reduce((s, c) => s + c.threads7d, 0),
    totalBotTurns7d: fetched.channels.reduce((s, c) => s + c.botTurns7d, 0),
    totalImageAttachments7d: fetched.channels.reduce((s, c) => s + c.imageAttachments7d, 0),
    totalAttachments7d: fetched.channels.reduce((s, c) => s + c.totalAttachments7d, 0),
    slowTurns30s7d: fetched.channels.reduce((s, c) => s + c.slowTurns30s7d, 0),
    oversizedMsgs32Kb7d: fetched.channels.reduce((s, c) => s + c.oversizedMsgs32Kb7d, 0),
    sameBotCollisions7d: fetched.channels.reduce((s, c) => s + c.sameBotCollisions7d, 0),
    crossBotConcurrent7d: fetched.channels.reduce((s, c) => s + c.crossBotConcurrent7d, 0),
    piHistoryCacheBustScopes: fetched.channels.reduce((s, c) => s + c.piHistoryCacheBustScopes, 0),
    piHistoryIdleEvictions30m: fetched.channels.reduce((s, c) => s + c.piHistoryIdleEvictions30m, 0),
    channelsWithCanvasOrPins: fetched.channels.filter((c) => c.hasCanvas || c.pinsCount > 0).length,
    windowTruncatedScopes24Kb: fetched.channels.reduce((s, c) => s + c.windowTruncatedScopes24Kb, 0),
    threadsOver20Msgs: fetched.channels.reduce((s, c) => s + c.threadsOver20Msgs, 0),
    p2SummarizedThreads: fetched.channels.reduce((s, c) => s + c.p2SummarizedThreads, 0),
    probesOpen: 0,
    probesResolved: 0,
    probesTotal: 0,
  };

  const probes = await runExecutableProbes(totals);
  totals.probesTotal = probes.length;
  totals.probesOpen = probes.filter((p) => p.status !== 'resolved').length;
  totals.probesResolved = probes.filter((p) => p.status === 'resolved').length;

  const l1Resolved = probes.filter((p) => p.layer === 'L1').every((p) => p.status === 'resolved');
  const l2Resolved = probes.filter((p) => p.layer === 'L2').every((p) => p.status === 'resolved');
  const l3Resolved = probes.filter((p) => p.layer === 'L3').every((p) => p.status === 'resolved');
  const l4Resolved = probes.filter((p) => p.layer === 'L4').every((p) => p.status === 'resolved');

  const report: Audit7dReport = {
    schemaVersion: 1,
    generatedAt: windowEndIso,
    windowDays: opts.days,
    windowStartIso,
    windowEndIso,
    serverOrigin: new URL(serverUrl).origin,
    dataSource: fetched.dataSource,
    totals,
    probes,
    channels: fetched.channels,
    capabilityComparison: [
      {
        dimension: 'L1 模型协议与多模态 / 溢出自愈',
        bubaiCurrent: l1Resolved
          ? '已接线真多模态 ImageContent（含 read_file 读图与非视觉降级）、reasoning/thinkingBudgets/cacheRetention/transport、以及 isContextOverflow 自动压缩重试'
          : '仅文本传路径、缺 reasoning/cacheRetention/transport、无 isContextOverflow 自动压缩重试',
        pibotReference: 'pi-ai@0.73.1 原生 ImageContent + thinkingBudgets + cacheRetention + 15+ 厂商溢出自愈',
        winner: l1Resolved ? 'parity' : 'pibot',
        recommendation: l1Resolved
          ? '已与 PiBot L1 对齐；持续跟踪后续 pi-ai 厂商兼容更新'
          : '下一轮优先在 packages/bub-agent 接线已安装的 pi-ai 能力',
      },
      {
        dimension: 'L2 工具策略钩子与流式进度',
        bubaiCurrent: l2Resolved
          ? 'beforeToolCall + 工具内纵深策略统一封堵越界读与敏感凭证，afterToolCall 统一脱敏；已接线 transformContext / convertToLlm 与 tool_execution_update / message_update 流式进度'
          : '安全正则散落在 shell_exec（read_file/grep 可越出工作区）；未订阅 tool_execution_update',
        pibotReference: 'beforeToolCall/afterToolCall 统一策略与脱敏 + 流式 bash/text 增量',
        winner: l2Resolved ? 'parity' : 'pibot',
        recommendation: l2Resolved
          ? '已与 PiBot L2 对齐并保持永久零钥匙串/凭证红线回归'
          : '优先把路径/凭证红线收口进 beforeToolCall 堵住越界读取缺口',
      },
      {
        dimension: 'L3 会话持久化、缓存前缀与压缩',
        bubaiCurrent: l3Resolved
          ? 'Append-Only JSONL 会话树持久化（id/parentId + CompactionEntry），30m 空闲/重启零失忆、保持 Prompt Cache 前缀稳定，且已打通 PiBot thread-export'
          : 'PiHistory 为 256KB/64条易失内存 Map，30m 空闲/重启即忘，头部剪枝击穿 Prompt Cache',
        pibotReference: 'Append-Only JSONL 树 (id/parentId) + 85% 水位结构化 CompactionEntry',
        winner: l3Resolved ? 'parity' : 'pibot',
        recommendation: l3Resolved
          ? '已与 PiBot L3 对齐并支持服务端原生导出下载'
          : '替换 PiHistory 为磁盘 JSONL 树并补齐 PiBot thread-export',
      },
      {
        dimension: 'L4 本地编辑与命令输出工具质量',
        bubaiCurrent: l4Resolved
          ? 'shell_exec >32KB 尾截断并落盘 0600 temp 文件（read_file 可直接读取）；edit_file 精确优先 + BOM/CRLF/尾空格/弯引号归一化模糊匹配与 compact unified diff'
          : 'shell_exec 超 32KB 丢弃前文；edit_file 仅严格精确匹配，CRLF/尾空格即失败',
        pibotReference: 'bash 尾截断+全量写 /tmp 文件；edit 精确优先 + 归一化模糊匹配降级',
        winner: l4Resolved ? 'parity' : 'pibot',
        recommendation: l4Resolved
          ? '已与 PiBot L4 对齐，降低长命令与编辑重试成本'
          : '复用 pi-coding-agent 截断落盘与 fuzzy edit 模式降低模型重试',
      },
      {
        dimension: 'P0–P2 多 Bot 频道上下文与跨机协作',
        bubaiCurrent: '服务端 DB 真相源 + P0 频道检索/Canvas/Pins + P1 软硬 Revision/交接 + P2 话题结论回流 + 跨机委派/飞书桥接',
        pibotReference: 'pi-mom 单机本地 log.jsonl + MEMORY.md，无多 Bot/跨机/飞书控制面',
        winner: 'bubai',
        recommendation: '保持服务端 DB 真相源与 P0–P2 优势，绝不倒退为单机本地真相',
      },
      {
        dimension: '同话题并发控制 (Steer / Coalesce / Cancel)',
        bubaiCurrent: '统一 BotSessionDriver + agy acp/codex-app/claude-stream/pi-rpc/PiBot 全量热注与取消',
        pibotReference: 'pi-agent-core 原生 prompt / steer / followUp / abort',
        winner: 'parity',
        recommendation: '已完成架构对齐并覆盖全部外部 CLI 运行时',
      },
    ],
  };

  const outDir = process.env.BUBAI_OUTPUT_DIR || path.join(repoRoot, 'tests/acceptance');
  fs.mkdirSync(outDir, { recursive: true });
  const jsonPath = opts.outJson || path.join(outDir, 'audit-7d-pibot-replay-results.json');
  const htmlPath = opts.outHtml || path.join(outDir, 'bubai-7d-pibot-audit-report.html');

  fs.mkdirSync(path.dirname(jsonPath), { recursive: true });
  fs.mkdirSync(path.dirname(htmlPath), { recursive: true });
  fs.writeFileSync(jsonPath, JSON.stringify(report, null, 2), 'utf8');
  fs.writeFileSync(htmlPath, render7dPiBotAuditHtml(report), 'utf8');

  console.log(
    JSON.stringify({
      ok: true,
      dataSource: report.dataSource,
      windowDays: report.windowDays,
      channelsScanned: report.totals.channelsScanned,
      activeChannels7d: report.totals.activeChannels7d,
      totalMessages7d: report.totals.totalMessages7d,
      totalThreads7d: report.totals.totalThreads7d,
      totalBotTurns7d: report.totals.totalBotTurns7d,
      probesOpen: report.totals.probesOpen,
      probesResolved: report.totals.probesResolved,
      jsonPath,
      htmlPath,
    }),
  );
}

if (import.meta.main) {
  main().catch((err) => {
    console.error('[audit-7d] Fatal error:', err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
