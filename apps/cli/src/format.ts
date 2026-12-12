import {
  formatWorkspaceQuotaBytes,
  parseWorkspaceQuotaErrorPayload,
  type AgentProvisionResult,
  type ChannelMemberRow,
  type ChatMessage,
  type Participant,
} from '@bubai/chat-client';
import type { BubaiCliConfig, DirectCliAgentConfig, PiAgentConfig } from './config';
import type { CliCommunity } from './community';

function charDisplayWidth(codePoint: number): number {
  if (
    (codePoint >= 0x1100 && codePoint <= 0x115f) ||
    (codePoint >= 0x2e80 && codePoint <= 0xa4cf) ||
    (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
    (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
    (codePoint >= 0xfe10 && codePoint <= 0xfe19) ||
    (codePoint >= 0xfe30 && codePoint <= 0xfe6f) ||
    (codePoint >= 0xff00 && codePoint <= 0xff60) ||
    (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
    (codePoint >= 0x20000 && codePoint <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

export function displayWidth(value: string): number {
  let width = 0;
  for (const ch of value) {
    const cp = ch.codePointAt(0);
    width += cp === undefined ? 0 : charDisplayWidth(cp);
  }
  return width;
}

function padEndWidth(value: string, targetWidth: number): string {
  const pad = targetWidth - displayWidth(value);
  return pad > 0 ? value + ' '.repeat(pad) : value;
}

export function formatTable(headers: string[], rows: string[][]): string {
  const widths = headers.map((header, col) =>
    Math.max(displayWidth(header), ...rows.map((row) => displayWidth(row[col] ?? ''))),
  );
  const renderRow = (cells: string[]) =>
    cells
      .map((cell, col) => (col === cells.length - 1 ? cell : padEndWidth(cell, widths[col]!)))
      .join('  ')
      .trimEnd();
  return [renderRow(headers), ...rows.map(renderRow)].join('\n');
}

function formatKeyValues(entries: Array<[string, string | undefined]>): string[] {
  const present = entries.filter((entry): entry is [string, string] => entry[1] !== undefined && entry[1] !== '');
  if (present.length === 0) return [];
  const labelWidth = Math.max(...present.map(([label]) => label.length + 1));
  return present.map(([label, value]) => `  ${(label + ':').padEnd(labelWidth)}  ${value}`);
}

export function formatConfigSet(config: BubaiCliConfig): string {
  const lines = ['Configuration saved.'];
  const fields: Array<[string, string | undefined]> = [
    ['Server', config.serverUrl ?? '(not set)'],
    ['Token', config.token ? 'set' : 'not set'],
  ];
  if (config.piModel) {
    fields.push([
      'LLM',
      `${config.piModel.provider} / ${config.piModel.model} (API key: ${config.piModel.apiKey ? 'set' : 'not set'})`,
    ]);
    if (config.piModel.baseUrl) {
      fields.push(['Base URL', config.piModel.baseUrl]);
    }
  }
  return [...lines, ...formatKeyValues(fields)].join('\n');
}

export function formatCommunities(communities: CliCommunity[]): string {
  if (communities.length === 0) return 'No communities found.';
  return formatTable(
    ['NAME', 'SLUG', 'ID'],
    communities.map((c) => [c.name, c.slug, c.id]),
  );
}

export function formatAgentList(agents: Participant[]): string {
  if (agents.length === 0) return 'No agents found.';
  return formatTable(
    ['NAME', 'STATUS', 'ADAPTER', 'ID'],
    agents.map((agent) => {
      const status = agent.archived ? 'archived' : agent.status;
      const adapter =
        agent.adapterType && agent.cliId
          ? `${agent.adapterType}/${agent.cliId}`
          : agent.adapterType || agent.cliId || '-';
      return [agent.name, status, adapter, agent.id];
    }),
  );
}

export function formatAgentCreate(result: AgentProvisionResult): string {
  const heading = result.created
    ? `Agent created: ${result.agent.name}`
    : `Agent already exists: ${result.agent.name}`;
  const adapter =
    result.agent.adapterType && result.agent.cliId
      ? `${result.agent.adapterType}/${result.agent.cliId}`
      : result.agent.adapterType || result.agent.cliId;
  const fields: Array<[string, string | undefined]> = [
    ['ID', result.agent.id],
    ['Status', result.agent.status],
    ['Adapter', adapter],
    ['Channel', result.channelId],
    ['API Key', result.apiKey],
  ];
  return [heading, ...formatKeyValues(fields)].join('\n');
}

export function formatAgentJoin(
  agentId: string,
  channelRef: string,
  channelId: string,
  member: ChannelMemberRow,
): string {
  const channelLabel = channelRef === channelId ? channelId : `${channelRef} (${channelId})`;
  return [
    `Agent ${agentId} joined channel ${channelLabel}.`,
    ...formatKeyValues([['Auto-reply', member.autoReply ? 'on' : 'off']]),
  ].join('\n');
}

export function formatAgentWrap(agent: PiAgentConfig | DirectCliAgentConfig): string {
  if ('cliId' in agent) {
    const fields: Array<[string, string | undefined]> = [
      ['Adapter', agent.cliId],
      ['Binary', agent.hydration?.bin],
      ['Skill', agent.hydration?.skills?.join(', ')],
      ['Permission', agent.permissionMode],
      ['Turn Mode', agent.turnMode ?? 'parallel'],
      ['Concurrency', agent.concurrency !== undefined ? String(agent.concurrency) : undefined],
      ['Directory', agent.workingDir],
      ['Timeout', agent.timeoutMs !== undefined ? `${agent.timeoutMs}ms` : undefined],
      ['ID', agent.externalId],
    ];
    return [`Wrapped agent saved: ${agent.name}`, ...formatKeyValues(fields)].join('\n');
  }
  const fields: Array<[string, string | undefined]> = [
    ['Adapter', 'pi'],
    ['Binary', agent.bin],
    ['Skill', agent.skill],
    ['Directory', agent.workingDir],
    ['Timeout', agent.timeoutMs !== undefined ? `${agent.timeoutMs}ms` : undefined],
    ['ID', agent.externalId],
  ];
  return [`Wrapped agent saved: ${agent.name}`, ...formatKeyValues(fields)].join('\n');
}

export function formatAddedAgents(saved: DirectCliAgentConfig[] | PiAgentConfig): string {
  const list = Array.isArray(saved) ? saved : [saved];
  return list
    .map((agent) => {
      if ('cliId' in agent) {
        return [
          `Agent online: ${agent.name}`,
          ...formatKeyValues([
            ['CLI', agent.cliId],
            ['Tool', agent.hydration?.bin],
            ['Skill', agent.hydration?.skills?.join(', ')],
            ['Permission', agent.permissionMode],
            ['Turn Mode', agent.turnMode ?? 'parallel'],
            ['Concurrency', agent.concurrency !== undefined ? String(agent.concurrency) : undefined],
            ['Directory', agent.workingDir],
            ['Timeout', agent.timeoutMs !== undefined ? `${agent.timeoutMs}ms` : undefined],
            ['ID', agent.externalId],
          ]),
        ].join('\n');
      }
      return [
        `Agent online: ${agent.name}`,
        ...formatKeyValues([
          ['Profile', agent.profile],
          ['Directory', agent.workingDir],
          ['ID', agent.externalId],
        ]),
      ].join('\n');
    })
    .join('\n\n');
}

export function formatChatSend(
  botId: string,
  channelId: string,
  res: { message?: ChatMessage; id?: string },
  threadId?: string,
): string {
  const messageId = res.message?.id ?? res.id;
  return [
    'Message sent.',
    ...formatKeyValues([
      ['ID', messageId],
      ['Channel', channelId],
      ['Bot', botId],
      ['Thread', threadId],
    ]),
  ].join('\n');
}

function isZhCliLocale(locale?: string): boolean {
  const raw = (locale ?? process.env.LC_ALL ?? process.env.LC_MESSAGES ?? process.env.LANG ?? '').toLowerCase();
  return raw.startsWith('zh');
}

function formatQuotaPlanName(plan: string): string {
  switch (plan.toLowerCase()) {
    case 'pro':
      return 'Pro';
    case 'ultra':
      return 'Ultra';
    default:
      return 'Free';
  }
}

export function formatCliError(err: unknown, locale?: string): string {
  const quota = parseWorkspaceQuotaErrorPayload(err);
  if (quota) {
    const planLabel = formatQuotaPlanName(quota.plan);
    const isByteResource = quota.resource === 'storage_bytes' || quota.resource === 'upload_bytes';
    const usageSummary = isByteResource
      ? `${formatWorkspaceQuotaBytes(quota.used)}/${formatWorkspaceQuotaBytes(quota.limit)}`
      : quota.resource === 'schedule_interval_sec'
        ? `${quota.required ?? quota.used}s < ${quota.limit}s`
        : `${quota.used}/${quota.limit}`;
    const cleanMessage = quota.message.replace(/\s+/g, ' ').trim();
    const looksLikeJson = cleanMessage.startsWith('{') && cleanMessage.endsWith('}');
    if (isZhCliLocale(locale)) {
      const detail =
        !looksLikeJson && cleanMessage
          ? cleanMessage
          : `当前 ${planLabel} 套餐配额（${quota.resource} ${usageSummary}）已达上限，请释放用量或升级套餐。`;
      return `套餐配额受限 [${planLabel} · ${quota.resource} ${usageSummary}]：${detail}`;
    }
    const detail =
      !looksLikeJson && cleanMessage
        ? cleanMessage
        : `${planLabel} plan quota exceeded (${quota.resource} ${usageSummary}). Free up usage or upgrade your plan.`;
    return `Quota exceeded [${planLabel} · ${quota.resource} ${usageSummary}]: ${detail}`;
  }

  return err instanceof Error ? err.message : String(err);
}
