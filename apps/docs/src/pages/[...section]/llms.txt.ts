import { llmsSectionRoute } from "@cloudflare/nimbus-docs/agent-endpoints";
import type { APIRoute } from "astro";

const { GET: baseGet, getStaticPaths } = llmsSectionRoute();

const ensureUtf8ContentType = (response: Response): Response => {
  const contentType = response.headers.get("Content-Type");
  if (!contentType || /;\s*charset=/i.test(contentType)) {
    return response;
  }
  const headers = new Headers(response.headers);
  headers.set("Content-Type", `${contentType}; charset=utf-8`);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
};

export { getStaticPaths };

export const GET: APIRoute = async (context) =>
  ensureUtf8ContentType(await baseGet(context));
