// Keep simultaneous suites off each other's development ports and Vite caches.
export function freePort() {
  const socket = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
  const port = socket.port;
  socket.stop(true);
  return port;
}

export function viteCommand(port: number, cacheDirectory: string) {
  return ['node', '--input-type=module', '-e', `
    import { createServer } from './node_modules/vite/dist/node/index.js';
    const server = await createServer({
      cacheDir: process.argv[1],
      server: { host: '127.0.0.1', port: Number(process.argv[2]), strictPort: true, hmr: false, watch: null },
    });
    await server.listen();
  `, cacheDirectory, String(port)];
}
