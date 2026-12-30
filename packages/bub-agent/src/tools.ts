import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Type } from '@mariozechner/pi-ai';
import type { AgentTool, AgentToolUpdateCallback } from '@mariozechner/pi-agent-core';
import type { PiPermissionMode } from './config.js';
import { applyFuzzyEdit } from './edit-match.js';
import { detectImageMimeFromBuffer, MAX_IMAGE_FILE_BYTES } from './image-loader.js';
import { physicalPath, stopProcessGroup } from './local-process.js';
import { isMediaQuery } from './media-queries.js';
import type { PiToolAgentProfile } from './profiles.js';
import {
  createToolSecurityPolicy,
  detectForbiddenKeychainCommand,
  detectHighRiskShellCommand,
  detectSensitivePath,
  ensureShellSpillDir,
  isWithinDir,
  resolveInputPath,
  resolveReadablePath,
  resolveWritablePath,
  STRIPPED_SECRET_ENV_KEYS,
  type ToolSecurityPolicy,
} from './security-policy.js';
import type { AgentFiles, AgentTurnHost } from './types.js';

export { detectForbiddenKeychainCommand, detectHighRiskShellCommand };

const MAX_TOOL_OUTPUT_CHARS = 32_768;
const MAX_READ_FILE_BYTES = 5 * 1024 * 1024;
const MAX_GREP_FILE_BYTES = 1024 * 1024;
const MAX_LIST_ENTRIES = 200;
const DEFAULT_SHELL_TIMEOUT_MS = 60_000;
const MAX_SHELL_TIMEOUT_MS = 300_000;
const TOOL_STREAM_UPDATE_INTERVAL_MS = 400;

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  '.next',
  'dist',
  'target',
  '.turbo',
  '.cache',
  '__pycache__',
]);

export function buildSanitizedShellEnv(
  baseEnv: NodeJS.ProcessEnv,
  outputDir: string,
  inputs: string[],
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (key === 'BUBAI_TURN_CONTEXT_FILE' || STRIPPED_SECRET_ENV_KEYS.has(key)) continue;
    env[key] = value;
  }
  env.BUBAI_OUTPUT_DIR = outputDir;
  env.BUBAI_INPUT_FILES = JSON.stringify(inputs);
  return env;
}

function truncateText(text: string, maxChars = MAX_TOOL_OUTPUT_CHARS): string {
  if (text.length <= maxChars) return text;
  const omitted = text.length - maxChars;
  return `${text.slice(0, maxChars)}\n...[truncated ${omitted} chars]`;
}

