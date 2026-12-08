/**
 * The site's logo, drawn once for every place it appears: the header and the
 * docs layout (Logo.astro) and the social cards (src/pages/og/_card.ts).
 * Reuses the exact geometric contour of `apps/web/src/assets/bubai-logo.svg`
 * as a single-colour `evenodd` cutout mark; each surface fills it with its own
 * text colour (`currentColor`).
 */
export const logo = {
  /** The drawing's box; callers size it by height and keep the ratio. */
  width: 32,
  height: 32,
  fillRule: "evenodd" as const,
  paths: [
    "M8 0H24A8 8 0 0 1 32 8V24A8 8 0 0 1 24 32H8A8 8 0 0 1 0 24V8A8 8 0 0 1 8 0ZM9.75 5.5A2.25 2.25 0 0 1 12 7.75v4.25c1.35-.88 2.95-1.31 4.65-1.31 4.95 0 8.6 3.53 8.6 8.11 0 1.63-.48 3.13-1.41 4.42l1.03 2.94c.17.48-.29.94-.77.77l-3.17-1.15c-1.27.62-2.73.94-4.28.94-5.15 0-9.15-3.43-9.15-8.24V7.75A2.25 2.25 0 0 1 9.75 5.5ZM16.65 14.83c-2.65 0-4.65 1.61-4.65 3.87s2 3.88 4.65 3.88c2.61 0 4.4-1.57 4.4-3.88s-1.79-3.87-4.4-3.87Z",
  ],
};
