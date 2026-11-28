// The local Botmux dashboard and terminal fixture exercise the real HTTP/WS reverse
// proxy and native WebView without connecting to a developer's actual terminal.
export function startParityTerminal(sessions: Record<string, string>, port = 0) {
  let origin = '';
  const server = Bun.serve({
    hostname: '127.0.0.1', port,
    fetch(request, server) {
      const url = new URL(request.url);
      if (url.pathname === '/api/sessions') return Response.json({ sessions: Object.entries(sessions)
        .map(([sessionId, larkAppId]) => ({ sessionId, larkAppId, title: 'Native terminal review', state: 'active' })) });
      if (url.pathname === '/api/bots') return Response.json({ bots: [] });
      if (url.pathname === '/api/asks/pending') return Response.json({ asks: [] });
      const [, api, kind, id, action] = url.pathname.split('/');
      if (api === 'api' && kind === 'sessions' && id in sessions && action === 'write-link') {
        return Response.json({ url: origin + '/tty/' + id + '/' });
      }
      const [, tty, session, endpoint] = url.pathname.split('/');
      if (tty !== 'tty' || !(session in sessions)) return new Response(null, { status: 404 });
      if (endpoint === 'ws') return server.upgrade(request) ? undefined : new Response(null, { status: 400 });
      if (endpoint) return new Response(null, { status: 404 });
      return new Response('<!doctype html><meta name="viewport" content="width=device-width"><h2>Terminal fixture</h2>' +
        '<output id="state">Connecting</output><button id="write">Send terminal input</button><script>' +
        'const u=new URL("ws",location.href);u.protocol=location.protocol==="https:"?"wss:":"ws:";' +
        'const ws=new WebSocket(u);ws.onopen=()=>state.textContent="Terminal connected";' +
        'write.onclick=()=>ws.send("native-key");ws.onmessage=e=>state.textContent=e.data;</script>',
        { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
    },
    websocket: { message(ws, data) { if (data === 'native-key') ws.send('Terminal input acknowledged'); } },
  });
  origin = server.url.origin;
  return server;
}
