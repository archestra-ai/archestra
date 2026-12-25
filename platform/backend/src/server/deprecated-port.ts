import { createServer, type Server } from "node:http";
import type { FastifyInstance } from "fastify";
import config from "@/config";
import logger from "@/logging";

/**
 * Until 1.6.0 the API listened on a port of its own (9000) and the web app
 * on 3000. Both are now one server on one port, and the API's former port
 * stays as a further listener for probes, ingresses and clients still
 * configured for it. It is the same server on another socket: every route,
 * hook and limit applies unchanged. It will be removed in a later release,
 * so each start says so, as does the first request that arrives on it.
 *
 * Call it before the server starts, because it registers the listeners'
 * shutdown; `listen()` then opens the ports, once the main port is open, and
 * returns the extra HTTP servers for callers that attach to the server itself
 * (WebSocket upgrades).
 */
export function deprecatedPortListeners(
  fastify: Pick<FastifyInstance, "routing" | "addHook">,
): { listen(): Promise<Server[]> } {
  const { deprecatedPorts, port, host } = config.api;
  const servers: Server[] = [];
  if (deprecatedPorts.length === 0) return { listen: async () => servers };

  fastify.addHook("onClose", async () => {
    await Promise.all(
      servers.map((server) => {
        server.closeAllConnections();
        return new Promise<void>((resolve) => server.close(() => resolve()));
      }),
    );
  });
  return {
    listen: async () => {
      for (const deprecatedPort of deprecatedPorts) {
        let warned = false;
        const server = createServer(
          { keepAliveTimeout: config.api.keepAliveTimeoutMs },
          (request, response) => {
            if (!warned) {
              warned = true;
              logger.warn(
                { deprecatedPort, port, url: request.url },
                `A request arrived on the deprecated port ${deprecatedPort}. Point this client at port ${port}; port ${deprecatedPort} will be removed in a later release.`,
              );
            }
            fastify.routing(request, response);
          },
        );
        await new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.listen({ port: deprecatedPort, host }, () => {
            server.off("error", reject);
            resolve();
          });
        });
        servers.push(server);
      }
      logger.info(
        `Also listening on the deprecated port${deprecatedPorts.length > 1 ? "s" : ""} ${deprecatedPorts.join(", ")}; use ${port}`,
      );
      return servers;
    },
  };
}
