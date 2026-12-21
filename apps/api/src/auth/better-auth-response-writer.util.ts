import { Readable } from 'node:stream';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import type { Request, Response } from 'express';

/**
 * Helper for writing Web Fetch API Responses produced by Better Auth onto Express Responses,
 * including true zero-buffer SSE streaming with client-disconnect AbortController propagation.
 */
export class BetterAuthResponseWriter {
  static isEventStreamResponse(webRes: globalThis.Response): boolean {
    const contentType = (webRes.headers.get('content-type') || '').toLowerCase();
    return contentType.includes('text/event-stream') && webRes.body !== null;
  }

  static applyHeaders(webRes: globalThis.Response, res: Response): void {
    const setCookies =
      typeof webRes.headers.getSetCookie === 'function' ? webRes.headers.getSetCookie() : [];
    for (const [key, value] of webRes.headers.entries()) {
      if (key.toLowerCase() === 'set-cookie') continue;
      res.setHeader(key, value);
    }
    if (setCookies.length > 0) {
      res.setHeader('set-cookie', setCookies);
    }
  }

  static attachAbortSignal(req: Request, res: Response): {
    abortController: AbortController;
    cleanup: () => void;
  } {
    const abortController = new AbortController();
    const onDisconnect = () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    };
    const onReqClose = () => {
      if (!req.complete && !res.writableEnded) {
        abortController.abort();
      }
    };

    if (typeof res.once === 'function') {
      res.once('close', onDisconnect);
    }
    if (typeof req.once === 'function') {
      req.once('aborted', onDisconnect);
      req.once('close', onReqClose);
    }

    return {
      abortController,
      cleanup: () => {
        if (typeof res.off === 'function') res.off('close', onDisconnect);
        if (typeof req.off === 'function') {
          req.off('aborted', onDisconnect);
          req.off('close', onReqClose);
        }
      },
    };
  }

  static async pipeEventStream(
    webRes: globalThis.Response,
    res: Response,
    abortController: AbortController,
  ): Promise<void> {
    res.status(webRes.status);
    BetterAuthResponseWriter.applyHeaders(webRes, res);
    if (typeof res.flushHeaders === 'function') {
      res.flushHeaders();
    }

    const body = webRes.body;
    if (!body) {
      res.end();
      return;
    }

    const nodeStream = Readable.fromWeb(body as unknown as NodeReadableStream<Uint8Array>);
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (err?: unknown) => {
        if (settled) return;
        settled = true;
        if (typeof res.off === 'function') {
          res.off('close', onResClose);
          res.off('finish', onResFinish);
          res.off('error', onResError);
        }
        if (err) reject(err);
        else resolve();
      };

      const onResClose = () => {
        if (!res.writableEnded) {
          abortController.abort();
          nodeStream.destroy();
        }
        finish();
      };
      const onResFinish = () => finish();
      const onResError = (err: Error) => {
        abortController.abort();
        nodeStream.destroy();
        finish(abortController.signal.aborted ? undefined : err);
      };

      nodeStream.once('error', (err) => {
        if (abortController.signal.aborted || res.writableEnded || res.destroyed) {
          finish();
          return;
        }
        if (!res.writableEnded) {
          res.end();
        }
        finish(err);
      });

      if (typeof res.once === 'function') {
        res.once('close', onResClose);
        res.once('finish', onResFinish);
        res.once('error', onResError);
      }

      nodeStream.pipe(res);
    });
  }
}
