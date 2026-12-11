import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'bun:test';
import { buzzAccentChoices, darkColorScheme, lightColorScheme } from '../../packages/design-tokens/src/index';

const ROOT = resolve(import.meta.dir, '../..');
const read = (rel: string) => readFileSync(resolve(ROOT, rel), 'utf8');

function relativeLuminance(hex: string): number {
  const clean = hex.replace('#', '');
  const expanded = clean.length === 3 ? clean.split('').map((c) => c + c).join('') : clean;
  const [r, g, b] = [0, 2, 4].map((i) => {
    const channel = parseInt(expanded.slice(i, i + 2), 16) / 255;
    return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(fg: string, bg: string): number {
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

describe('Full-stack static accessibility guards', () => {
  describe('Design Tokens WCAG AA contrast (>= 4.5:1)', () => {
    it('ensures all accent palettes meet 4.5:1 contrast in both Light and Dark modes', () => {
      for (const palette of buzzAccentChoices) {
        const lightRatio = contrastRatio(palette.onLight, palette.light);
        const darkRatio = contrastRatio(palette.onDark, palette.dark);
        assert.ok(
          lightRatio >= 4.5,
          `Accent "${palette.name}" light pair (${palette.onLight} on ${palette.light}) contrast is ${lightRatio.toFixed(2)}:1 (< 4.5:1)`,
        );
        assert.ok(
          darkRatio >= 4.5,
          `Accent "${palette.name}" dark pair (${palette.onDark} on ${palette.dark}) contrast is ${darkRatio.toFixed(2)}:1 (< 4.5:1)`,
        );
      }
    });

    it('ensures Light & Dark onSurfaceVariant text clears 4.5:1 on surfaceContainerHighest', () => {
      const lightRatio = contrastRatio(lightColorScheme.onSurfaceVariant, lightColorScheme.surfaceContainerHighest);
      const darkRatio = contrastRatio(darkColorScheme.onSurfaceVariant, darkColorScheme.surfaceContainerHighest);
      assert.ok(
        lightRatio >= 4.5,
        `lightColorScheme.onSurfaceVariant (${lightColorScheme.onSurfaceVariant}) on surfaceContainerHighest (${lightColorScheme.surfaceContainerHighest}) = ${lightRatio.toFixed(2)}:1 (< 4.5:1)`,
      );
      assert.ok(
        darkRatio >= 4.5,
        `darkColorScheme.onSurfaceVariant (${darkColorScheme.onSurfaceVariant}) on surfaceContainerHighest (${darkColorScheme.surfaceContainerHighest}) = ${darkRatio.toFixed(2)}:1 (< 4.5:1)`,
      );
    });
  });

  describe('Web / Desktop static a11y contracts', () => {
    it('ProseMirrorComposer exposes textbox/combobox role and aria-multiline', () => {
      const src = read('apps/web/src/features/messages/ProseMirrorComposer.tsx');
      assert.match(src, /role:\s*.*textbox/, 'ProseMirrorComposer must set role textbox/combobox');
      assert.match(src, /['"]aria-multiline['"]:\s*['"]true['"]/, 'ProseMirrorComposer must set aria-multiline="true"');
    });

    it('ProseMirrorComposer delegates focus ring to outer .composer without clipped inner .spike-editor outline', () => {
      const formsCss = read('apps/web/src/design-system/styles/forms.css');
      assert.match(
        formsCss,
        /\[contenteditable="true"\]:not\(\.spike-editor\)/,
        'forms.css must exclude .spike-editor from global contenteditable focus outlines that clip inside .composerInput',
      );
      const messagesCss = read('apps/web/src/features/messages/Messages.module.css');
      assert.match(
        messagesCss,
        /\.composerInput\s+:global\(\.ProseMirror\):focus-visible[\s\S]*?outline:\s*none/,
        'Messages.module.css must keep inner ProseMirror editor outline-free',
      );
      assert.match(
        messagesCss,
        /@media\s*\(forced-colors:\s*active\)[\s\S]*?\.composer:focus-within[\s\S]*?outline:\s*2px solid Highlight/,
        'Messages.module.css must preserve forced-colors focus outline on the outer .composer surface',
      );
    });

    it('SearchField retains visible keyboard focus indicator instead of bare outline: none', () => {
      const src = read('apps/web/src/design-system/styles/search-field.css');
      assert.doesNotMatch(src, /Unresolved visible-focus gap/, 'SearchField focus ring gap must be resolved');
      assert.match(src, /var\(--border-focus\)/, 'SearchField must render a --border-focus ring on focus-visible');
    });

    it('NotificationSettingsDialog does not place raw <button> directly inside role="list"', () => {
      const src = read('apps/web/src/features/settings/NotificationSettingsDialog.tsx');
      assert.doesNotMatch(
        src,
        /className=\{styles\.navList\}\s+role="list"/,
        'NotificationSettingsDialog must not put raw <button> children directly inside role="list"',
      );
    });

    it('AlertDialog and Dialog wire horizontal arrow-key navigation on footer action buttons', () => {
      const alertDialog = read('apps/web/src/design-system/ui/AlertDialog.tsx');
      const dialog = read('apps/web/src/design-system/ui/Dialog.tsx');
      assert.match(
        alertDialog,
        /onKeyDown=\{handleDialogActionsKeyDown\}/,
        'AlertDialog .buzz-dialog-actions must support ArrowLeft/ArrowRight/Home/End navigation',
      );
      assert.match(
        dialog,
        /onKeyDown=\{handleDialogActionsKeyDown\}/,
        'Dialog .buzz-dialog-actions must support ArrowLeft/ArrowRight/Home/End navigation',
      );
    });

    it('ScheduleRow does not nest interactive controls inside <div role="button">', () => {
      const src = read('apps/web/src/features/schedules/ScheduleRow.tsx');
      assert.doesNotMatch(
        src,
        /<div[^>]*className=\{styles\.rowMain\}[^>]*role="button"/,
        'ScheduleRow rowMain must not wrap nested interactive controls inside role="button"',
      );
    });

    it('Web removes undefined --accent-standard fallback #e5484d across UI code', () => {
      for (const rel of [
        'apps/web/src/App.tsx',
        'apps/web/src/features/channel-navigation/SidebarChannelRow.tsx',
        'apps/web/src/features/messages/BuzzChannelTimeline.tsx',
        'apps/web/src/features/messages/Messages.module.css',
      ]) {
        const src = read(rel);
        assert.doesNotMatch(src, /var\(--accent-standard,\s*#e5484d\)/i, `${rel} must use semantic contrast-safe tokens instead of undefined --accent-standard`);
      }
    });
  });

  describe('Mobile (React Native) static a11y contracts', () => {
    it('core TextInputs provide accessibilityLabel', () => {
      const checks: Array<{ file: string; marker: string }> = [
        { file: 'apps/mobile/src/components/BuzzComposer.tsx', marker: 'testID="message-input"' },
        { file: 'apps/mobile/app/search.tsx', marker: 'testID="message-search-input"' },
        { file: 'apps/mobile/app/connect.tsx', marker: 'testID="auth-email"' },
        { file: 'apps/mobile/app/connect.tsx', marker: 'testID="auth-otp"' },
        { file: 'apps/mobile/app/connect.tsx', marker: 'testID="auth-password"' },
        { file: 'apps/mobile/app/(tabs)/index.tsx', marker: 'testID="new-channel-name"' },
        { file: 'apps/mobile/app/(tabs)/index.tsx', marker: 'testID="dm-recipient-search"' },
      ];
      for (const { file, marker } of checks) {
        const src = read(file);
        const idx = src.indexOf(marker);
        assert.ok(idx !== -1, `Expected ${marker} in ${file}`);
        const window = src.slice(Math.max(0, idx - 600), idx + 600);
        assert.match(window, /accessibilityLabel=/, `${file} (${marker}) TextInput must define accessibilityLabel`);
      }
    });

    it('MessageActionSheet quick emojis and BuzzMessageBubble reaction pills expose button role and labels', () => {
      const sheet = read('apps/mobile/src/components/MessageActionSheet.tsx');
      const quickIdx = sheet.indexOf('QuickEmojiBar');
      const quickSlice = sheet.slice(quickIdx, quickIdx + 1200);
      assert.match(quickSlice, /accessibilityRole="button"/, 'QuickEmojiBar emoji Pressable must declare accessibilityRole="button"');
      assert.match(quickSlice, /accessibilityLabel=/, 'QuickEmojiBar emoji Pressable must declare accessibilityLabel');

      const bubble = read('apps/mobile/src/components/BuzzMessageBubble.tsx');
      const reactIdx = bubble.indexOf('styles.reactionPill');
      assert.ok(reactIdx !== -1);
      const reactSlice = bubble.slice(Math.max(0, reactIdx - 400), reactIdx + 500);
      assert.match(reactSlice, /accessibilityRole="button"/, 'Reaction pill must declare accessibilityRole="button"');
      assert.match(reactSlice, /accessibilityState=/, 'Reaction pill must declare accessibilityState={{ selected }}');
    });

    it('BuzzAvatar hides decorative fallback initials and BuzzImageLightbox labels images', () => {
      const avatar = read('apps/mobile/src/components/BuzzAvatar.tsx');
      assert.match(avatar, /importantForAccessibility/, 'BuzzAvatar must control importantForAccessibility for decorative avatars');

      const lightbox = read('apps/mobile/src/components/BuzzImageLightbox.tsx');
      assert.match(lightbox, /accessibilityViewIsModal/, 'BuzzImageLightbox modal container must set accessibilityViewIsModal');
      assert.match(lightbox, /onAccessibilityEscape/, 'BuzzImageLightbox must support onAccessibilityEscape');
      assert.match(lightbox, /accessibilityRole="image"/, 'BuzzImageLightbox image must declare accessibilityRole="image"');
    });

    it('modals and sheets declare accessibilityViewIsModal and onAccessibilityEscape', () => {
      for (const rel of [
        'apps/mobile/src/components/BuzzPageModal.tsx',
        'apps/mobile/src/components/BuzzBottomSheet.tsx',
        'apps/mobile/src/components/WorkspaceMenu.tsx',
        'apps/mobile/src/components/CommunityScanner.tsx',
      ]) {
        const src = read(rel);
        assert.match(src, /accessibilityViewIsModal/, `${rel} must declare accessibilityViewIsModal`);
        assert.match(src, /onAccessibilityEscape/, `${rel} must declare onAccessibilityEscape`);
      }
    });

    it('live agent progress, composer typing indicator, and approval asks declare accessibilityLiveRegion', () => {
      for (const rel of [
        'apps/mobile/src/components/AgentProgressCard.tsx',
        'apps/mobile/src/components/BuzzComposer.tsx',
        'apps/mobile/src/components/ConversationAsks.tsx',
      ]) {
        const src = read(rel);
        assert.match(src, /accessibilityLiveRegion=/, `${rel} must declare accessibilityLiveRegion for dynamic updates`);
      }
    });
  });

  describe('Docs (Astro) static a11y contracts', () => {
    it('SearchDialog combobox input has aria-label and search options set aria-selected', () => {
      const dialog = read('apps/docs/src/components/ui/search/SearchDialog.astro');
      assert.match(dialog, /data-search-input[\s\S]*?aria-label=/, 'Docs SearchDialog input must define aria-label');
      const client = read('apps/docs/src/components/ui/search/search.client.ts');
      assert.match(client, /aria-selected/, 'Docs search listbox options must set aria-selected');
    });

    it('Docs header mobile menu button defines aria-expanded in SSR markup', () => {
      const header = read('apps/docs/src/components/Header.astro');
      const btnIdx = header.indexOf('data-menu-btn');
      assert.ok(btnIdx !== -1);
      const slice = header.slice(Math.max(0, btnIdx - 250), btnIdx + 350);
      assert.match(slice, /aria-expanded="false"/, 'Docs mobile menu button should include aria-expanded="false" in SSR HTML');
    });

    it('Docs light-mode focus ring token clears 3:1 contrast', () => {
      const css = read('apps/docs/src/styles/globals.css');
      assert.doesNotMatch(
        css,
        /--nb-ring:\s*oklch\(0\.373\s+0\.034\s+260\.2\s*\/\s*0\.4\)/,
        'Docs light-mode --nb-ring at 0.4 alpha fails 3:1 non-text contrast',
      );
    });
  });

  describe('CF CDN Dashboard static a11y contracts', () => {
    it('avoids nested interactive <section role="button">, labels tokenInput, sets inert on closed drawer, and honors reduced motion', () => {
      const src = read('apps/cf-cdn-dashboard/src/ui/dashboard-html.ts');
      assert.doesNotMatch(src, /<section[^>]*role="button"/, 'CDN Dashboard must not put role="button" on <section> containers');
      assert.match(src, /for="tokenInput"|id="tokenInput"[^>]*aria-label=/, 'CDN Dashboard #tokenInput must have an accessible label');
      assert.match(src, /id="drawer"[^>]*inert/, 'CDN Dashboard #drawer must start inert when closed');
      assert.match(src, /prefers-reduced-motion:\s*reduce/, 'CDN Dashboard must honor prefers-reduced-motion: reduce');
    });
  });
});
