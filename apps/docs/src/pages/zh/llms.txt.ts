import { getLlmsPayload } from "@cloudflare/nimbus-docs/agent-endpoints";
import type { APIRoute } from "astro";

export const prerender = true;

const withUtf8 = (mediaType: string): string =>
  /;\s*charset=/i.test(mediaType) ? mediaType : `${mediaType}; charset=utf-8`;

export const GET: APIRoute = async ({ request }) => {
  const payload = await getLlmsPayload(
    { scope: "section", surface: "index", section: "zh" },
    { request },
  );
  if (!payload) {
    return new Response("Not found", { status: 404 });
  }
  return new Response(payload.body, {
    headers: { "Content-Type": withUtf8(payload.mediaType) },
  });
};
