import { getOgImagePages, getPageSection } from "@cloudflare/nimbus-docs/runtime";
import type { APIRoute, GetStaticPaths } from "astro";
import { hasNonLatinGlyphs, renderPageCard } from "./_card";

// Prerender every card as a static asset so `output: "server"` doesn't turn
// image generation into an on-demand route.
export const prerender = true;

// One card per page, written at the page's `ogImageUrl`: each key is the
// path under /og/, `.png` included.
export const getStaticPaths = (async () => {
  const pages = await getOgImagePages();
  return Object.entries(pages).map(([slug, page]) => {
    // For localized pages (e.g. `zh/writing-pages.png`), look up the English
    // sibling so Chinese titles can fall back cleanly to an ASCII title.
    const enSlug = slug.startsWith("zh/") ? slug.slice("zh/".length) : undefined;
    const fallbackTitle = enSlug ? pages[enSlug]?.title : undefined;
    return { params: { slug }, props: { page, fallbackTitle } };
  });
}) satisfies GetStaticPaths;

type Page = Awaited<ReturnType<typeof getOgImagePages>>[string];

export const GET: APIRoute<{ page: Page; fallbackTitle?: string }> = async ({
  props: { page, fallbackTitle },
}) => {
  const rawSection = await getPageSection(page);
  const section =
    rawSection && !hasNonLatinGlyphs(rawSection) ? rawSection : undefined;
  return new Response(
    await renderPageCard({
      section,
      title: page.title,
      fallbackTitle,
    }),
    {
      headers: { "Content-Type": "image/png" },
    },
  );
};
