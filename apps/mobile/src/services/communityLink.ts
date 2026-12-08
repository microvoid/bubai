import { mobileI18n } from '@/i18n';
import { normalizeServerUrl } from '@bubai/chat-client';

export function readCommunityLink(
  value: string,
  currentServer?: string | null,
) {
  const raw = value.trim();
  if (!raw) {
    throw new Error(
      mobileI18n.t('auth:communityLink.empty', 'Please enter a community link or server address'),
    );
  }
  if (
    /^[a-z][a-z\d+.-]*:\/\//i.test(raw) &&
    !/^(https?|bubai):\/\//i.test(raw)
  ) {
    throw new Error(
      mobileI18n.t(
        'auth:communityLink.invalidProtocol',
        'Please use a BubAI community link or HTTP(S) address',
      ),
    );
  }
  const localInvite = /^bubai:\/\/invite\/([^/?#]+)\/?$/i.exec(raw);
  if (localInvite) {
    if (!currentServer) {
      throw new Error(
        mobileI18n.t(
          'auth:communityLink.fullInviteRequired',
          'Please use a full invite link that includes the server address',
        ),
      );
    }
    return {
      server: currentServer,
      invitation: decodeURIComponent(localInvite[1]),
    };
  }
  if (/^bubai:/i.test(raw)) {
    throw new Error(
      mobileI18n.t('auth:communityLink.invalidInvite', 'This is not a valid community invite link'),
    );
  }
  const url = new URL(/^https?:\/\//i.test(raw) ? raw : `http://${raw}`);
  if (url.username || url.password) {
    throw new Error(
      mobileI18n.t(
        'auth:communityLink.noCredentials',
        'Community links cannot contain login credentials',
      ),
    );
  }
  const invitation = /^(.*)\/invite\/([^/]+)\/?$/.exec(url.pathname);
  return {
    server: normalizeServerUrl(
      url.origin + (invitation ? invitation[1] : url.pathname),
    ),
    invitation: invitation ? decodeURIComponent(invitation[2]) : null,
  };
}
