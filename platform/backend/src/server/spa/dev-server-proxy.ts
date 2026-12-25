import type { IncomingMessage } from "node:http";
import { connect } from "node:net";
import type { Duplex } from "node:stream";
import { Readable } from "node:stream";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { DevServerFetch } from "./dev-server-start";

/**
 * Development only. The browser talks to this server in development as it
 * does in a deployment; what a deployment reads from the built files (the
 * app's modules, styles and public files) is fetched from the frontend's dev
 * server instead, and the dev server's hot-reload socket is passed through.
 */

/**
 * Answers a request with the dev server's response for the same path, or
 * with `notFound` when the dev server has no file there.
 *
 * The dev server answers an unknown path with the app's `index.html`. Pages
 * are served by their own routes, so an HTML answer here means "no such
 * file", and the caller's not-found response is sent instead.
 */
export async function proxyToDevServer(
  devServer: { url: string; fetch: DevServerFetch },
  request: FastifyRequest,
  reply: FastifyReply,
  notFound: () => FastifyReply | Promise<FastifyReply>,
): Promise<FastifyReply> {
  // Only a path on the dev server: `//host/x` or an absolute URL would
  // otherwise name another host.
  if (!/^\/(?!\/)/.test(request.url)) return notFound();
  const target = new URL(new URL(devServer.url).origin + request.url);
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (value === undefined || UNFORWARDED_HEADERS.has(name)) continue;
    headers.set(name, Array.isArray(value) ? value.join(", ") : value);
  }
  // The dev server answers only for hosts it knows; it is asked as itself.
  headers.set("host", target.host);
  // The body is passed on as received, so it must not arrive compressed.
  headers.set("accept-encoding", "identity");
  const response = await devServer.fetch(request.url, () => ({
    method: request.method,
    headers,
    redirect: "manual",
  }));
  if (response.headers.get("content-type")?.startsWith("text/html")) {
    await response.body?.cancel();
    return notFound();
  }
  reply.code(response.status);
  for (const [name, value] of response.headers) {
    if (!UNFORWARDED_HEADERS.has(name)) reply.header(name, value);
  }
  return reply.send(
    response.body ? Readable.fromWeb(response.body as never) : null,
  );
}

/** Whether a WebSocket upgrade is the dev server's hot-reload client. */
export function isDevServerUpgrade(request: IncomingMessage): boolean {
  const protocols = String(request.headers["sec-websocket-protocol"] ?? "");
  return protocols.split(",").some((protocol) => {
    const name = protocol.trim();
    return name === "vite-hmr" || name === "vite-ping";
  });
}

/** Connects an upgrade request to the dev server and relays both ways. */
export function pipeUpgradeToDevServer(
  devServerUrl: string,
  request: IncomingMessage,
  socket: Duplex,
  head: Buffer,
): void {
  const target = new URL(devServerUrl);
  const upstream = connect(
    { host: target.hostname, port: Number(target.port) || 80 },
    () => {
      const headerLines = [];
      for (let i = 0; i < request.rawHeaders.length; i += 2) {
        const name = request.rawHeaders[i];
        const value =
          name.toLowerCase() === "host"
            ? target.host
            : request.rawHeaders[i + 1];
        headerLines.push(`${name}: ${value}`);
      }
      upstream.write(
        `${request.method} ${request.url} HTTP/1.1\r\n${headerLines.join("\r\n")}\r\n\r\n`,
      );
      upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    },
  );
  upstream.on("error", () => socket.destroy());
  socket.on("error", () => upstream.destroy());
}

// === Internal helpers

/** Hop-by-hop headers, and the visitor's credentials, which stay here. */
const UNFORWARDED_HEADERS = new Set([
  "authorization",
  "cookie",
  "set-cookie",
  "connection",
  "keep-alive",
  "transfer-encoding",
  "upgrade",
  "content-length",
  "content-encoding",
]);
