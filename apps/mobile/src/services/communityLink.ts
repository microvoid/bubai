import { normalizeServerUrl } from '@buzz-botmux/chat-client';

export function readCommunityLink(
  value: string,
  currentServer?: string | null,
) {
  const raw = value.trim();
  if (!raw) throw new Error('请输入社区链接或服务器地址');
  if (
    /^[a-z][a-z\d+.-]*:\/\//i.test(raw) &&
    !/^(https?|bubai):\/\//i.test(raw)
  ) {
    throw new Error('请使用 Bubai 社区链接或 HTTP(S) 地址');
  }
  const localInvite = /^bubai:\/\/invite\/([^/?#]+)\/?$/i.exec(raw);
  if (localInvite) {
    if (!currentServer) throw new Error('请使用包含服务器地址的完整邀请链接');
    return {
      server: currentServer,
      invitation: decodeURIComponent(localInvite[1]),
    };
  }
  if (/^bubai:/i.test(raw)) throw new Error('这不是有效的社区邀请链接');
  const url = new URL(/^https?:\/\//i.test(raw) ? raw : `http://${raw}`);
  if (url.username || url.password) throw new Error('社区链接不能包含登录凭据');
  const invitation = /^(.*)\/invite\/([^/]+)\/?$/.exec(url.pathname);
  return {
    server: normalizeServerUrl(
      url.origin + (invitation ? invitation[1] : url.pathname),
    ),
    invitation: invitation ? decodeURIComponent(invitation[2]) : null,
  };
}
