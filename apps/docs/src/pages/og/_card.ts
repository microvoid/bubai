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
// printable ASCII and common typographic punctuation (middle dot, en/em dashes,
// curly quotes, ellipsis) would render as tofu boxes in Satori.
const UNSUPPORTED_GLYPH_RE = /[^\u0020-\u007E\u00B7\u2013\u2014\u2018\u2019\u201C\u201D\u2026]/;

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

// BubAI light editorial tokens (packages/design-tokens lightColorScheme), in hex for Satori.
const FOREGROUND = "#141417";
const MUTED = "#63636B";
const BORDER = "#E4E4E8";
const BACKGROUND = "#FAFAFB";
const BRAND_SQUARE = "#18181B";

const WIDTH = 1200;
const HEIGHT = 630;
const LEFT = 80;
const COLUMN = WIDTH - LEFT * 2;

const TITLE: CardTypography = { fontFamily: "Inter", fontWeight: 500, letterSpacing: "-0.028em", lineHeight: 1.12, color: FOREGROUND };
const SECTION: CardTypography = { fontFamily: "Inter", fontWeight: 500, lineHeight: 1.25, color: MUTED };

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
    children: logo.paths.map((d) => ({
      type: "path",
      props: { d, fill: BRAND_SQUARE, fillRule: logo.fillRule },
    })),
  },
});

async function card({
  section,
  title,
  sizes,
  domain = "docs.bubai.app",
  subtitle,
}: {
  section?: string;
  title: string;
  sizes: number[];
  domain?: string;
  subtitle?: string;
}): Promise<CardNode> {
  const heading = await renderer.fit(title, { width: COLUMN, sizes, lines: 3, style: TITLE });
  const label = section ? await renderer.fit(section, { width: COLUMN, sizes: [24], lines: 1, style: SECTION }) : undefined;
  return el("div", { width: WIDTH, height: HEIGHT, display: "flex", position: "relative", background: BACKGROUND }, [
    // Brand masthead: BubAI mark + wordmark + Docs label on left, domain on right
    el(
      "div",
      {
        position: "absolute",
        left: LEFT,
        right: LEFT,
        top: 64,
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
      },
      [
        el("div", { display: "flex", alignItems: "center", gap: 13 }, [
          Logo(36),
          el(
            "span",
            { fontFamily: "Inter", fontSize: 23, fontWeight: 500, letterSpacing: "-0.025em", color: FOREGROUND },
            "BubAI",
          ),
          el("div", { width: 1, height: 18, background: BORDER, marginLeft: 2, marginRight: 2 }),
          el("span", { fontFamily: "Inter", fontSize: 17, fontWeight: 400, color: MUTED }, "Docs"),
        ]),
        el("span", { fontFamily: "Inter", fontSize: 17, fontWeight: 400, color: MUTED }, domain),
      ],
    ),
    el("div", { position: "absolute", left: LEFT, right: LEFT, top: 134, height: 0, borderTop: `1px solid ${BORDER}` }),
    // Hung from the hairline rather than set on the bottom margin: X crops
    // the card to 2:1 and covers its foot with the link's domain.
    el("div", { position: "absolute", left: LEFT, top: 190, display: "flex", flexDirection: "column" }, [
      label && el("div", { display: "flex", marginBottom: 16 }, label.node),
      heading.node,
    ]),
    subtitle
      ? el(
          "div",
          {
            position: "absolute",
            left: LEFT,
            right: LEFT,
            top: 496,
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            paddingTop: 20,
            borderTop: `1px solid ${BORDER}`,
          },
          [
            el("span", { fontFamily: "Inter", fontSize: 18, fontWeight: 400, color: MUTED }, subtitle),
            el("span", { fontFamily: "Inter", fontSize: 16, fontWeight: 500, color: FOREGROUND }, "bubai.app"),
          ],
        )
      : undefined,
  ]);
}

type PngBytes = Awaited<ReturnType<typeof renderer.png>>;

let cachedFallbackCard: PngBytes | undefined;
let cachedZhFallbackCard: PngBytes | undefined;

async function getFallbackBrandCard(locale: "en" | "zh" = "en"): Promise<PngBytes> {
  if (locale === "zh") {
    if (!cachedZhFallbackCard) {
      cachedZhFallbackCard = await renderer.png(
        await card({
          title: DEFAULT_SITE_TITLE,
          sizes: [62, 56, 50, 44],
          domain: "docs.bubai.app/zh",
          subtitle: "Human-AI team workspace · Local Bridge · Multi-agent orchestration",
        }),
      );
    }
    return cachedZhFallbackCard;
  }
  if (!cachedFallbackCard) {
    cachedFallbackCard = await renderer.png(
      await card({
        title: DEFAULT_SITE_TITLE,
        sizes: [62, 56, 50, 44],
        domain: "docs.bubai.app",
        subtitle: "Human-AI team workspace · Local Bridge · Multi-agent orchestration",
      }),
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
  const isZhRoute = input.section?.trim().toLowerCase() === "zh";
  const safeTitle = !hasNonLatinGlyphs(input.title)
    ? input.title
    : input.fallbackTitle && !hasNonLatinGlyphs(input.fallbackTitle)
      ? input.fallbackTitle
      : null;

  if (!safeTitle) {
    return getFallbackBrandCard(isZhRoute ? "zh" : "en");
  }

  // Suppress the raw `zh/` directory prefix as a section label; reflect it in the domain instead.
  const safeSection =
    input.section && !isZhRoute && !hasNonLatinGlyphs(input.section) ? input.section : undefined;

  return renderer.png(
    await card({
      section: safeSection,
      title: safeTitle,
      sizes: [68, 60, 52, 44],
      domain: isZhRoute ? "docs.bubai.app/zh" : "docs.bubai.app",
      subtitle: "Multiplayer workspace for local coding agents",
    }),
  );
};

/** The site's card: its description, or its title when it has none. */
export const renderSiteCard = async (input: { title: string }) => {
  if (hasNonLatinGlyphs(input.title)) {
    return getFallbackBrandCard("en");
  }
  return renderer.png(
    await card({
      ...input,
      sizes: [62, 56, 50, 44],
      domain: "docs.bubai.app",
      subtitle: "Human-AI team workspace · Local Bridge · Multi-agent orchestration",
    }),
  );
};
