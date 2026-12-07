import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';
import type { BrowserCapabilityMode, DirectRuntimeOptions } from '../options.js';
import type { CliInteractionBridge, PermissionMode } from '../types.js';

type Json = Record<string, any>;

export interface CodexElicitationResponse {
  action: 'accept' | 'cancel';
  content: Record<string, unknown> | null;
  _meta: Record<string, unknown> | null;
}

export interface CodexElicitationInfo {
  approvalKind?: string;
  connectorId?: string;
  toolName?: string;
  origin?: string;
  riskLevel?: string;
  message?: string;
  isBrowserUse: boolean;
  isOrdinaryOrigin: boolean;
  isBrowserAuth: boolean;
  isRawCdp: boolean;
  isFileTransfer: boolean;
  isHighRisk: boolean;
  label: string;
  question: string;
  detail: string;
}

export interface CodexElicitationResolution {
  response: CodexElicitationResponse;
  outcome: 'auto-approved' | 'user-approved' | 'user-rejected' | 'denied-policy' | 'denied-no-interaction';
  reason: string;
  info: CodexElicitationInfo;
}

function compareVersionNames(left: string, right: string): number {
  const leftParts = basename(left).split('.').map(Number);
  const rightParts = basename(right).split('.').map(Number);
  for (let i = 0; i < Math.max(leftParts.length, rightParts.length); i++) {
    const delta = (leftParts[i] || 0) - (rightParts[i] || 0);
    if (delta) return delta;
  }
  return left.localeCompare(right);
}

