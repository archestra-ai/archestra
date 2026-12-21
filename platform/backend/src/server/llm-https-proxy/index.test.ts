import { once } from "node:events";
import {
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { type AddressInfo, connect as netConnect, type Socket } from "node:net";
import { fetch, ProxyAgent } from "undici";
import { afterEach, beforeAll, describe, expect, test } from "vitest";
import { ApiError } from "@/types";
import {
  createSelfSignedCertificateAuthority,
  loadProxyCertificateAuthority,
  type ProxyCertificateAuthority,
} from "./certificates";
import { createLlmHttpsProxyServer } from "./index";

const VALID_TOKEN = "archestra_valid";

let authority: ProxyCertificateAuthority;
beforeAll(() => {
  const ca = createSelfSignedCertificateAuthority({
    commonName: "Archestra Test CA",
    validForDays: 30,
  });
  authority = loadProxyCertificateAuthority({
    certificatePem: ca.certificatePem,
    privateKeyPem: ca.privateKeyPem,
  });
});

const closers: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  while (closers.length) await closers.pop()?.();
});

interface LlmProxyCall {
  url: string | undefined;
  headers: IncomingMessage["headers"];
  body: string;
}

async function startProxy(
  options: {
    dialTunnel?: (target: {
      hostname: string;
      port: number;
    }) => Promise<Socket>;
    origin?: { host: string; port: number; ca: string };
  } = {},
) {
  const llmProxyCalls: LlmProxyCall[] = [];
  const routeToLlmProxy = (
    request: IncomingMessage,
    response: ServerResponse,
  ) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", async () => {
      // The LLM Proxy refuses to start inference for a client that is gone,
      // and it gets there after at least a tick, so check the same way.
      await new Promise((resolve) => setImmediate(resolve));
      llmProxyCalls.push({ url: request.url, headers: request.headers, body });
      if (response.destroyed) return;
      response
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ handledBy: "llm-proxy" }));
    });
  };
  const server = createLlmHttpsProxyServer({
    authority,
    routeToLlmProxy,
    authenticate: async ({ token }) => {
      if (token !== VALID_TOKEN) throw new ApiError(401, "bad token");
    },
    ...options,
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  closers.push(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  const port = (server.address() as AddressInfo).port;
  return { port, llmProxyCalls };
}

function proxyAgent(port: number, token: string | null = VALID_TOKEN) {
  const agent = new ProxyAgent({
    uri: `http://127.0.0.1:${port}`,
    ...(token && {
      token: `Basic ${Buffer.from(`archestra:${token}`).toString("base64")}`,
    }),
    requestTls: { ca: authority.certificatePem },
  });
  closers.push(() => agent.close());
  return agent;
}

/** An HTTPS server presenting a minted certificate for `hostname`. */
async function startHttpsServer(hostname: string): Promise<Server> {
  const server = createHttpsServer(
    {
      SNICallback: (_name, callback) =>
        callback(null, authority.secureContextFor(hostname)),
    },
    (request, response) => {
      response
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ handledBy: "origin", url: request.url }));
    },
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  closers.push(() => new Promise((resolve) => server.close(resolve)));
  return server;
}

/** The status a raw CONNECT gets, with an optional Proxy-Authorization. */
async function connectStatus(params: {
  port: number;
  target: string;
  token?: string;
}): Promise<number | undefined> {
  const request = httpRequest({
    host: "127.0.0.1",
    port: params.port,
    method: "CONNECT",
    path: params.target,
    headers: params.token
      ? {
          "proxy-authorization": `Basic ${Buffer.from(`archestra:${params.token}`).toString("base64")}`,
        }
      : {},
  });
  request.end();
  const [response, socket] = (await once(request, "connect")) as [
    IncomingMessage,
    Socket,
  ];
  socket.destroy();
  return response.statusCode;
}

