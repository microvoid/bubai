import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const rawCdnBase = process.env.VITE_CDN_BASE?.trim();
const base = rawCdnBase ? (rawCdnBase.endsWith('/') ? rawCdnBase : `${rawCdnBase}/`) : '/';

function resolveCdnOrigin(rawBase: string | undefined): string | null {
  if (!rawBase) return null;
  try {
    const parsed = new URL(rawBase);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.origin;
    }
  } catch {
    // Ignore non-URL relative bases
  }
  return null;
}

const cdnOrigin = resolveCdnOrigin(rawCdnBase);

function cdnPreconnectPlugin(): Plugin {
  return {
    name: 'bubai-cdn-preconnect',
    transformIndexHtml() {
      if (!cdnOrigin) return [];
      return [
        {
          tag: 'link',
          attrs: { rel: 'preconnect', href: cdnOrigin, crossorigin: '' },
          injectTo: 'head-prepend',
        },
        {
          tag: 'link',
          attrs: { rel: 'dns-prefetch', href: cdnOrigin },
          injectTo: 'head-prepend',
        },
      ];
    },
  };
}

function extractNodeModulePackage(id: string): string | null {
  const normalized = id.replace(/\\/g, '/');
  const marker = '/node_modules/';
  const idx = normalized.lastIndexOf(marker);
  if (idx === -1) return null;
  const rest = normalized.slice(idx + marker.length);
  const parts = rest.split('/');
  if (!parts[0]) return null;
  if (parts[0].startsWith('@') && parts[1]) {
    return `${parts[0]}/${parts[1]}`;
  }
  return parts[0];
}

function resolveManualChunk(id: string): string | undefined {
  const pkg = extractNodeModulePackage(id);
  if (!pkg) {
    return undefined;
  }

  // Keep lazy-only heavyweight dependencies in their own dynamic chunks.
  if (
    pkg === 'emoji-mart' ||
    pkg.startsWith('@emoji-mart/') ||
    pkg === 'shiki' ||
    pkg.startsWith('@shikijs/') ||
    pkg === 'oniguruma-to-es' ||
    pkg.startsWith('@sentry/') ||
    pkg.startsWith('@sentry-internal/') ||
    pkg === 'posthog-js'
  ) {
    return undefined;
  }

  if (pkg === 'react' || pkg === 'react-dom' || pkg === 'scheduler') {
    return 'react-vendor';
  }

  if (pkg.startsWith('@base-ui/') || pkg.startsWith('@floating-ui/')) {
    return 'base-ui';
  }

  if (
    pkg.startsWith('prosemirror-') ||
    pkg === 'orderedmap' ||
    pkg === 'w3c-keyname' ||
    pkg === 'rope-sequence' ||
    pkg === 'crelt'
  ) {
    return 'prosemirror';
  }

  if (
    pkg === 'react-markdown' ||
    pkg.startsWith('remark-') ||
    pkg.startsWith('rehype-') ||
    pkg === 'unified' ||
    pkg.startsWith('mdast-') ||
    pkg.startsWith('hast-') ||
    pkg.startsWith('micromark') ||
    pkg.startsWith('unist-') ||
    pkg === 'vfile' ||
    pkg.startsWith('vfile-') ||
    pkg === 'property-information' ||
    pkg === 'comma-separated-tokens' ||
    pkg === 'space-separated-tokens' ||
    pkg === 'html-url-attributes' ||
    pkg === 'decode-named-character-reference' ||
    pkg.startsWith('character-entities') ||
    pkg === 'markdown-table'
  ) {
    return 'markdown';
  }

  if (
    pkg === 'motion' ||
    pkg === 'motion-dom' ||
    pkg === 'motion-utils' ||
    pkg === 'framer-motion'
  ) {
    return 'motion';
  }

  if (
    pkg === 'i18next' ||
    pkg === 'react-i18next' ||
    pkg === 'i18next-icu' ||
    pkg === 'intl-messageformat' ||
    pkg.startsWith('@formatjs/')
  ) {
    return 'i18n-vendor';
  }

  return undefined;
}

export default defineConfig({
  base,
  resolve: {
    alias: [
      // Route exact `@bubai/i18n` imports (including transitive imports from
      // `@bubai/chat-client`) to the lean browser lazy entry so only `en` client
      // namespaces ship eagerly and the `server` namespace + other 9 locales stay out.
      { find: /^@bubai\/i18n$/, replacement: '@bubai/i18n/browser' },
    ],
  },
  plugins: [react(), tailwindcss(), cdnPreconnectPlugin()],
  build: {
    sourcemap: 'hidden',
    rollupOptions: {
      output: {
        manualChunks: resolveManualChunk,
      },
    },
  },
  server: {
    port: 5173,
    host: true,
  },
});