function findClientInCacheDir(pluginCache: string): string | undefined {
  const latestClient = join(pluginCache, 'latest', 'scripts', 'browser-client.mjs');
  if (existsSync(latestClient)) return realpathSync(latestClient);
  let entries: string[];
  try {
    entries = readdirSync(pluginCache, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
      .map((entry) => entry.name);
  } catch {
    return undefined;
  }
  const candidates = entries
    .map((name) => join(pluginCache, name))
    .filter((root) => existsSync(join(root, 'scripts', 'browser-client.mjs')))
    .sort((left, right) => compareVersionNames(right, left));
  return candidates[0] ? realpathSync(join(candidates[0], 'scripts', 'browser-client.mjs')) : undefined;
}

/**
 * Resolve effective browser capability policy.
 * Explicit `runtime.capabilities.browser` takes precedence over `permissionMode` defaults.
 */
export function resolveBrowserCapability(
  permissionMode: PermissionMode,
  runtime?: DirectRuntimeOptions,
): BrowserCapabilityMode {
  const explicit = runtime?.capabilities?.browser;
  if (explicit) return explicit;
  if (permissionMode === 'full-access') return 'auto-origin';
  if (permissionMode === 'workspace-write') return 'ask';
  return 'off';
}

export function shouldEnableCodexChrome(
  permissionMode: PermissionMode,
  runtime?: DirectRuntimeOptions,
): boolean {
  return resolveBrowserCapability(permissionMode, runtime) !== 'off';
}

/**
 * Discover the installed Codex Chrome/Browser plugin `scripts/browser-client.mjs`.
 * Returns `undefined` when disabled (`BUBAI_CODEX_BROWSER=0`) or not installed.
 */
export function discoverCodexChromeClientPath(explicitRoot?: string): string | undefined {
  if (process.env.BUBAI_CODEX_BROWSER === '0') return undefined;
  const configured = explicitRoot ?? process.env.BUBAI_CODEX_BROWSER_PLUGIN_ROOT?.trim();
  if (configured) {
    if (!isAbsolute(configured)) return undefined;
    const candidate = resolve(configured, 'scripts', 'browser-client.mjs');
    return existsSync(candidate) ? realpathSync(candidate) : undefined;
  }
  const codexHome = process.env.CODEX_HOME?.trim() || join(homedir(), '.codex');
  for (const name of ['chrome', 'browser']) {
    const found = findClientInCacheDir(join(codexHome, 'plugins', 'cache', 'openai-bundled', name));
    if (found) return found;
  }
  return undefined;
}

function asElicitationMeta(params: Json): Json {
  const candidates = [params?._meta, params?.meta, params?.params?._meta, params?.params?.meta];
  for (const candidate of candidates) {
    if (candidate && typeof candidate === 'object') return candidate as Json;
  }
  return {};
}

export function isOrdinaryBrowserOriginElicitation(params: Json): boolean {
  const meta = asElicitationMeta(params);
  if (
    meta.codex_approval_kind !== 'mcp_tool_call' ||
    meta.connector_id !== 'browser-use' ||
    meta.tool_name !== 'access_browser_origin' ||
    typeof meta.origin !== 'string' ||
    [
      meta.file_transfer,
      meta.fileTransfer,
      meta.full_cdp_access,
      meta.fullCdpAccess,
      meta.sensitive_data,
      meta.sensitiveData,
    ].some((value) => value !== undefined) ||
    [meta.risk_level, meta.riskLevel].some((value) => value !== undefined && value !== 'low' && value !== 'medium')
  ) {
    return false;
  }
  try {
    const origin = new URL(meta.origin);
    return (
      (origin.protocol === 'http:' || origin.protocol === 'https:') &&
      origin.origin === meta.origin &&
      (meta.tool_params?.origin === undefined || meta.tool_params.origin === meta.origin)
    );
  } catch {
    return false;
  }
}

export function describeCodexElicitation(params: Json): CodexElicitationInfo {
  const meta = asElicitationMeta(params);
  const approvalKind = typeof meta.codex_approval_kind === 'string' ? meta.codex_approval_kind : undefined;
  const connectorId = typeof meta.connector_id === 'string' ? meta.connector_id : undefined;
  const toolName = typeof meta.tool_name === 'string' ? meta.tool_name : undefined;
  const origin = typeof meta.origin === 'string' ? meta.origin : undefined;
  const riskLevel =
    typeof meta.risk_level === 'string'
      ? meta.risk_level
      : typeof meta.riskLevel === 'string'
        ? meta.riskLevel
        : undefined;
  const message =
    typeof params?.message === 'string' && params.message.trim()
      ? params.message.trim()
      : typeof params?.params?.message === 'string' && params.params.message.trim()
        ? params.params.message.trim()
        : undefined;
  const isBrowserAuth = approvalKind === 'browser_auth';
  const isRawCdp = Boolean(meta.full_cdp_access || meta.fullCdpAccess);
  const isFileTransfer = Boolean(meta.file_transfer || meta.fileTransfer);
  const isHighRisk = Boolean(
    meta.sensitive_data || meta.sensitiveData || (riskLevel && riskLevel !== 'low' && riskLevel !== 'medium'),
  );
  const isBrowserUse = connectorId === 'browser-use' || isBrowserAuth || toolName === 'access_browser_origin';
  const isOrdinaryOrigin = isOrdinaryBrowserOriginElicitation(params);

  let label = 'MCP 授权请求';
  let question = message || 'Agent 请求 MCP 授权，是否允许？';
  if (isBrowserAuth) {
    label = `Chrome 登录验证 (${origin || 'unknown'})`;
    question = `Agent 请求在 Chrome 中进行登录/敏感认证（${origin || '当前页面'}），是否允许？`;
  } else if (isBrowserUse && origin) {
    const flags = [
      isRawCdp ? 'Raw CDP' : '',
      isFileTransfer ? '文件传输' : '',
      isHighRisk ? `风险级别: ${riskLevel || 'high'}` : '',
    ].filter(Boolean);
    label = `Chrome 站点授权 (${origin})`;
    question = flags.length
      ? `Agent 请求访问 Chrome 站点 ${origin}（${flags.join('、')}），是否允许？`
      : `Agent 请求访问 Chrome 站点 ${origin}，是否允许？`;
  } else if (toolName) {
    label = `MCP 工具授权 (${toolName})`;
    question = message || `Agent 请求调用 MCP 工具 ${toolName}，是否允许？`;
  }

  const detailParts = [
    connectorId ? `connector=${connectorId}` : '',
    toolName ? `tool=${toolName}` : '',
    origin ? `origin=${origin}` : '',
    approvalKind ? `kind=${approvalKind}` : '',
    riskLevel ? `risk=${riskLevel}` : '',
  ].filter(Boolean);

  return {
    approvalKind,
    connectorId,
    toolName,
    origin,
    riskLevel,
    message,
    isBrowserUse,
    isOrdinaryOrigin,
    isBrowserAuth,
    isRawCdp,
    isFileTransfer,
    isHighRisk,
    label,
    question,
    detail: detailParts.join(', ') || message || 'mcpServer/elicitation/request',
  };
}

/**
 * Synchronous policy check for `mcpServer/elicitation/request` from Codex app-server.
 * Ordinary `browser-use` origin access prompts (`access_browser_origin`) are auto-approved
 * when browser capability resolves to `auto-origin` (default in `full-access` mode, or explicit
 * `runtime.capabilities.browser = 'auto-origin'`), while sensitive prompts (`browser_auth`, raw CDP,
 * file transfer, high-risk) remain cancelled unless interactively approved via `resolveCodexElicitation`.
 */
export function handleCodexElicitation(
  params: Json,
  permissionMode: PermissionMode,
  runtime?: DirectRuntimeOptions,
): CodexElicitationResponse {
  const browserMode = resolveBrowserCapability(permissionMode, runtime);
  if (browserMode === 'auto-origin' && isOrdinaryBrowserOriginElicitation(params)) {
    return {
      action: 'accept',
      content: {},
      _meta: {
        approval_channel: 'bot-config',
        approval_scope: 'browser-origin',
        persist: 'session',
      },
    };
  }
  return { action: 'cancel', content: null, _meta: null };
}

/**
 * Full async elicitation resolver supporting decoupled browser capability policy and
 * interactive chat approval fallback.
 */
export async function resolveCodexElicitation(
  params: Json,
  permissionMode: PermissionMode,
  options: {
    runtime?: DirectRuntimeOptions;
    interaction?: CliInteractionBridge;
    signal: AbortSignal;
  },
): Promise<CodexElicitationResolution> {
  const info = describeCodexElicitation(params);
  const browserMode = resolveBrowserCapability(permissionMode, options.runtime);

  if (info.isBrowserUse && browserMode === 'off') {
    return {
      response: { action: 'cancel', content: null, _meta: null },
      outcome: 'denied-policy',
      reason: `已关闭浏览器能力 (permission=${permissionMode}, browser=off)`,
      info,
    };
  }

  if (browserMode === 'auto-origin' && info.isOrdinaryOrigin) {
    return {
      response: {
        action: 'accept',
        content: {},
        _meta: {
          approval_channel: 'bot-config',
          approval_scope: 'browser-origin',
          persist: 'session',
        },
      },
      outcome: 'auto-approved',
      reason: `已按策略自动放行 (${info.origin})`,
      info,
    };
  }

  if (options.interaction) {
    try {
      const decision = await options.interaction.askPermission(
        { question: info.question, detail: info.detail },
        options.signal,
      );
      if (decision === 'allow_once') {
        return {
          response: {
            action: 'accept',
            content: {},
            _meta: {
              approval_channel: 'chat-approval',
              approval_scope: info.isBrowserUse ? 'browser-origin' : 'mcp-elicitation',
              persist: 'once',
            },
          },
          outcome: 'user-approved',
          reason: '用户已批准授权',
          info,
        };
      }
      return {
        response: { action: 'cancel', content: null, _meta: null },
        outcome: 'user-rejected',
        reason: '用户拒绝了授权请求',
        info,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        response: { action: 'cancel', content: null, _meta: null },
        outcome: 'user-rejected',
        reason: `交互审批未完成: ${msg}`,
        info,
      };
    }
  }

  const hint = info.isOrdinaryOrigin
    ? `当前模式为 ${permissionMode} (browser=${browserMode})，且无交互审批通道；可配置 --browser auto-origin 或启用交互审批`
    : `高风险/交互式请求 (${info.detail}) 需要人工确认，但当前无交互审批通道`;
  return {
    response: { action: 'cancel', content: null, _meta: null },
    outcome: 'denied-no-interaction',
    reason: hint,
    info,
  };
}

export function codexChromeDeveloperInstructions(browserClientPath: string): string {
  return [
    'Local Google Chrome automation is available through the installed Codex Chrome plugin via the `mcp__node_repl__js` MCP tool.',
    `When the user asks to inspect or control Chrome (tabs, logged-in pages, clicks, typing, screenshots), use \`mcp__node_repl__js\` to import ${JSON.stringify(browserClientPath)}, call \`const agent = await setupBrowserRuntime();\`, and select Chrome directly with \`const chrome = await agent.browsers.get("chrome");\` (do NOT call \`agent.browsers.list()\` first and do NOT fall back to standalone Playwright or Computer Use unless Chrome explicitly fails).`,
    'Read `await chrome.documentation()` on first use in a session; use `await chrome.user.openTabs()` and `await chrome.user.claimTab(tab)` to inspect or control existing user Chrome tabs, and `await chrome.tabs.new()` to open a new tab.',
    'Because the Codex app-server runs inside BubAI, connect via `mcp__node_repl__js` directly rather than spawning separate Node scripts to access Chrome.',
  ].join('\n');
}
