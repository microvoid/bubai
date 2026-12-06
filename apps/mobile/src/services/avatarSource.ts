import { resolveUploadSource } from './attachments';

/** Resolve local profile uploads against the selected server, including reverse-proxy path prefixes. */
export function avatarSource(raw: string | null | undefined, server: string | null, token: string | null) {
  if (!raw) return undefined;
  if (/^data:image\/(?:jpeg|png|gif|webp|avif);base64,/i.test(raw)) return { uri: raw };
  return resolveUploadSource(raw, server, token);
}
