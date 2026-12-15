import type { InstallerClientId } from "@archestra/shared/connection-setup";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { getPublicRequestOrigin } from "@/routes/request-origin";
import { programConnectApps } from "@/services/archestra-cli/connect-manifest";
import { connectDocument } from "./connect";
import { disconnectDocument } from "./disconnect";
import { welcomeDocument } from "./welcome";

/**
 * Plain-text instructions that coding agents read from the deployment's
 * origin: where to start connecting (`/llms.txt`, `/connect.md`), a tour once
 * connected (`/welcome.md`), and how to undo the setup (`/disconnect.md`).
 * Public: an agent reads them before it has any credential. Every URL they
 * print uses the origin the deployment is published at, never the request's
 * raw headers (see `getPublicRequestOrigin`). For an app the deployment sets
 * up with the `archestra` program (`programConnectApps`), they give the
 * program's commands.
 */
export function registerSetupDocuments(fastify: FastifyInstance): void {
  const documents: Record<
    string,
    (
      origin: string,
      params: URLSearchParams,
      programApps: ReadonlySet<InstallerClientId>,
    ) => string
  > = {
    "/llms.txt": llmsDocument,
    "/connect.md": connectDocument,
    "/welcome.md": welcomeDocument,
    "/disconnect.md": disconnectDocument,
  };
  for (const [url, render] of Object.entries(documents)) {
    fastify.get(
      url,
      { config: { publicFrontendRoute: true }, schema: { hide: true } },
      async (request, reply) => {
        const origin = getPublicRequestOrigin(request);
        return reply
          .header("Cache-Control", "no-store")
          .type("text/plain; charset=utf-8")
          .send(
            render(
              origin,
              searchParamsOf(request),
              await programConnectApps(origin),
            ),
          );
      },
    );
  }
}

// === Internal helpers

function llmsDocument(origin: string): string {
  return `# Client Connection\n\nConnect your coding client to this deployment.\n\n## Setup\n\n- [Connect this client](${origin}/connect.md): Where to start setup, and the steps for agents without an installer.\n- [Welcome](${origin}/welcome.md): A guided tour of what a connected client can do.\n`;
}

function searchParamsOf(request: FastifyRequest): URLSearchParams {
  const start = request.url.indexOf("?");
  return new URLSearchParams(start === -1 ? "" : request.url.slice(start + 1));
}
