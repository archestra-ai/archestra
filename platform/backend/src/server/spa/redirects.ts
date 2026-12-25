import type { FastifyInstance, FastifyRequest } from "fastify";

/**
 * Addresses that moved. Each keeps answering with a redirect to its new
 * place, query string included, so bookmarks, shared links and callback URLs
 * registered with other services keep working. `/*` at the end of a source
 * also covers every path below it; `:name` and `*` in the destination take
 * the matching part of the request.
 */
const MOVED: Array<{ from: string; to: string; permanent: boolean }> = [
  // Registered GitHub App callbacks; the OAuth query passes through.
  {
    from: "/settings/credentials/github/callback",
    to: "/github/callback",
    permanent: false,
  },
  {
    from: "/account/connections/github/callback",
    to: "/github/callback",
    permanent: false,
  },
  // Renamed to match the Guardrails sidebar entry. The browser keeps any
  // #fragment across the redirect.
  { from: "/settings/openappa", to: "/settings/guardrails", permanent: true },
  { from: "/agents/skills", to: "/skills", permanent: true },
  { from: "/agents/skills/*", to: "/skills/*", permanent: true },
  { from: "/agents/triggers", to: "/messaging-channels", permanent: true },
  { from: "/agents/triggers/*", to: "/messaging-channels/*", permanent: true },
  {
    from: "/llm/model-providers/api-keys",
    to: "/llm/model-providers",
    permanent: true,
  },
  { from: "/llm/model-providers/models", to: "/llm/models", permanent: true },
  // Old list and per-proxy detail links land on the proxy page.
  { from: "/llm/proxies", to: "/llm/proxy", permanent: true },
  { from: "/llm/proxies/*", to: "/llm/proxy", permanent: true },
  // Run links are meant to be shared, so the old URL keeps working.
  {
    from: "/apps/catalog/:catalogId/run",
    to: "/a/catalog/:catalogId",
    permanent: true,
  },
];

/**
 * Pages that only forward to another page. The app does the same when such a
 * link is followed inside it; answering the document request with a redirect
 * saves loading the app twice.
 */
export const FORWARDING_PAGES: Record<string, string> = {
  "/": "/chat",
};

export function registerMovedAddresses(fastify: FastifyInstance): void {
  for (const { from, to, permanent } of MOVED) {
    fastify.get(
      from,
      { config: { publicFrontendRoute: true }, schema: { hide: true } },
      async (request, reply) => {
        const params = request.params as Record<string, string>;
        const pathname = to
          .split("/")
          .map((segment) =>
            segment === "*"
              ? params["*"].split("/").map(encodeURIComponent).join("/")
              : segment.startsWith(":")
                ? encodeURIComponent(params[segment.slice(1)])
                : segment,
          )
          .join("/");
        return reply
          .code(permanent ? 308 : 307)
          .redirect(`${pathname}${queryOf(request)}`);
      },
    );
  }
}

/** The request's query string with its `?`, or an empty string. */
export function queryOf(request: FastifyRequest): string {
  const start = request.url.indexOf("?");
  return start === -1 ? "" : request.url.slice(start);
}