describe("LLM Proxy HTTPS proxy", () => {
  test("serves its CA certificate", async () => {
    const { port } = await startProxy();
    const response = await fetch(`http://127.0.0.1:${port}/ca.pem`);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(authority.certificatePem);
  });

  test("refuses a CONNECT without a valid Archestra token", async () => {
    const { port } = await startProxy();
    const target = "my-resource.services.ai.azure.com:443";
    expect(await connectStatus({ port, target })).toBe(407);
    expect(
      await connectStatus({ port, target, token: "archestra_wrong" }),
    ).toBe(407);
    expect(await connectStatus({ port, target, token: VALID_TOKEN })).toBe(200);
  });

  test("hands Foundry's Claude calls to the Anthropic route, key renamed", async () => {
    const { port, llmProxyCalls } = await startProxy();
    const response = await fetch(
      "https://my-resource.services.ai.azure.com/anthropic/v1/messages?beta=true",
      {
        method: "POST",
        headers: {
          "api-key": "archestra_key",
          "content-type": "application/json",
        },
        body: JSON.stringify({ model: "claude-haiku-5-5" }),
        dispatcher: proxyAgent(port),
      },
    );
    expect(await response.json()).toEqual({ handledBy: "llm-proxy" });
    expect(llmProxyCalls).toEqual([
      expect.objectContaining({
        url: "/v1/anthropic/v1/messages?beta=true",
        body: JSON.stringify({ model: "claude-haiku-5-5" }),
      }),
    ]);
    expect(llmProxyCalls[0].headers["x-api-key"]).toBe("archestra_key");
    expect(llmProxyCalls[0].headers["api-key"]).toBeUndefined();
  });

  test("hands Bedrock model calls to the Bedrock route", async () => {
    const { port, llmProxyCalls } = await startProxy();
    await fetch(
      "https://bedrock-runtime.us-east-1.amazonaws.com/model/us.anthropic.claude-haiku-5-5/invoke-with-response-stream",
      { method: "POST", body: "{}", dispatcher: proxyAgent(port) },
    );
    expect(llmProxyCalls[0].url).toBe(
      "/v1/bedrock/model/us.anthropic.claude-haiku-5-5/invoke-with-response-stream",
    );
  });

  test("reshapes Vertex AI Claude calls for the Anthropic route, with the proxy token as the key", async () => {
    const { port, llmProxyCalls } = await startProxy();
    const response = await fetch(
      "https://us-east5-aiplatform.googleapis.com/v1/projects/my-project/locations/us-east5/publishers/anthropic/models/claude-haiku-5-5:streamRawPredict",
      {
        method: "POST",
        headers: {
          authorization: "Bearer ya29.google-access-token",
          "anthropic-beta": "interleaved-thinking-2025-05-14",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          anthropic_version: "vertex-2023-10-16",
          max_tokens: 10,
          messages: [{ role: "user", content: "hi" }],
        }),
        dispatcher: proxyAgent(port),
      },
    );
    expect(await response.json()).toEqual({ handledBy: "llm-proxy" });
    expect(llmProxyCalls).toHaveLength(1);
    const [call] = llmProxyCalls;
    expect(call.url).toBe("/v1/anthropic/v1/messages");
    expect(JSON.parse(call.body)).toEqual({
      max_tokens: 10,
      messages: [{ role: "user", content: "hi" }],
      model: "claude-haiku-5-5",
      stream: true,
    });
    expect(call.headers.authorization).toBeUndefined();
    expect(call.headers["x-api-key"]).toBe(VALID_TOKEN);
    expect(call.headers["anthropic-version"]).toBe("2023-06-01");
    expect(call.headers["anthropic-beta"]).toBe(
      "interleaved-thinking-2025-05-14",
    );
    expect(call.headers["content-length"]).toBe(
      String(Buffer.byteLength(call.body)),
    );
  });

  test("refuses a Vertex AI call whose body is not JSON", async () => {
    const { port, llmProxyCalls } = await startProxy();
    const response = await fetch(
      "https://aiplatform.googleapis.com/v1/projects/p/locations/global/publishers/anthropic/models/claude-haiku-5-5:rawPredict",
      { method: "POST", body: "not json", dispatcher: proxyAgent(port) },
    );
    expect(response.status).toBe(400);
    expect(llmProxyCalls).toEqual([]);
  });

  test("relays other calls on an opened host to the provider", async () => {
    const origin = await startHttpsServer("my-resource.services.ai.azure.com");
    const { port, llmProxyCalls } = await startProxy({
      origin: {
        host: "127.0.0.1",
        port: (origin.address() as AddressInfo).port,
        ca: authority.certificatePem,
      },
    });
    const response = await fetch(
      "https://my-resource.services.ai.azure.com/anthropic/v1/models",
      { dispatcher: proxyAgent(port) },
    );
    expect(await response.json()).toEqual({
      handledBy: "origin",
      url: "/anthropic/v1/models",
    });
    expect(llmProxyCalls).toEqual([]);
  });

  test("tunnels other hosts without reading them", async () => {
    const target = await startHttpsServer("downloads.example");
    const dialed: Array<{ hostname: string; port: number }> = [];
    const { port, llmProxyCalls } = await startProxy({
      dialTunnel: async (requested) => {
        dialed.push(requested);
        const socket = netConnect({
          host: "127.0.0.1",
          port: (target.address() as AddressInfo).port,
        });
        await once(socket, "connect");
        return socket;
      },
    });
    const response = await fetch("https://downloads.example/latest", {
      dispatcher: proxyAgent(port),
    });
    expect(await response.json()).toEqual({
      handledBy: "origin",
      url: "/latest",
    });
    expect(dialed).toEqual([{ hostname: "downloads.example", port: 443 }]);
    expect(llmProxyCalls).toEqual([]);
  });

  test("refuses a tunnel the dialer refuses", async () => {
    const { port } = await startProxy({
      dialTunnel: async () => {
        throw new ApiError(403, "private");
      },
    });
    expect(
      await connectStatus({
        port,
        target: "internal.example:443",
        token: VALID_TOKEN,
      }),
    ).toBe(403);
  });
});
