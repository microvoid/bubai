import { readFileSync } from 'node:fs';

interface TurnContextFileData {
  postToken?: unknown;
  initialPostToken?: unknown;
  ipcSocket?: unknown;
}

function decodeTokenBotIdUnsafe(token: string): string | undefined {
  const dot = token.indexOf('.');
  if (dot <= 0) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(token.slice(0, dot), 'base64url').toString('utf8')) as {
      botId?: unknown;
    };
    return typeof parsed.botId === 'string' && parsed.botId.trim() ? parsed.botId.trim() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Resolve the effective `BUBAI_POST_TOKEN` for CLI turn subcommands (`bub chat`,
 * `bub schedule`, `bub im`, `bub agent delegate`, `bub static expose`).
 *
 * Inside long-lived persistent sessions (`antigravity` ACP, `codex-app`, `pi` RPC,
 * `claude` stream-json), `process.env.BUBAI_POST_TOKEN` stays frozen at Turn 1 while
 * `BUBAI_TURN_CONTEXT_FILE` is updated before every turn with the fresh token.
 *
 * However, if a child process or test explicitly opts out (`BUBAI_POST_TOKEN=""`),
 * targets a different `BUBAI_IPC_SOCKET`, or explicitly overrides `BUBAI_POST_TOKEN`
 * to a different token, we respect the explicit environment instead of letting an
 * inherited outer session's `BUBAI_TURN_CONTEXT_FILE` hijack the call.
 */
export function resolveTurnPostToken(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const hasEnvTokenKey = Object.prototype.hasOwnProperty.call(env, 'BUBAI_POST_TOKEN');
  const rawEnvToken = env.BUBAI_POST_TOKEN;
  if (hasEnvTokenKey && rawEnvToken !== undefined && rawEnvToken.trim() === '') {
    return undefined;
  }

  const envToken = rawEnvToken?.trim() || undefined;
  const envSocket = env.BUBAI_IPC_SOCKET?.trim() || undefined;
  const ctxFile = env.BUBAI_TURN_CONTEXT_FILE?.trim();

  if (ctxFile) {
    try {
      const parsed = JSON.parse(readFileSync(ctxFile, 'utf8')) as TurnContextFileData;
      const fileToken =
        typeof parsed.postToken === 'string' && parsed.postToken.trim()
          ? parsed.postToken.trim()
          : undefined;
      const fileInitialToken =
        typeof parsed.initialPostToken === 'string' && parsed.initialPostToken.trim()
          ? parsed.initialPostToken.trim()
          : undefined;
      const fileSocket =
        typeof parsed.ipcSocket === 'string' && parsed.ipcSocket.trim()
          ? parsed.ipcSocket.trim()
          : undefined;

      if (fileToken) {
        const socketMismatch = Boolean(envSocket && fileSocket && envSocket !== fileSocket);
        const tokenOverridden = Boolean(
          envToken &&
            fileInitialToken &&
            envToken !== fileInitialToken &&
            envToken !== fileToken,
        );
        // Back-compat safeguard for legacy context files written before `initialPostToken`/`ipcSocket`:
        // if the caller explicitly passed a token belonging to a different bot (or a malformed/tampered token),
        // never clobber it with the ambient outer session token.
        let legacyMismatch = false;
        if (!fileInitialToken && !fileSocket && envToken && envToken !== fileToken) {
          const fileBotId = decodeTokenBotIdUnsafe(fileToken);
          const envBotId = decodeTokenBotIdUnsafe(envToken);
          if (fileBotId && (!envBotId || envBotId !== fileBotId)) {
            legacyMismatch = true;
          }
        }
        if (!socketMismatch && !tokenOverridden && !legacyMismatch) {
          return fileToken;
        }
      }
    } catch {
      // Fall back to static process.env token if context file is unavailable or malformed.
    }
  }

  return envToken;
}
