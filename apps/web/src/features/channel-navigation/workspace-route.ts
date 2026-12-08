export type WorkspacePage = 'messages' | 'agents' | 'workshop' | 'activity';

export interface WorkspaceRoute {
  page: WorkspacePage;
  channelId: string | null;
  messageId: string | null;
  agentId: string | null;
  workshopInstallationId?: string | null;
  workshopPluginId?: string | null;
}

export interface LocationLike {
  pathname: string;
  search: string;
}

function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

export function parseWorkspaceRoute(loc: LocationLike = window.location): WorkspaceRoute {
  const pathname = (loc.pathname || '/').replace(/\/+$/, '') || '/';
  const searchParams = new URLSearchParams(loc.search || '');

  const channelMatch = pathname.match(/^\/channel\/([^/]+)$/);
  if (channelMatch) {
    return {
      page: 'messages',
      channelId: safeDecode(channelMatch[1]!),
      messageId: searchParams.get('message') || null,
      agentId: searchParams.get('agent') || null,
    };
  }

  const agentsMatch = pathname.match(/^\/agents(?:\/([^/]+))?$/);
  if (agentsMatch) {
    return {
      page: 'agents',
      channelId: searchParams.get('channel') || null,
      messageId: null,
      agentId: agentsMatch[1] ? safeDecode(agentsMatch[1]) : searchParams.get('agent') || null,
    };
  }

  if (pathname === '/workshop') {
    return {
      page: 'workshop',
      channelId: searchParams.get('channel') || null,
      messageId: null,
      agentId: null,
      workshopInstallationId: searchParams.get('installation') || null,
      workshopPluginId: searchParams.get('plugin') || null,
    };
  }

  if (pathname === '/activity') {
    return {
      page: 'activity',
      channelId: searchParams.get('channel') || null,
      messageId: null,
      agentId: null,
    };
  }

  return {
    page: 'messages',
    channelId: null,
    messageId: null,
    agentId: null,
  };
}

export function parseRouteString(raw: string): WorkspaceRoute | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('/')) return null;
  try {
    const url = new URL(trimmed, 'http://localhost');
    return parseWorkspaceRoute({ pathname: url.pathname, search: url.search });
  } catch {
    return null;
  }
}

export function buildWorkspaceUrl(
  page: WorkspacePage,
  channelId?: string | null,
  messageId?: string | null,
  agentId?: string | null,
  workshop?: { installationId?: string | null; pluginId?: string | null } | null,
): string {
  if (page === 'agents') {
    return agentId ? `/agents/${encodeURIComponent(agentId)}` : '/agents';
  }
  if (page === 'workshop') {
    const query = new URLSearchParams();
    if (workshop?.installationId) query.set('installation', workshop.installationId);
    if (workshop?.pluginId) query.set('plugin', workshop.pluginId);
    const qs = query.toString();
    return qs ? `/workshop?${qs}` : '/workshop';
  }
  if (page === 'activity') {
    return '/activity';
  }
  if (!channelId) {
    return '/';
  }
  const base = `/channel/${encodeURIComponent(channelId)}`;
  const query = new URLSearchParams();
  if (messageId) query.set('message', messageId);
  if (agentId) query.set('agent', agentId);
  const qs = query.toString();
  return qs ? `${base}?${qs}` : base;
}

function normalizeShareableHttpOrigin(raw?: string): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (!parsed.hostname || parsed.hostname.toLowerCase() === 'tauri.localhost') return null;
    return trimmed.replace(/\/+$/, '');
  } catch {
    return null;
  }
}

export function resolveShareableOrigin(origin?: string, fallbackOrigin?: string): string {
  const primary = normalizeShareableHttpOrigin(origin);
  if (primary) return primary;
  const fallback = normalizeShareableHttpOrigin(fallbackOrigin);
  if (fallback) return fallback;
  return origin ?? '';
}

export function buildChannelLink(
  channelId: string,
  origin?: string,
  fallbackOrigin?: string,
): string {
  const resolvedOrigin = resolveShareableOrigin(
    origin ?? (typeof window !== 'undefined' ? window.location.origin : ''),
    fallbackOrigin,
  );
  return `${resolvedOrigin}${buildWorkspaceUrl('messages', channelId)}`;
}

export function buildMessageLink(
  channelId: string,
  messageId: string,
  origin?: string,
  fallbackOrigin?: string,
): string {
  const resolvedOrigin = resolveShareableOrigin(
    origin ?? (typeof window !== 'undefined' ? window.location.origin : ''),
    fallbackOrigin,
  );
  return `${resolvedOrigin}${buildWorkspaceUrl('messages', channelId, messageId)}`;
}
