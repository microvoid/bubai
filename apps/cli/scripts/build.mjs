#!/usr/bin/env node
import { build } from 'esbuild';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cliRoot = path.resolve(__dirname, '..');

function resolveBuildDefine(envName) {
  return JSON.stringify(process.env[envName]?.trim() || '');
}

await build({
  entryPoints: [path.join(cliRoot, 'src/index.ts')],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  outfile: path.join(cliRoot, 'dist/main.js'),
  banner: {
    js: "import { createRequire as __bubRequire } from 'node:module'; const require = __bubRequire(import.meta.url);",
  },
  define: {
    __BUBAI_TELEMETRY_POSTHOG_KEY__: resolveBuildDefine('BUBAI_TELEMETRY_POSTHOG_KEY'),
    __BUBAI_TELEMETRY_ENDPOINT__: resolveBuildDefine('BUBAI_TELEMETRY_ENDPOINT'),
    __BUBAI_TELEMETRY_DIAGNOSTICS_TOKEN__: resolveBuildDefine('BUBAI_TELEMETRY_DIAGNOSTICS_TOKEN'),
  },
});
