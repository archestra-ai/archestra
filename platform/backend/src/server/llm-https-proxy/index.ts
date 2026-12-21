import { lookup } from "node:dns/promises";
import {
  createServer,
  IncomingMessage,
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
 * - A CONNECT to a provider host the proxy knows (`routes.ts`: Amazon
 *   Bedrock, Microsoft Foundry, Google Vertex AI) is opened with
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
  /** The host each opened TLS connection was CONNECTed to, and its token. */
  const openedHosts = new WeakMap<
    Socket,
    { hostname: string; token: string }
  >();

  // Never listens: it parses the HTTP inside each opened TLS connection.
  const opened = createServer(
    { keepAliveTimeout: config.api.keepAliveTimeoutMs },
    (request, response) => {
      const opening = openedHosts.get(request.socket);
      if (!opening) {
        response.writeHead(500).end();
        return;
      }
      const { hostname, token } = opening;
      const route = resolveInterceptedRoute({
        hostname,
        method: request.method ?? "GET",
        url: request.url ?? "/",
      });
      if (route.kind === "llm-proxy" && route.vertex) {
        const { vertex, url } = route;
        void reshapeVertexRequest({ request, url, vertex, token })
          .then((reshaped) => routeToLlmProxy(reshaped, response))
          .catch((error) => {
            const status = error instanceof ApiError ? error.statusCode : 400;
            response
              .writeHead(status, { "content-type": "application/json" })
              .end(
                JSON.stringify({
                  type: "error",
                  error: {
                    type: "invalid_request_error",
                    message: error instanceof Error ? error.message : "",
                  },
                }),
              );
          });
        return;
      }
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
      openedHosts.set(tlsSocket, { hostname: target.hostname, token });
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

/**
 * A Vertex AI request for Claude, as the Anthropic route takes it: the model
 * from the URL into the body, Vertex's `anthropic_version` out of it, and
 * `stream` set by the method. The credential is the proxy token the
 * connection was opened with: Vertex clients send a Google access token, or
 * nothing (CLAUDE_CODE_SKIP_VERTEX_AUTH), and a Google token must not reach
 * the LLM Proxy, which would forward it upstream as a provider key.
 */
async function reshapeVertexRequest(params: {
  request: IncomingMessage;
  url: string;
  vertex: { model: string | null; stream: boolean };
  token: string;
}): Promise<IncomingMessage> {
  const { request, url, vertex, token } = params;
  const raw = await readBody(request, config.api.bodyLimit);
  let body: unknown;
  try {
    body = JSON.parse(raw.toString("utf8"));
  } catch {
    throw new ApiError(400, "The request body is not JSON");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new ApiError(400, "The request body is not a JSON object");
  }
  const { anthropic_version: _vertexVersion, ...anthropic } = body as Record<
    string,
    unknown
  >;
  if (vertex.model) anthropic.model = vertex.model;
  if (vertex.stream) anthropic.stream = true;
  const payload = Buffer.from(JSON.stringify(anthropic));

  const headers: IncomingMessage["headers"] = { ...request.headers };
  delete headers.authorization;
  delete headers["transfer-encoding"];
  headers["x-api-key"] = token;
  headers["content-type"] = "application/json";
  headers["content-length"] = String(payload.length);
  headers["anthropic-version"] ??= "2023-06-01";

  const reshaped = new IncomingMessage(request.socket);
  reshaped.method = "POST";
  reshaped.url = url;
  reshaped.httpVersion = "1.1";
  reshaped.httpVersionMajor = 1;
  reshaped.httpVersionMinor = 1;
  reshaped.headers = headers;
  reshaped.rawHeaders = Object.entries(headers).flatMap(([name, value]) =>
    Array.isArray(value)
      ? value.flatMap((item) => [name, item])
      : value === undefined
        ? []
        : [name, value],
  );
  reshaped.push(payload);
  reshaped.push(null);
  // Without it, Node takes the end of this body for an aborted request and
  // destroys the socket, response and all.
  reshaped.complete = true;
  return reshaped;
}

/** The whole body, refused with 413 past `limit` bytes. */
function readBody(request: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const onData = (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        request.off("data", onData);
        request.resume();
        reject(new ApiError(413, "The request body is too large"));
        return;
      }
      chunks.push(chunk);
    };
    request.on("data", onData);
    request.once("end", () => resolve(Buffer.concat(chunks)));
    request.once("error", reject);
  });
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
