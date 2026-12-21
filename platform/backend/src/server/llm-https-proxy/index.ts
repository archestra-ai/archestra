import { lookup } from "node:dns/promises";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { request as httpsRequest } from "node:https";
import { connect as netConnect, type Socket } from "node:net";
import { TLSSocket } from "node:tls";
import { hasArchestraTokenPrefix } from "@archestra/shared";
import type { FastifyInstance } from "fastify";
import config from "@/config";
import logger from "@/logging";
import { UserTokenModel, VirtualApiKeyModel } from "@/models";
import { virtualKeyRateLimiter } from "@/routes/proxy/llm-proxy-auth";
import { ApiError } from "@/types";
import { isAllowedOutboundAddress } from "@/utils/outbound-url";
import {
  loadProxyCertificateAuthority,
  type ProxyCertificateAuthority,
} from "./certificates";
import { isInterceptedHost, resolveInterceptedRoute } from "./routes";

/**
 * The LLM Proxy as an HTTPS proxy (ARCHESTRA_LLM_PROXY_HTTPS_PROXY_PORT).
 *
 * Some clients turn features off as soon as they are pointed at a gateway's
 * base URL; Claude Code's Code Mode is one. Pointed at this listener with
 * HTTPS_PROXY instead, a client keeps its provider's own URL, so those
 * features stay on, and the proxy still sees every inference call:
 *
 * - A CONNECT must carry an Archestra token in Proxy-Authorization (a virtual
 *   API key or a personal token, usually as the password of the proxy URL).
 * - A CONNECT to a provider host the proxy knows (`routes.ts`) is opened with
 *   a certificate minted for that host by the operator's CA. Its inference
 *   calls are handed to the LLM Proxy route for the provider, on the main
 *   server, and everything else on the host is relayed to the provider.
 * - Any other CONNECT is tunnelled to a public address without being read.
 *
 * `GET /ca.pem` on this port serves the CA certificate that clients trust.
 *
 * Call it before the server starts, because it registers the listener's
 * shutdown; `listen()` then opens the port, once the main port is open.
 */
export function llmHttpsProxyListener(
  fastify: Pick<FastifyInstance, "routing" | "addHook">,
): { listen(): Promise<void> } {
  const { port, caCertificatePem, caPrivateKeyPem } =
    config.llmProxy.httpsProxy;
  const off = { listen: async () => {} };
  if (!port) return off;
  if (!caCertificatePem || !caPrivateKeyPem) {
    logger.error(
      "ARCHESTRA_LLM_PROXY_HTTPS_PROXY_PORT is set, but ARCHESTRA_LLM_PROXY_HTTPS_PROXY_CA_CERT and ARCHESTRA_LLM_PROXY_HTTPS_PROXY_CA_KEY are not both set; the HTTPS proxy is not started",
    );
    return off;
  }
  let authority: ProxyCertificateAuthority;
  try {
    authority = loadProxyCertificateAuthority({
      certificatePem: caCertificatePem,
      privateKeyPem: caPrivateKeyPem,
    });
  } catch (error) {
    logger.error(
      { err: error },
      "The HTTPS proxy's CA could not be loaded; the HTTPS proxy is not started",
    );
    return off;
  }

  const server = createLlmHttpsProxyServer({
    authority,
    routeToLlmProxy: (request, response) => fastify.routing(request, response),
    authenticate: authenticateProxyCredential,
  });
  fastify.addHook("onClose", async () => {
    if (!server.listening) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return {
    listen: async () => {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen({ port, host: config.api.host }, () => {
          server.off("error", reject);
          resolve();
        });
      });
      logger.info(`LLM Proxy HTTPS proxy listening on port ${port}`);
    },
  };
}

/**
 * The listener itself, without config, so tests can run it against their own
 * CA, LLM Proxy stand-in and credential check.
 * @public — exported so the HTTPS proxy's tests can drive the listener
 */
