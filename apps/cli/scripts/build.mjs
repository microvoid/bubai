#!/usr/bin/env node
import { build } from 'esbuild';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cliRoot = path.resolve(__dirname, '..');

function resolveBuildDefine(envName) {
  return JSON.stringify(process.env[envName]?.trim() || '');
}

function resolveOutfile(argv) {
  let outfile = path.join(cliRoot, 'dist/main.js');
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--outfile') {
      const next = argv[i + 1];
      if (!next || next.startsWith('-')) {
        throw new Error('Missing path after --outfile');
      }
      outfile = path.resolve(next);
      i += 1;
    } else if (arg.startsWith('--outfile=')) {
      const value = arg.slice('--outfile='.length).trim();
      if (!value) {
        throw new Error('Empty path in --outfile=');
      }
      outfile = path.resolve(value);
    }
  }
  return outfile;
}

await build({
  entryPoints: [path.join(cliRoot, 'src/index.ts')],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  outfile: resolveOutfile(process.argv.slice(2)),
  banner: {
    js: "import { createRequire as __bubRequire } from 'node:module'; const require = __bubRequire(import.meta.url);",
  },
  define: {
    __BUBAI_TELEMETRY_POSTHOG_KEY__: resolveBuildDefine('BUBAI_TELEMETRY_POSTHOG_KEY'),
    __BUBAI_TELEMETRY_ENDPOINT__: resolveBuildDefine('BUBAI_TELEMETRY_ENDPOINT'),
    __BUBAI_TELEMETRY_DIAGNOSTICS_TOKEN__: resolveBuildDefine('BUBAI_TELEMETRY_DIAGNOSTICS_TOKEN'),
  },
});
