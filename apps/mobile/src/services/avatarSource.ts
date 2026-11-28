/** Resolve local profile uploads against the selected server, including reverse-proxy path prefixes. */
export function avatarSource(raw: string | null | undefined, server: string | null, token: string | null) {
  if (!raw) return undefined;
  if (/^data:image\/(?:jpeg|png|gif|webp|avif);base64,/i.test(raw)) return { uri: raw };
  try {
    const base = server?.replace(/\/+$/, '');
    const url = raw.startsWith('/api/uploads/') && base ? new URL(base + raw) : new URL(raw, base ? base + '/' : undefined);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return undefined;
    const localUpload = base && url.href.startsWith(base + '/api/uploads/');
    return { uri: url.href, headers: localUpload && token ? { Authorization: 'Bearer ' + token } : undefined };
  } catch {
    return undefined;
  }
}