export function createLlmHttpsProxyServer(params: {
  authority: ProxyCertificateAuthority;
  routeToLlmProxy: (request: IncomingMessage, response: ServerResponse) => void;
  /** Resolves when the token may use the proxy; throws an ApiError otherwise. */
  authenticate: (params: { token: string; ip: string }) => Promise<void>;
  /** Dial a tunnel; replaced in tests, which have no public address to reach. */
  dialTunnel?: (params: { hostname: string; port: number }) => Promise<Socket>;
  /** Where relayed provider requests go, and the CA to trust; replaced in tests. */
  origin?: { host: string; port: number; ca: string };
}): Server {
  const { authority, routeToLlmProxy } = params;
  const dialTunnel = params.dialTunnel ?? dialPublicAddress;
  /** The host each opened TLS connection was CONNECTed to. */
  const openedHosts = new WeakMap<Socket, string>();

  // Never listens: it parses the HTTP inside each opened TLS connection.
  const opened = createServer(
    { keepAliveTimeout: config.api.keepAliveTimeoutMs },
    (request, response) => {
      const hostname = openedHosts.get(request.socket);
      if (!hostname) {
        response.writeHead(500).end();
        return;
      }
      const route = resolveInterceptedRoute({
        hostname,
        method: request.method ?? "GET",
        url: request.url ?? "/",
      });
      if (route.kind === "llm-proxy") {
        for (const [from, to] of Object.entries(route.renameHeaders ?? {})) {
          const value = request.headers[from];
          delete request.headers[from];
          if (value !== undefined && request.headers[to] === undefined) {
            request.headers[to] = value;
          }
        }
        request.url = route.url;
        routeToLlmProxy(request, response);
        return;
      }
      relayToOrigin({ hostname, origin: params.origin, request, response });
    },
  );

  const server = createServer((request, response) => {
    if (request.method === "GET" && request.url === "/ca.pem") {
      response
        .writeHead(200, {
          "content-type": "application/x-pem-file",
          "cache-control": "no-store",
        })
        .end(authority.certificatePem);
      return;
    }
    response
      .writeHead(405, { "content-type": "text/plain", allow: "CONNECT" })
      .end(
        "This port is the Archestra LLM Proxy's HTTPS proxy. Set it as HTTPS_PROXY, or GET /ca.pem for the CA certificate to trust.\n",
      );
  });

  server.on(
    "connect",
    (request: IncomingMessage, clientSocket: Socket, head: Buffer) => {
      clientSocket.on("error", () => clientSocket.destroy());
      void handleConnect(request, clientSocket, head).catch((error) => {
        logger.warn(
          { err: error, target: request.url },
          "HTTPS proxy CONNECT failed",
        );
        refuse(clientSocket, 502, "Bad Gateway");
      });
    },
  );

  async function handleConnect(
    request: IncomingMessage,
    clientSocket: Socket,
    head: Buffer,
  ): Promise<void> {
    const target = parseConnectTarget(request.url);
    if (!target) {
      refuse(clientSocket, 400, "Bad Request");
      return;
    }
    const token = proxyToken(request.headers["proxy-authorization"]);
    if (!token) {
      refuse(clientSocket, 407, "Proxy Authentication Required");
      return;
    }
    try {
      await params.authenticate({
        token,
        ip: clientSocket.remoteAddress ?? "",
      });
    } catch (error) {
      if (error instanceof ApiError && error.statusCode === 429) {
        refuse(clientSocket, 429, "Too Many Requests");
      } else {
        refuse(clientSocket, 407, "Proxy Authentication Required");
      }
      return;
    }

    if (isInterceptedHost(target.hostname, target.port)) {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) clientSocket.unshift(head);
      const tlsSocket = new TLSSocket(clientSocket, {
        isServer: true,
        secureContext: authority.secureContextFor(target.hostname),
        ALPNProtocols: ["http/1.1"],
      });
      tlsSocket.on("error", () => tlsSocket.destroy());
      openedHosts.set(tlsSocket, target.hostname);
      opened.emit("connection", tlsSocket);
      return;
    }

    let upstream: Socket;
    try {
      upstream = await dialTunnel(target);
    } catch (error) {
      const status = error instanceof ApiError ? error.statusCode : 502;
      refuse(
        clientSocket,
        status,
        status === 403 ? "Forbidden" : "Bad Gateway",
      );
      return;
    }
    clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length > 0) upstream.write(head);
    upstream.on("error", () => clientSocket.destroy());
    clientSocket.on("close", () => upstream.destroy());
    upstream.on("close", () => clientSocket.destroy());
    upstream.pipe(clientSocket);
    clientSocket.pipe(upstream);
  }

  return server;
}

