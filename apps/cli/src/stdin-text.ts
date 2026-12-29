import type { Readable } from 'node:stream';

export async function readStdinText(stream: Readable = process.stdin): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export interface ResolveFlagOrStdinTextOptions {
  rawFlag: string | boolean | undefined;
  flagName: string;
  useStdinFlag?: boolean;
  allowImplicitStdin?: boolean;
  isTTY?: boolean;
  readStdin?: () => Promise<string>;
}

/**
 * Resolves CLI text/prompt/summary flags consistently across subcommands:
 * - Rejects bare `--flag` with no value (parsed as boolean `true`).
 * - Reads stdin when `--flag -` or `--stdin` is passed, failing loud if stdin is empty
 *   so a forgotten heredoc never posts a literal "-" or empty caption.
 * - Optionally falls back to piped stdin when `--flag` is omitted and stdin is non-TTY.
 */
export async function resolveFlagOrStdinText(
  options: ResolveFlagOrStdinTextOptions,
): Promise<{ text: string | undefined; fromStdin: boolean }> {
  const { rawFlag, flagName, useStdinFlag = false, allowImplicitStdin = false } = options;
  if (rawFlag === true) {
    throw new Error(`Missing value for ${flagName}. Pass text directly, "${flagName} -", or "--stdin".`);
  }
  const flagValue = typeof rawFlag === 'string' ? rawFlag : undefined;
  const requestedViaDash = flagValue === '-';
  const requestedExplicitStdin = useStdinFlag || requestedViaDash;
  const isTTY = options.isTTY ?? Boolean(process.stdin.isTTY);
  const shouldReadImplicit = allowImplicitStdin && flagValue === undefined && !isTTY;

  if (!requestedExplicitStdin && !shouldReadImplicit) {
    return { text: flagValue, fromStdin: false };
  }

  const stdinText = await (options.readStdin ?? (() => readStdinText()))();
  if (requestedExplicitStdin && !stdinText.trim()) {
    const via = requestedViaDash ? `${flagName} -` : '--stdin';
    throw new Error(`Expected non-empty text on stdin when using ${via}.`);
  }
  return { text: stdinText, fromStdin: true };
}
