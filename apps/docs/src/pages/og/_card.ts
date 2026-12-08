/**
 * The site's social cards, 1200 × 630 PNGs rendered at build time: the logo
 * over a hairline, then the page's section and title. `og/[...slug].ts`
 * draws one per page and `og.png.ts` the site's own, with its description as
 * the title. This file is the cards' look; edit it freely.
 *
 * `@cloudflare/nimbus-docs/og` does the rest: it loads the fonts, fits text
 * to its lines by measuring it, and renders the PNG. To use another script,
 * such as Chinese or Japanese, add a font that covers it to `fonts`.
 *
 * The leading underscore keeps Astro from routing this file or `_fonts/`.
 */
import { createCardRenderer, type CardNode, type CardTypography } from "@cloudflare/nimbus-docs/og";
import { root } from "astro:config/server";
import { config } from "virtual:nimbus/config";

import { logo } from "@/components/logo";

// Inter-Regular / Inter-Medium only ship Latin glyphs. Any character outside
// printable ASCII and common typographic punctuation (en/em dashes, curly
// quotes, ellipsis) would render as tofu boxes in Satori.
const UNSUPPORTED_GLYPH_RE = /[^\u0020-\u007E\u2013\u2014\u2018\u2019\u201C\u201D\u2026]/;

export function hasNonLatinGlyphs(text: string): boolean {
  return UNSUPPORTED_GLYPH_RE.test(text);
}

const DEFAULT_BRAND_TITLE = hasNonLatinGlyphs(config.title)
  ? "BubAI Documentation"
  : `${config.title} Documentation`;

const DEFAULT_SITE_TITLE =
  config.description && !hasNonLatinGlyphs(config.description)
    ? config.description
    : DEFAULT_BRAND_TITLE;

// The starter's light theme (src/styles/globals.css), in hex for Satori.
const FOREGROUND = "#171717";
const MUTED = "#696969";
const BORDER = "#eaeaea";
const BACKGROUND = "#ffffff";

const WIDTH = 1200;
const HEIGHT = 630;
const LEFT = 80;
const COLUMN = WIDTH - LEFT - 200;

const TITLE: CardTypography = { fontFamily: "Inter", fontWeight: 500, letterSpacing: "-0.025em", lineHeight: 1.1, color: FOREGROUND };
const SECTION: CardTypography = { fontFamily: "Inter", fontWeight: 400, lineHeight: 1.2, color: MUTED };

// Fonts sit beside this file, not in public/, so they never ship. Read from
// the project so `astro build --root <site>` finds them.
const font = (file: string) => new URL(`src/pages/og/_fonts/${file}`, root);
const renderer = await createCardRenderer({
  width: WIDTH,
  height: HEIGHT,
  fonts: [
    { name: "Inter", source: font("Inter-Regular.ttf"), weight: 400 },
    { name: "Inter", source: font("Inter-Medium.ttf"), weight: 500 },
  ],
  emoji: "strip",
});

type Style = Record<string, string | number>;
const el = (type: string, style: Style, children?: CardNode | (CardNode | undefined)[] | string): CardNode => ({
  type,
  props: { style, children },
});

const Logo = (height: number): CardNode => ({
  type: "svg",
  props: {
    width: Math.round((height * logo.width) / logo.height),
    height,
    viewBox: `0 0 ${logo.width} ${logo.height}`,
    children: logo.paths.map((d) => ({ type: "path", props: { d, fill: FOREGROUND } })),
  },
});

async function card({ section, title, sizes }: { section?: string; title: string; sizes: number[] }): Promise<CardNode> {
  const heading = await renderer.fit(title, { width: COLUMN, sizes, lines: 3, style: TITLE });
  const label = section ? await renderer.fit(section, { width: COLUMN, sizes: [26], lines: 1, style: SECTION }) : undefined;
  return el("div", { width: WIDTH, height: HEIGHT, display: "flex", position: "relative", background: BACKGROUND }, [
    el("div", { position: "absolute", left: LEFT, top: 72, display: "flex" }, Logo(32)),
    el("div", { position: "absolute", left: LEFT, right: LEFT, top: 148, height: 0, borderTop: `1.5px solid ${BORDER}` }),
    // Hung from the hairline rather than set on the bottom margin: X crops
    // the card to 2:1 and covers its foot with the link's domain.
    el("div", { position: "absolute", left: LEFT, top: 204, display: "flex", flexDirection: "column" }, [
      label && el("div", { display: "flex", marginBottom: 18 }, label.node),
      heading.node,
    ]),
  ]);
}

type PngBytes = Awaited<ReturnType<typeof renderer.png>>;

let cachedFallbackCard: PngBytes | undefined;

async function getFallbackBrandCard(): Promise<PngBytes> {
  if (!cachedFallbackCard) {
    cachedFallbackCard = await renderer.png(
      await card({ title: DEFAULT_SITE_TITLE, sizes: [72, 64, 56, 50, 44] }),
    );
  }
  return cachedFallbackCard;
}

/** A page's card. Falls back to an ASCII/brand card when text contains glyphs Inter lacks. */
export const renderPageCard = async (input: {
  section?: string;
  title: string;
  fallbackTitle?: string;
}) => {
  const safeTitle = !hasNonLatinGlyphs(input.title)
    ? input.title
    : input.fallbackTitle && !hasNonLatinGlyphs(input.fallbackTitle)
      ? input.fallbackTitle
      : null;

  if (!safeTitle) {
    return getFallbackBrandCard();
  }

  const safeSection =
    input.section && !hasNonLatinGlyphs(input.section) ? input.section : undefined;

  return renderer.png(
    await card({ section: safeSection, title: safeTitle, sizes: [64, 56, 50, 44] }),
  );
};

/** The site's card: its description, or its title when it has none. */
export const renderSiteCard = async (input: { title: string }) => {
  if (hasNonLatinGlyphs(input.title)) {
    return getFallbackBrandCard();
  }
  return renderer.png(await card({ ...input, sizes: [72, 64, 56, 50, 44] }));
};