/**
 * An Archestra virtual API key or personal token, for the proxy as a whole.
 * Each inference call is still authenticated again by its LLM Proxy route,
 * with the credential it carries.
 */
async function authenticateProxyCredential(params: {
  token: string;
  ip: string;
}): Promise<void> {
  const { token, ip } = params;
  await virtualKeyRateLimiter.check({ ip, credential: token });
  const valid =
    hasArchestraTokenPrefix(token) &&
    ((await UserTokenModel.validateToken(token)) !== null ||
      (await isUsableVirtualKey(token)));
  if (!valid) {
    await virtualKeyRateLimiter.recordFailure({ ip, credential: token });
    throw new ApiError(401, "Invalid proxy credential");
  }
  await virtualKeyRateLimiter.recordSuccess({ credential: token });
}

async function isUsableVirtualKey(token: string): Promise<boolean> {
  const resolved = await VirtualApiKeyModel.validateToken(token);
  if (!resolved) return false;
  const { expiresAt } = resolved.virtualKey;
  return !expiresAt || expiresAt >= new Date();
}

/**
 * Dial a tunnel target, refusing private, loopback and link-local answers so
 * the proxy cannot be used to reach the network it runs in. The checked
 * address is the one dialed.
 */
async function dialPublicAddress(params: {
  hostname: string;
  port: number;
}): Promise<Socket> {
  const addresses = await lookup(params.hostname, { all: true }).catch(
    () => [],
  );
  if (
    addresses.length === 0 ||
    !addresses.every(({ address }) =>
      isAllowedOutboundAddress(address, { allowLoopback: false }),
    )
  ) {
    throw new ApiError(403, "Tunnel target is not a public address");
  }
  const socket = netConnect({ host: addresses[0].address, port: params.port });
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
  return socket;
}

/** Relay a request on an opened host to the provider, as the client sent it. */
function relayToOrigin(params: {
  hostname: string;
  origin?: { host: string; port: number; ca: string };
  request: IncomingMessage;
  response: ServerResponse;
}): void {
  const { hostname, origin, request, response } = params;
  const upstream = httpsRequest(
    {
      host: origin?.host ?? hostname,
      port: origin?.port ?? 443,
      ...(origin && { ca: origin.ca }),
      servername: hostname,
      method: request.method,
      path: request.url,
      headers: request.headers,
    },
    (upstreamResponse) => {
      response.writeHead(
        upstreamResponse.statusCode ?? 502,
        upstreamResponse.statusMessage,
        upstreamResponse.headers,
      );
      upstreamResponse.pipe(response);
    },
  );
  upstream.on("error", (error) => {
    logger.warn(
      { err: error, hostname },
      "HTTPS proxy could not relay a request to its provider",
    );
    if (!response.headersSent) response.writeHead(502);
    response.end();
  });
  request.pipe(upstream);
}

function parseConnectTarget(
  target: string | undefined,
): { hostname: string; port: number } | null {
  const match = target?.match(/^\[?([^\]]+?)\]?:(\d{1,5})$/);
  if (!match) return null;
  const port = Number(match[2]);
  if (port < 1 || port > 65535) return null;
  return { hostname: match[1].toLowerCase(), port };
}

/** The token in `Basic base64(user:token)` (or a bare user) or `Bearer token`. */
function proxyToken(header: string | undefined): string | null {
  if (!header) return null;
  const bearer = header.match(/^Bearer\s+(\S+)$/i);
  if (bearer) return bearer[1];
  const basic = header.match(/^Basic\s+(\S+)$/i);
  if (!basic) return null;
  const decoded = Buffer.from(basic[1], "base64").toString("utf8");
  const separator = decoded.indexOf(":");
  const password = separator === -1 ? "" : decoded.slice(separator + 1);
  const user = separator === -1 ? decoded : decoded.slice(0, separator);
  return password || user || null;
}

function refuse(socket: Socket, status: number, reason: string): void {
  const authenticate =
    status === 407 ? 'Proxy-Authenticate: Basic realm="Archestra"\r\n' : "";
  socket.end(
    `HTTP/1.1 ${status} ${reason}\r\n${authenticate}Content-Length: 0\r\nConnection: close\r\n\r\n`,
  );
}
