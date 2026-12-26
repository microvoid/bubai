import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';

export interface JsonRpcHandlers {
  onNotification?: (method: string, params: Record<string, any>) => void;
  onRequest?: (id: unknown, method: string, params: Record<string, any>) => void;
  onNonRpcLine?: (line: string, parsed?: Record<string, any>) => void;
  onClose?: (err: Error) => void;
}

export interface JsonRpcClient {
  request<T = Record<string, any>>(method: string, params?: Record<string, any>, timeoutMs?: number): Promise<T>;
  notify(method: string, params?: Record<string, any>): void;
  respond(id: unknown, result: unknown): void;
  respondError(id: unknown, code: number, message: string): void;
  close(): void;
}

/**
 * Lightweight line-delimited JSON-RPC 2.0 client over child process stdio.
 * Shared by stdio-server CLI adapters (`codex-app`, `minimax`, `dsh`).
 */
export function createJsonRpcStdio(
  stdin: Writable,
  stdout: Readable,
  signal: AbortSignal,
  handlers: JsonRpcHandlers = {},
): JsonRpcClient {
  let nextId = 1;
  let closed = false;
  const pending = new Map<
    number,
    { resolve: (value: any) => void; reject: (err: Error) => void; timer?: ReturnType<typeof setTimeout> }
  >();

  const failAll = (err: Error) => {
    if (closed) return;
    closed = true;
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    pending.clear();
  };

  const write = (payload: Record<string, unknown>) => {
    if (closed) throw new Error('JSON-RPC transport is closed');
    stdin.write(JSON.stringify({ jsonrpc: '2.0', ...payload }) + '\n');
  };

  const lines = createInterface({ input: stdout, crlfDelay: Infinity });
  const onAbort = () => {
    lines.close();
    failAll(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
  };
  signal.addEventListener('abort', onAbort, { once: true });

  lines.on('line', (line) => {
    if (closed || !line.trim()) return;
    let msg: Record<string, any>;
    try {
      const parsed = JSON.parse(line);
      if (!parsed || typeof parsed !== 'object') {
        handlers.onNonRpcLine?.(line);
        return;
      }
      msg = parsed as Record<string, any>;
    } catch {
      handlers.onNonRpcLine?.(line);
      return;
    }

    if (typeof msg.method === 'string') {
      const params = msg.params && typeof msg.params === 'object' ? (msg.params as Record<string, any>) : {};
      if (msg.id !== undefined) {
        handlers.onRequest?.(msg.id, msg.method, params);
      } else {
        handlers.onNotification?.(msg.method, params);
      }
      return;
    }

    if (typeof msg.id === 'number' && pending.has(msg.id)) {
      const entry = pending.get(msg.id)!;
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error && typeof msg.error === 'object') {
        const message = typeof msg.error.message === 'string' ? msg.error.message : 'JSON-RPC request failed';
        entry.reject(new Error(message));
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    if (msg.jsonrpc !== '2.0') {
      handlers.onNonRpcLine?.(line, msg);
    }
  });

  lines.once('close', () => {
    signal.removeEventListener('abort', onAbort);
    const err = new Error('JSON-RPC transport closed');
    if (!closed) {
      failAll(err);
      handlers.onClose?.(err);
    }
  });

  return {
    request<T = Record<string, any>>(method: string, params?: Record<string, any>, timeoutMs?: number): Promise<T> {
      signal.throwIfAborted();
      if (closed) return Promise.reject(new Error('JSON-RPC transport is closed'));
      const id = nextId++;
      return new Promise<T>((resolve, reject) => {
        const timer =
          timeoutMs && timeoutMs > 0
            ? setTimeout(() => {
                if (!pending.delete(id)) return;
                reject(new Error(`JSON-RPC request "${method}" timed out after ${timeoutMs}ms`));
              }, timeoutMs)
            : undefined;
        pending.set(id, { resolve, reject, timer });
        try {
          write({ id, method, ...(params !== undefined ? { params } : {}) });
        } catch (err) {
          pending.delete(id);
          clearTimeout(timer);
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });
    },
    notify(method: string, params?: Record<string, any>) {
      if (closed) return;
      try {
        write({ method, ...(params !== undefined ? { params } : {}) });
      } catch {
        // ignore write errors on closing transport
      }
    },
    respond(id: unknown, result: unknown) {
      if (closed) return;
      try {
        write({ id, result });
      } catch {
        // ignore write errors on closing transport
      }
    },
    respondError(id: unknown, code: number, message: string) {
      if (closed) return;
      try {
        write({ id, error: { code, message } });
      } catch {
        // ignore write errors on closing transport
      }
    },
    close() {
      signal.removeEventListener('abort', onAbort);
      failAll(new Error('JSON-RPC transport closed'));
      lines.close();
    },
  };
}
