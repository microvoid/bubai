import type { CdpSession } from './browser-cdp';

// Exercise the web app's production Tauri transport, substituting only the OS-side
// credential store and HTTP IPC. There is deliberately no browser cookie in desktop mode.
export async function installDesktopBridge(
  page: CdpSession,
  token: string | null = null,
  options: { skipOnboarding?: boolean } = {},
) {
  const skipOnboarding = options.skipOnboarding ?? true;
  await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `
    window.__BUBAI_SKIP_DESKTOP_ONBOARDING__ = ${JSON.stringify(skipOnboarding)};
    window.__TAURI_INTERNALS__ = { async invoke(command, args) {
      if (command === 'auth_save_token' || command === 'auth_clear_token') return true;
      if (command === 'bridge_start' || command === 'bridge_stop' || command === 'bridge_get_status') {
        return { state: command === 'bridge_start' ? 'running' : 'stopped', restartCount: 0, onlineAgents: 0, logs: [] };
      }
      if (command === 'auth_load_token') return ${JSON.stringify(token)};
      if (command !== 'http_fetch') return null;
      const { url, method, headers, bodyBase64 } = args.req;
      const body = bodyBase64 ? Uint8Array.from(atob(bodyBase64), c => c.charCodeAt(0)) : undefined;
      const response = await fetch(url, { method, headers, body, credentials: 'omit' });
      return {
        status: response.status,
        headers: Array.from(response.headers.entries()),
        bodyBase64: btoa(String.fromCharCode(...new Uint8Array(await response.arrayBuffer()))),
      };
    } };
  ` });
}
