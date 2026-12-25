import { AUTH_SERVER_HTTP, apiFetch } from './auth-client';
import { parseQuotaErrorResponse, type QuotaErrorState } from './QuotaErrorBanner';

export interface InviteLinkCreatedBy {
  id: string;
  name: string;
  email: string;
}

export interface WorkspaceInviteLinkItem {
  id: string;
  organizationId: string;
  token: string;
  role: 'member' | 'admin';
  maxUses: number | null;
  useCount: number;
  expiresAt: string | null;
  createdAt: string;
  createdBy: InviteLinkCreatedBy;
}

export interface WorkspaceInviteLinkPreview {
  id: string;
  organizationId: string;
  organizationName: string;
  role: string;
  inviterName: string | null;
  inviterEmail: string | null;
  expiresAt: string | null;
  maxUses: number | null;
  useCount: number;
  alreadyMember: boolean;
}

export interface WorkspaceInviteLinkAcceptResult {
  organizationId: string;
  organizationName: string;
  role: string;
  alreadyMember: boolean;
}

export interface CreateWorkspaceInviteLinkInput {
  organizationId: string;
  role?: 'member' | 'admin';
  expiresInHours?: number | null;
  maxUses?: number | null;
}

export type InviteLinkApiResult<T> =
  | { ok: true; data: T }
  | {
      ok: false;
      status: number;
      message: string;
      quota?: QuotaErrorState;
    };

export function isInviteLinkToken(value: string): boolean {
  return value.trim().startsWith('lnk_');
}

export function buildInviteLinkUrl(token: string): string {
  return `${window.location.origin}/invite/${encodeURIComponent(token)}`;
}

export function extractInviteCodeFromInput(rawInput: string): string {
  const raw = rawInput.trim();
  const matched = raw.match(/\/invite\/([^/?#]+)/)?.[1];
  if (!matched) return raw;
  try {
    return decodeURIComponent(matched).trim();
  } catch {
    return matched.trim();
  }
}

async function parseErrorResult(
  res: Response,
  fallbackMessage: string,
): Promise<InviteLinkApiResult<never>> {
  const parsed = await parseQuotaErrorResponse(res, fallbackMessage);
  if (parsed.isQuota) {
    return {
      ok: false,
      status: res.status,
      message: parsed.message,
      quota: { message: parsed.message, resource: parsed.resource },
    };
  }
  return {
    ok: false,
    status: res.status,
    message: parsed.message,
  };
}

export async function listWorkspaceInviteLinks(
  organizationId: string,
  fallbackError: string,
): Promise<InviteLinkApiResult<WorkspaceInviteLinkItem[]>> {
  const query = new URLSearchParams({ organizationId });
  const res = await apiFetch(`${AUTH_SERVER_HTTP}/api/workspace/invite-links?${query.toString()}`);
  if (!res.ok) {
    return parseErrorResult(res, fallbackError);
  }
  const data = (await res.json()) as { links?: WorkspaceInviteLinkItem[] };
  return { ok: true, data: Array.isArray(data.links) ? data.links : [] };
}

export async function createWorkspaceInviteLink(
  input: CreateWorkspaceInviteLinkInput,
  fallbackError: string,
): Promise<InviteLinkApiResult<WorkspaceInviteLinkItem>> {
  const res = await apiFetch(`${AUTH_SERVER_HTTP}/api/workspace/invite-links`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  if (!res.ok) {
    return parseErrorResult(res, fallbackError);
  }
  const data = (await res.json()) as WorkspaceInviteLinkItem;
  return { ok: true, data };
}

export async function revokeWorkspaceInviteLink(
  id: string,
  organizationId: string,
  fallbackError: string,
): Promise<InviteLinkApiResult<{ ok: true; id: string; revokedAt: string }>> {
  const query = new URLSearchParams({ organizationId });
  const res = await apiFetch(
    `${AUTH_SERVER_HTTP}/api/workspace/invite-links/${encodeURIComponent(id)}?${query.toString()}`,
    { method: 'DELETE' },
  );
  if (!res.ok) {
    return parseErrorResult(res, fallbackError);
  }
  const data = (await res.json()) as { ok: true; id: string; revokedAt: string };
  return { ok: true, data };
}

export async function previewWorkspaceInviteLink(
  token: string,
  fallbackError: string,
): Promise<InviteLinkApiResult<WorkspaceInviteLinkPreview>> {
  const res = await apiFetch(
    `${AUTH_SERVER_HTTP}/api/invite-links/${encodeURIComponent(token.trim())}`,
  );
  if (!res.ok) {
    return parseErrorResult(res, fallbackError);
  }
  const data = (await res.json()) as WorkspaceInviteLinkPreview;
  return { ok: true, data };
}

export async function acceptWorkspaceInviteLink(
  token: string,
  fallbackError: string,
): Promise<InviteLinkApiResult<WorkspaceInviteLinkAcceptResult>> {
  const res = await apiFetch(
    `${AUTH_SERVER_HTTP}/api/invite-links/${encodeURIComponent(token.trim())}/accept`,
    { method: 'POST' },
  );
  if (!res.ok) {
    return parseErrorResult(res, fallbackError);
  }
  const data = (await res.json()) as WorkspaceInviteLinkAcceptResult;
  return { ok: true, data };
}
