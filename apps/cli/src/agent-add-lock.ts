import { createHash } from 'node:crypto';
import { createSocket, type Socket } from 'node:dgram';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { getConfigPath } from './config';

function reserve(port: number): Promise<Socket | undefined> {
  return new Promise((resolve, reject) => {
    const socket = createSocket('udp4');
    socket.once('error', (error: NodeJS.ErrnoException) => {
      socket.close();
      if (error.code === 'EADDRINUSE') resolve(undefined);
      else reject(error);
    });
    socket.bind({ address: '127.0.0.1', port, exclusive: true }, () => resolve(socket));
  });
}

export async function withAgentAddLock<T>(action: () => Promise<T>): Promise<T> {
  const scope = createHash('sha256').update(path.resolve(getConfigPath())).digest();
  // A loopback UDP reservation survives no process crash. Stay below the
  // usual ephemeral range so outbound clients rarely contend for this port.
  const port = 16_384 + scope.readUInt16BE(0) % 16_384;
  const deadline = Date.now() + 180_000;
  do {
    const lock = await reserve(port);
    if (lock) {
      try { return await action(); }
      finally { lock.close(); }
    }
    await delay(50 + Math.random() * 100);
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for agent setup. Check which process holds UDP 127.0.0.1:${port}, then retry.`);
}
