import { saveCliConfig } from './config';
import { resolveAndActivateCommunity, type ResolveCommunityResult } from './community';

type Flags = Record<string, string | boolean>;

export interface DeviceLoginOptions {
  /** Defer the multi-community CLI hint when the caller will handle community selection interactively. */
  deferMultipleCommunityNotice?: boolean;
  /** Optional fetch implementation override (for tests). */
  fetchImpl?: typeof fetch;
  /** Optional output sink override (defaults to console.log). */
  log?: (line: string) => void;
}

export interface DeviceLoginResult {
  serverUrl: string;
  token: string;
  communityResult: ResolveCommunityResult | null;
}

function getStringFlag(flags: Flags, key: string): string | undefined {
  const val = flags[key];
  return typeof val === 'string' ? val : undefined;
}

export async function runDeviceLogin(
  serverUrl: string,
  flags: Flags,
  opts: DeviceLoginOptions = {},
): Promise<DeviceLoginResult> {
  const baseUrl = serverUrl.replace(/\/+$/, '');
  const clientId = getStringFlag(flags, 'client-id') || 'bubai-cli';
  const jsonMode = Boolean(flags.json);
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  const log = opts.log ?? console.log;

  const codeRes = await fetchFn(`${baseUrl}/api/auth/device/code`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_id: clientId }),
  });
  const codeBody = (await codeRes.json().catch(() => ({}))) as {
    device_code?: string;
    user_code?: string;
    verification_uri?: string;
    verification_uri_complete?: string;
    expires_in?: number;
    interval?: number;
    error_description?: string;
    message?: string;
  };
  if (!codeRes.ok || !codeBody.device_code || !codeBody.user_code) {
    throw new Error(
      codeBody.error_description || codeBody.message || `Device authorization failed (HTTP ${codeRes.status})`,
    );
  }

  const verificationUri = codeBody.verification_uri || `${baseUrl}/device`;
  const verificationUriComplete =
    codeBody.verification_uri_complete ||
    `${verificationUri}${verificationUri.includes('?') ? '&' : '?'}user_code=${encodeURIComponent(codeBody.user_code)}`;

  if (jsonMode) {
    log(
      JSON.stringify({
        event: 'device_code',
        userCode: codeBody.user_code,
        verificationUri,
        verificationUriComplete,
        expiresIn: codeBody.expires_in ?? 600,
        interval: codeBody.interval ?? 5,
      }),
    );
  } else {
    log(`Open this URL in your browser to authorize BubaiCLI:`);
    log(`  ${verificationUriComplete}`);
    log(`Verification code: ${codeBody.user_code}`);
    log(`Waiting for approval...`);
  }

  const deadline = Date.now() + (codeBody.expires_in ?? 600) * 1000;
  let pollMs = Math.max(500, Math.min((codeBody.interval ?? 5) * 1000, 1500));

  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, pollMs));
    const tokenRes = await fetchFn(`${baseUrl}/api/auth/device/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        device_code: codeBody.device_code,
        client_id: clientId,
      }),
    });
    const tokenBody = (await tokenRes.json().catch(() => ({}))) as {
      access_token?: string;
      error?: string;
      error_description?: string;
    };

    if (tokenRes.ok && tokenBody.access_token) {
      const next = saveCliConfig(
        { serverUrl: baseUrl, token: tokenBody.access_token },
        undefined,
        { clearTokenOnServerChange: true },
      );
      const requestedCommunity = getStringFlag(flags, 'community');
      let communityResult: ResolveCommunityResult | null = null;
      try {
        communityResult = await resolveAndActivateCommunity(
          baseUrl,
          tokenBody.access_token,
          requestedCommunity,
        );
      } catch (err) {
        if (requestedCommunity) throw err;
      }

      if (jsonMode) {
        log(
          JSON.stringify({
            event: 'authenticated',
            ok: true,
            serverUrl: next.serverUrl,
            ...(communityResult?.status === 'activated'
              ? { community: communityResult.community }
              : communityResult?.status === 'multiple'
                ? { communities: communityResult.communities }
                : {}),
          }),
        );
      } else {
        log(`Authenticated with ${next.serverUrl}. Token saved to CLI config.`);
        if (communityResult?.status === 'activated') {
          log(
            `Active community: ${communityResult.community.name} (${communityResult.community.slug})`,
          );
        } else if (communityResult?.status === 'multiple' && !opts.deferMultipleCommunityNotice) {
          const list = communityResult.communities.map((c) => `${c.name} (${c.slug})`).join(', ');
          log(
            `Multiple communities found: ${list}. Run "bub community use <name|slug|id>" to select one.`,
          );
        }
      }
      return {
        serverUrl: next.serverUrl ?? baseUrl,
        token: tokenBody.access_token,
        communityResult,
      };
    }

    if (tokenBody.error === 'authorization_pending') {
      continue;
    }
    if (tokenBody.error === 'slow_down') {
      pollMs = Math.min(pollMs + 2000, 10000);
      continue;
    }
    if (tokenBody.error === 'access_denied') {
      throw new Error('Device authorization was denied by the user');
    }
    if (tokenBody.error === 'expired_token') {
      throw new Error('Device authorization code expired');
    }
    throw new Error(tokenBody.error_description || tokenBody.error || `Token poll failed (HTTP ${tokenRes.status})`);
  }

  throw new Error('Device authorization timed out');
}