function atomicWriteFile(targetPath: string, content: string): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(targetPath)}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`,
  );
  try {
    fs.writeFileSync(tmpPath, content, 'utf8');
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      /* ignore cleanup errors */
    }
    throw err;
  }
}

function isBinaryBuffer(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, 512);
  for (let i = 0; i < sampleLen; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

async function executeAllowedCli(
  bin: string,
  args: string[],
  cwd: string,
  output: string,
  inputs: string[],
  signal: AbortSignal,
  onUpdate?: AgentToolUpdateCallback<any>,
) {
  signal.throwIfAborted();
  const env: NodeJS.ProcessEnv = {};
  for (const key of [
    'HOME',
    'PATH',
    'LANG',
    'TMPDIR',
    'SystemRoot',
    'USERPROFILE',
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'ALL_PROXY',
    'NO_PROXY',
    'http_proxy',
    'https_proxy',
    'all_proxy',
    'no_proxy',
    'SSL_CERT_FILE',
    'SSL_CERT_DIR',
    'NODE_EXTRA_CA_CERTS',
    'REQUESTS_CA_BUNDLE',
    'CURL_CA_BUNDLE',
    'XDG_CONFIG_HOME',
    'XDG_DATA_HOME',
    'XDG_CACHE_HOME',
    'XDG_STATE_HOME',
    'XDG_RUNTIME_DIR',
  ]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  env.BUBAI_OUTPUT_DIR = output;
  env.BUBAI_INPUT_FILES = JSON.stringify(inputs);
  const child = spawn(bin, args, {
    cwd,
    env,
    detached: process.platform !== 'win32',
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  let lastUpdateAt = 0;
  function drain(chunk: Buffer) {
    log = (log + chunk.toString()).slice(-MAX_TOOL_OUTPUT_CHARS);
    if (onUpdate) {
      const now = Date.now();
      if (now - lastUpdateAt >= TOOL_STREAM_UPDATE_INTERVAL_MS) {
        lastUpdateAt = now;
        onUpdate({
          content: [{ type: 'text', text: log.slice(-1_024) }],
          details: { streaming: true },
        });
      }
    }
  }
  child.stdout.on('data', drain);
  child.stderr.on('data', drain);
  let stopping: Promise<void> | undefined;
  const terminate = () => {
    if (child.pid) stopping ??= stopProcessGroup(child.pid);
  };
  signal.addEventListener('abort', terminate, { once: true });
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    signal.throwIfAborted();
    if (code !== 0) throw new Error('CLI exited ' + code + ': ' + log);
    return log;
  } finally {
    signal.removeEventListener('abort', terminate);
    await stopping;
  }
}

interface ShellExecOutcome {
  text: string;
  tempFilePath?: string;
  totalChars: number;
  truncated: boolean;
}

async function executeShellCommand(
  command: string,
  cwd: string,
  outputDir: string,
  inputs: string[],
  timeoutMs: number,
  parentSignal: AbortSignal,
  shellTempDir: string,
  onUpdate?: AgentToolUpdateCallback<any>,
): Promise<ShellExecOutcome> {
  parentSignal.throwIfAborted();
  const effectiveTimeout = Math.min(
    Math.max(1_000, Math.floor(timeoutMs || DEFAULT_SHELL_TIMEOUT_MS)),
    MAX_SHELL_TIMEOUT_MS,
  );
  const cmdSignal = AbortSignal.any([parentSignal, AbortSignal.timeout(effectiveTimeout)]);
  const env = buildSanitizedShellEnv(process.env, outputDir, inputs);
  const shellBin = process.platform === 'win32' ? process.env.ComSpec || 'cmd.exe' : '/bin/sh';
  const shellArgs = process.platform === 'win32' ? ['/d', '/s', '/c', command] : ['-c', command];

  const child = spawn(shellBin, shellArgs, {
    cwd,
    env,
    detached: process.platform !== 'win32',
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let tailBuffer = '';
  let totalChars = 0;
  let truncated = false;
  let spillPath: string | undefined;
  let spillFd: number | undefined;
  let lastUpdateAt = 0;

  const ensureSpillFile = () => {
    if (spillFd !== undefined) return;
    const resolvedDir = ensureShellSpillDir(shellTempDir);
    spillPath = path.join(resolvedDir, `shell-${randomUUID().slice(0, 12)}.log`);
    spillFd = fs.openSync(spillPath, 'w', 0o600);
    if (tailBuffer.length > 0) {
      fs.writeSync(spillFd, tailBuffer, undefined, 'utf8');
    }
  };

  const appendChunk = (chunk: Buffer) => {
    const text = chunk.toString('utf8');
    totalChars += text.length;
    if (!truncated && tailBuffer.length + text.length > MAX_TOOL_OUTPUT_CHARS) {
      truncated = true;
      try {
        ensureSpillFile();
      } catch {
        // If spilling fails (e.g. disk full), still keep rolling tail in memory.
      }
    }
    if (spillFd !== undefined) {
      try {
        fs.writeSync(spillFd, text, undefined, 'utf8');
      } catch {
        // Ignore write error and continue collecting tail preview.
      }
    }
    tailBuffer = (tailBuffer + text).slice(-MAX_TOOL_OUTPUT_CHARS);
    if (onUpdate) {
      const now = Date.now();
      if (now - lastUpdateAt >= TOOL_STREAM_UPDATE_INTERVAL_MS) {
        lastUpdateAt = now;
        onUpdate({
          content: [{ type: 'text', text: tailBuffer.slice(-1_024) }],
          details: { streaming: true, totalChars, truncated },
        });
      }
    }
  };

  child.stdout.on('data', appendChunk);
  child.stderr.on('data', appendChunk);

  let stopping: Promise<void> | undefined;
  const terminate = () => {
    if (child.pid) stopping ??= stopProcessGroup(child.pid);
  };
  cmdSignal.addEventListener('abort', terminate, { once: true });

  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    if (spillFd !== undefined) {
      try {
        fs.closeSync(spillFd);
      } catch {
        /* ignore */
      }
      spillFd = undefined;
    }
    cmdSignal.throwIfAborted();
    const formatted = truncated
      ? spillPath
        ? `...[truncated to last ${MAX_TOOL_OUTPUT_CHARS} of ${totalChars} chars; full output saved to temp file: ${spillPath} — use read_file with startLine/endLine to inspect earlier lines]\n${tailBuffer}`
        : `...[truncated to last ${MAX_TOOL_OUTPUT_CHARS} of ${totalChars} chars]\n${tailBuffer}`
      : tailBuffer;
    if (code !== 0) {
      throw new Error(`Command exited with code ${code}:\n${formatted}`);
    }
    return {
      text: formatted || '(no output)',
      tempFilePath: spillPath,
      totalChars,
      truncated,
    };
  } finally {
    if (spillFd !== undefined) {
      try {
        fs.closeSync(spillFd);
      } catch {
        /* ignore */
      }
      spillFd = undefined;
    }
    cmdSignal.removeEventListener('abort', terminate);
    await stopping;
  }
}

export interface PiToolsOptions {
  policy?: ToolSecurityPolicy;
  shellTempDir?: string;
}

export function piTools(
  profile: PiToolAgentProfile,
  files: AgentFiles,
  cwd: string,
  signal: AbortSignal,
  host: AgentTurnHost,
  options?: PiToolsOptions,
): AgentTool<any>[] {
  const workspaceRoot = physicalPath(cwd);
  const outputRoot = files.output ? physicalPath(files.output) : null;
  const permissionMode: PiPermissionMode = profile.permissionMode ?? 'workspace-write';
  const shellTempDir = ensureShellSpillDir(options?.shellTempDir);
  const policy =
    options?.policy ??
    createToolSecurityPolicy({
      workspaceRoot,
      outputRoot,
      permissionMode,
      allowedBins: profile.allowedBins,
      inputFiles: files.inputs,
      tempOutputDir: shellTempDir,
    });

  const result = (text: string, details: Record<string, unknown> = {}) => ({
    content: [{ type: 'text' as const, text }],
    details,
  });
  const tool = <S extends ReturnType<typeof Type.Object>>(definition: AgentTool<S>) => definition;

  const tools: AgentTool<any>[] = [];

  if (profile.enableLocalTools) {
    tools.push(
      tool({
        name: 'read_file',
        label: 'Read file',
        description:
          'Read a UTF-8 text file or image (PNG/JPEG/WebP/GIF) within allowed workspace/output/input paths. Optionally specify 1-based startLine and endLine for text files.',
        parameters: Type.Object({
          path: Type.String(),
          startLine: Type.Optional(Type.Number()),
          endLine: Type.Optional(Type.Number()),
        }),
        async execute(_, params) {
          signal.throwIfAborted();
          const resolved = resolveReadablePath(params.path, policy, 'read_file');
          const stat = fs.statSync(resolved);
          if (!stat.isFile()) throw new Error(`Not a file: ${params.path}`);

          // Peek header bytes to detect supported image files (up to 20 MiB)
          const headerLen = Math.min(stat.size, 32);
          const headerBuf = Buffer.alloc(headerLen);
          if (headerLen > 0) {
            const fd = fs.openSync(resolved, 'r');
            try {
              fs.readSync(fd, headerBuf, 0, headerLen, 0);
            } finally {
              fs.closeSync(fd);
            }
          }
          const detectedImageMime = detectImageMimeFromBuffer(headerBuf, resolved);
          if (detectedImageMime) {
            if (stat.size > MAX_IMAGE_FILE_BYTES) {
              throw new Error(
                `Image exceeds 20 MiB read limit (${stat.size} bytes): ${params.path}`,
              );
            }
            const imgBuf = fs.readFileSync(resolved);
            return {
              content: [
                {
                  type: 'text' as const,
                  text: `Read image file [${detectedImageMime}, ${imgBuf.length} bytes]: ${params.path}`,
                },
                {
                  type: 'image' as const,
                  data: imgBuf.toString('base64'),
                  mimeType: detectedImageMime,
                },
              ],
              details: { mimeType: detectedImageMime, bytes: imgBuf.length },
            };
          }

          if (stat.size > MAX_READ_FILE_BYTES) {
            throw new Error(`File exceeds 5 MiB read limit (${stat.size} bytes): ${params.path}`);
          }
          const rawBuf = fs.readFileSync(resolved);
          if (isBinaryBuffer(rawBuf)) {
            throw new Error(`Cannot read binary file as UTF-8 text: ${params.path}`);
          }
          const lines = rawBuf.toString('utf8').split(/\r?\n/);
          const start =
            typeof params.startLine === 'number' && Number.isFinite(params.startLine)
              ? Math.max(1, Math.floor(params.startLine))
              : 1;
          const end =
            typeof params.endLine === 'number' && Number.isFinite(params.endLine)
              ? Math.min(lines.length, Math.max(start, Math.floor(params.endLine)))
              : lines.length;
          const slice = lines.slice(start - 1, end);
          const numbered = slice.map((line, idx) => `${start + idx}: ${line}`).join('\n');
          return result(truncateText(numbered || '(empty file)'));
        },
      }),
      tool({
        name: 'list_dir',
        label: 'List directory',
        description:
          'List files and directories under a path (defaults to working directory), skipping .git, node_modules, and restricted paths.',
        parameters: Type.Object({
          path: Type.Optional(Type.String()),
          maxDepth: Type.Optional(Type.Number()),
        }),
        async execute(_, params) {
          signal.throwIfAborted();
          const targetDir = params.path
            ? resolveReadablePath(params.path, policy, 'list_dir')
            : resolveReadablePath('.', policy, 'list_dir');
          if (!fs.statSync(targetDir).isDirectory()) {
            throw new Error(`Not a directory: ${params.path ?? '.'}`);
          }
          const maxDepth =
            typeof params.maxDepth === 'number' && Number.isFinite(params.maxDepth)
              ? Math.min(Math.max(1, Math.floor(params.maxDepth)), 4)
              : 2;
          const entries: string[] = [];
          let truncated = false;

          const walk = (dir: string, depth: number) => {
            if (depth > maxDepth || truncated) return;
            const items = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
              a.name.localeCompare(b.name),
            );
            for (const entry of items) {
              if (IGNORED_DIRS.has(entry.name)) continue;
              if (entries.length >= MAX_LIST_ENTRIES) {
                truncated = true;
                return;
              }
              const full = path.join(dir, entry.name);
              if (detectSensitivePath(full)) continue;
              const rel = path.relative(targetDir, full) || entry.name;
              entries.push(entry.isDirectory() ? `${rel}/` : rel);
              if (entry.isDirectory() && !entry.isSymbolicLink() && depth < maxDepth) {
                walk(full, depth + 1);
              }
            }
          };

          walk(targetDir, 1);
          const output = entries.length ? entries.join('\n') : '(empty directory)';
          return result(
            truncateText(
              truncated ? `${output}\n...[truncated at ${MAX_LIST_ENTRIES} entries]` : output,
            ),
          );
        },
      }),
      tool({
        name: 'grep_search',
        label: 'Search files',
        description:
          'Search text or regex pattern across files in an allowed directory, skipping binary files, .git/node_modules, and restricted paths.',
        parameters: Type.Object({
          pattern: Type.String(),
          path: Type.Optional(Type.String()),
          regex: Type.Optional(Type.Boolean()),
          caseSensitive: Type.Optional(Type.Boolean()),
          maxResults: Type.Optional(Type.Number()),
        }),
        async execute(_, params) {
          signal.throwIfAborted();
          const needle = params.pattern;
          if (!needle) throw new Error('Search pattern must not be empty');
          const searchRoot = params.path
            ? resolveReadablePath(params.path, policy, 'grep_search')
            : resolveReadablePath('.', policy, 'grep_search');
          const maxResults =
            typeof params.maxResults === 'number' && Number.isFinite(params.maxResults)
              ? Math.min(Math.max(1, Math.floor(params.maxResults)), 100)
              : 50;
          const caseSensitive = params.caseSensitive === true;
          const matcher = params.regex
            ? new RegExp(needle, caseSensitive ? '' : 'i')
            : null;
          const lowerNeedle = caseSensitive ? needle : needle.toLowerCase();

          const matches: string[] = [];
          let hitCap = false;

          const scanFile = (filePath: string) => {
            if (hitCap) return;
            if (detectSensitivePath(filePath)) return;
            let stat: fs.Stats;
            try {
              stat = fs.statSync(filePath);
            } catch {
              return;
            }
            if (!stat.isFile() || stat.size > MAX_GREP_FILE_BYTES) return;
            const buf = fs.readFileSync(filePath);
            if (isBinaryBuffer(buf)) return;
            const rel = path.relative(searchRoot, filePath) || path.basename(filePath);
            const lines = buf.toString('utf8').split(/\r?\n/);
            for (let idx = 0; idx < lines.length; idx += 1) {
              const line = lines[idx]!;
              const matched = matcher
                ? matcher.test(line)
                : (caseSensitive ? line : line.toLowerCase()).includes(lowerNeedle);
              if (matched) {
                matches.push(`${rel}:${idx + 1}: ${line.slice(0, 300)}`);
                if (matches.length >= maxResults) {
                  hitCap = true;
                  return;
                }
              }
            }
          };

          const walk = (dir: string) => {
            if (hitCap) return;
            if (detectSensitivePath(dir)) return;
            const stat = fs.statSync(dir);
            if (stat.isFile()) {
              scanFile(dir);
              return;
            }
            for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
              if (hitCap) return;
              if (entry.isSymbolicLink()) continue;
              if (IGNORED_DIRS.has(entry.name)) continue;
              const full = path.join(dir, entry.name);
              if (detectSensitivePath(full)) continue;
              if (entry.isDirectory()) walk(full);
              else if (entry.isFile()) scanFile(full);
            }
          };

          walk(searchRoot);
          if (matches.length === 0) return result('No matches found.');
          return result(
            truncateText(
              hitCap
                ? `${matches.join('\n')}\n...[capped at ${maxResults} matches]`
                : matches.join('\n'),
            ),
          );
        },
      }),
      tool({
        name: 'write_file',
        label: 'Write file',
        description:
          'Atomically create or overwrite a UTF-8 text file. Respects workspace permission mode.',
        parameters: Type.Object({
          path: Type.String(),
          content: Type.String(),
        }),
        async execute(_, params) {
          signal.throwIfAborted();
          const resolved = resolveWritablePath(params.path, policy, 'write_file');
          atomicWriteFile(resolved, params.content);
          return result(`Wrote ${Buffer.byteLength(params.content, 'utf8')} bytes to ${params.path}`);
        },
      }),
      tool({
        name: 'edit_file',
        label: 'Edit file',
        description:
          'Replace a text snippet inside an existing UTF-8 file (exact match first, with CRLF/trailing-whitespace/smart-quote fuzzy normalization fallback). Respects workspace permission mode.',
        parameters: Type.Object({
          path: Type.String(),
          oldText: Type.String(),
          newText: Type.String(),
          replaceAll: Type.Optional(Type.Boolean()),
        }),
        async execute(_, params) {
          signal.throwIfAborted();
          const resolved = resolveWritablePath(params.path, policy, 'edit_file');
          const current = fs.readFileSync(resolved, 'utf8');
          const edited = applyFuzzyEdit({
            filePath: params.path,
            currentContent: current,
            oldText: params.oldText,
            newText: params.newText,
            replaceAll: params.replaceAll,
          });
          atomicWriteFile(resolved, edited.updatedContent);
          const modeLabel = edited.matchKind === 'fuzzy' ? ', fuzzy match' : '';
          return result(
            `Updated ${params.path} (${edited.replacements} replacement${edited.replacements > 1 ? 's' : ''}${modeLabel})\n${edited.diff}`,
            { matchKind: edited.matchKind, replacements: edited.replacements },
          );
        },
      }),
      tool({
        name: 'shell_exec',
        label: 'Run shell',
        description:
          'Execute a local shell command in the working directory (tail preview capped at 32KB with full output saved to a readable temp file when exceeded). Disabled in read-only mode.',
        parameters: Type.Object({
          command: Type.String(),
          cwd: Type.Optional(Type.String()),
          timeoutMs: Type.Optional(Type.Number()),
        }),
        async execute(_, params, toolSignal, onUpdate) {
          const effectiveSignal = toolSignal ? AbortSignal.any([signal, toolSignal]) : signal;
          effectiveSignal.throwIfAborted();
          if (permissionMode === 'read-only') {
            throw new Error('shell_exec is disabled in read-only permission mode');
          }
          const command = params.command.trim();
          if (!command) throw new Error('Command must not be empty');

          const keychainBlock = detectForbiddenKeychainCommand(command);
          if (keychainBlock) {
            throw new Error(keychainBlock);
          }

          let execCwd = workspaceRoot;
          if (params.cwd) {
            const candidateCwd = resolveInputPath(params.cwd, workspaceRoot);
            const sensitiveCwd = detectSensitivePath(candidateCwd);
            if (sensitiveCwd) {
              throw new Error(`shell_exec cwd denied: ${sensitiveCwd}`);
            }
            if (!fs.statSync(candidateCwd).isDirectory()) {
              throw new Error(`shell_exec cwd is not a directory: ${params.cwd}`);
            }
            if (permissionMode === 'workspace-write' && !isWithinDir(candidateCwd, workspaceRoot)) {
              throw new Error(
                `shell_exec cwd "${params.cwd}" resolves outside workspace directory`,
              );
            }
            execCwd = candidateCwd;
          }

          if (permissionMode === 'workspace-write') {
            const riskReason = detectHighRiskShellCommand(command);
            if (riskReason) {
              if (!host.askUser) {
                throw new Error(
                  `High-risk command blocked in workspace-write mode (${riskReason})`,
                );
              }
              const answer = await host.askUser(
                {
                  question: `高危命令确认（${riskReason}）：允许执行 \`${command.slice(0, 200)}\` 吗？`,
                  options: ['允许', '拒绝'],
                },
                effectiveSignal,
              );
              if (answer[0]?.[0] !== '允许') {
                throw new Error(`User declined high-risk command (${riskReason})`);
              }
            }
          }

          const outcome = await executeShellCommand(
            command,
            execCwd,
            files.output,
            files.inputs,
            params.timeoutMs ?? DEFAULT_SHELL_TIMEOUT_MS,
            effectiveSignal,
            shellTempDir,
            onUpdate,
          );
          return result(outcome.text, {
            ...(outcome.tempFilePath ? { tempFilePath: outcome.tempFilePath } : {}),
            totalChars: outcome.totalChars,
            truncated: outcome.truncated,
          });
        },
      }),
    );
  }

  // Expose cli_exec for configured external binary profiles (and legacy non-local-tool callers).
  if (!profile.enableLocalTools || profile.allowedBins.length > 0) {
    tools.push(
      tool({
        name: 'cli_exec',
        label: 'Run CLI',
        description: 'Run the configured executable. Write output files in BUBAI_OUTPUT_DIR.',
        parameters: Type.Object({
          bin: Type.String(),
          args: Type.Array(Type.String()),
        }),
        async execute(_, { bin, args }, toolSignal, onUpdate) {
          const effectiveSignal = toolSignal ? AbortSignal.any([signal, toolSignal]) : signal;
          if (permissionMode === 'read-only') {
            throw new Error('cli_exec is disabled in read-only permission mode');
          }
          const executable = profile.allowedBins.find((p) => p === bin || path.basename(p) === bin);
          if (!executable) throw new Error('Executable is not allowed by this profile');
          if (['dreamina', 'libtv'].includes(profile.id) && !isMediaQuery(profile.id, args)) {
            if (!host.askUser) throw new Error('This media operation requires user approval');
            const answer = await host.askUser(
              {
                question: '允许执行 ' + bin + ' ' + JSON.stringify(args) + '？此操作可能消耗积分。',
                options: ['允许', '取消'],
              },
              effectiveSignal,
            );
            if (answer[0]?.[0] !== '允许') throw new Error('User declined this operation');
          }
          return result(
            await executeAllowedCli(
              executable,
              args,
              workspaceRoot,
              files.output,
              files.inputs,
              effectiveSignal,
              onUpdate,
            ),
          );
        },
      }),
    );
  }

  tools.push(
    tool({
      name: 'artifact_emit',
      label: 'Attach file',
      description: 'Attach a file from this turn output directory.',
      parameters: Type.Object({
        path: Type.String(),
        name: Type.Optional(Type.String()),
        mimeType: Type.Optional(Type.String()),
      }),
      async execute(_, params) {
        const artifact = {
          path: String(params.path),
          name: params.name,
          mimeType: params.mimeType,
        };
        if (!host.emitArtifact) throw new Error('Artifact delivery is unavailable');
        await host.emitArtifact(artifact, signal);
        return result('Registered');
      },
    }),
    tool({
      name: 'send_notice',
      label: 'Send update',
      description: 'Send an update to the current conversation.',
      parameters: Type.Object({ text: Type.String() }),
      async execute(_, { text }) {
        if (!host.sendNotice) throw new Error('Notices are unavailable');
        await host.sendNotice(text, signal);
        return result('Sent');
      },
    }),
    tool({
      name: 'ask_user',
      label: 'Ask user',
      description: 'Ask a multiple choice question and await the answer.',
      parameters: Type.Object({
        question: Type.String(),
        options: Type.Array(Type.String(), { minItems: 2, maxItems: 8 }),
      }),
      async execute(_, { question, options }) {
        if (!host.askUser) throw new Error('User interaction is unavailable');
        return result(JSON.stringify(await host.askUser({ question, options }, signal)));
      },
    }),
  );

  return tools;
}
