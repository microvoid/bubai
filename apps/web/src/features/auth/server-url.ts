import { translate } from '../../shared/i18n';

/** API routes and credentials are scoped to a single HTTP origin. */
export function normalizeServerUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error(
      translate(
        'settings:server.invalidUrlFormat',
        'Please enter a complete server URL, e.g. https://bubai.app',
      ),
    );
  }
  if (!['https:', 'http:'].includes(url.protocol) || !url.hostname || url.username || url.password ||
      url.search || url.hash || (url.pathname !== '/' && url.pathname !== '')) {
    throw new Error(
      translate(
        'settings:server.invalidUrlParts',
        'Server URL can only contain http(s) protocol, host, and port — no credentials, path, or query parameters.',
      ),
    );
  }
  return url.origin;
}
