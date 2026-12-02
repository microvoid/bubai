/** API routes and credentials are scoped to a single HTTP origin. */
export function normalizeServerUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error('请输入完整的服务器地址，例如 https://bubai.app');
  }
  if (!['https:', 'http:'].includes(url.protocol) || !url.hostname || url.username || url.password ||
      url.search || url.hash || (url.pathname !== '/' && url.pathname !== '')) {
    throw new Error('服务器地址只能包含 http(s) 协议、主机和端口，不可包含账号、路径或参数');
  }
  return url.origin;
}
