import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { type WebSocket as ServerSocket, WebSocket, WebSocketServer } from "ws";
import { attestToolDescription } from "@/archestra-mcp-server/tool-attestation";
import config from "@/config";
import { InteractionModel } from "@/models";
import LlmProviderApiKeyModelLinkModel from "@/models/llm-provider-api-key-model";
import ModelModel from "@/models/model";
import VirtualApiKeyModel from "@/models/virtual-api-key";
import {
  accessGrants,
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
} from "@/test";
import { drainBackgroundWork } from "@/utils/background-work";
import { handleGeminiLiveUpgrade } from "./gemini-live-proxy";

const LIVE_PATH =
  "/v1/gemini/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";

/**
 * The Gemini SDKs' `ai.live.connect()` opens a WebSocket to
 * `<base_url>/ws/…BidiGenerateContent?key=…`. Through Archestra the key is a
 * virtual key: the session opens upstream with the mapped Gemini key once its
 * `setup` names the model, frames pass both ways, and the session is logged.
 */
describe("Gemini Live sessions through the Gemini route", () => {
  let server: Server;
  let origin: string;
  let upstream: WebSocketServer;
  let upstreamConnections: Array<{
    url: string;
    apiKey: string | undefined;
    socket: ServerSocket;
    received: Record<string, unknown>[];
  }>;
  const originalBaseUrl = config.llm.gemini.baseUrl;
  const originalVertex = config.llm.gemini.vertexAi.enabled;

  beforeEach(async () => {
    upstreamConnections = [];
    config.llm.gemini.vertexAi.enabled = false;
    upstream = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    upstream.on("connection", (socket, request) => {
      const connection = {
        url: request.url ?? "",
        apiKey: request.headers["x-goog-api-key"] as string | undefined,
        socket,
        received: [] as Record<string, unknown>[],
      };
      upstreamConnections.push(connection);
      socket.on("message", (data) => {
        const message = JSON.parse(data.toString()) as Record<string, unknown>;
        connection.received.push(message);
        if (message.setup) socket.send(JSON.stringify({ setupComplete: {} }));
        if (message.clientContent) {
          socket.send(
            JSON.stringify({
              serverContent: { modelTurn: { parts: [{ text: "proxy " }] } },
            }),
          );
          socket.send(
            JSON.stringify({
              serverContent: {
                modelTurn: { parts: [{ text: "works" }] },
                turnComplete: true,
              },
              usageMetadata: {
                promptTokenCount: 6,
                responseTokenCount: 2,
                totalTokenCount: 8,
              },
            }),
          );
        }
      });
    });
    await once(upstream, "listening");
    const address = upstream.address();
    if (typeof address !== "object" || !address)
      throw new Error("Missing upstream address");
    config.llm.gemini.baseUrl = `http://127.0.0.1:${address.port}`;

    server = createServer((_request, response) => {
      response.statusCode = 404;
      response.end();
    });
    server.on("upgrade", handleGeminiLiveUpgrade);
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const serverAddress = server.address();
    if (typeof serverAddress !== "object" || !serverAddress)
      throw new Error("Missing server address");
    origin = `ws://127.0.0.1:${serverAddress.port}`;
  });

  afterEach(async () => {
    config.llm.gemini.baseUrl = originalBaseUrl;
    config.llm.gemini.vertexAi.enabled = originalVertex;
    for (const socket of upstream.clients) socket.terminate();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  async function mappedKey(params: {
    organizationId: string;
    makeSecret: (overrides: {
      secret: Record<string, unknown>;
    }) => Promise<{ id: string }>;
    makeLlmProviderApiKey: (
      organizationId: string,
      secretId: string,
      overrides: { provider: "gemini" },
    ) => Promise<{ id: string }>;
  }) {
    const secret = await params.makeSecret({
      secret: { apiKey: "gemini-mapped-key" },
    });
    const providerKey = await params.makeLlmProviderApiKey(
      params.organizationId,
      secret.id,
      { provider: "gemini" },
    );
    const model = await ModelModel.upsert({
      externalId: "gemini/gemini-live-2.5-flash",
      provider: "gemini",
      modelId: "gemini-live-2.5-flash",
      inputModalities: ["text", "audio"],
      outputModalities: ["text", "audio"],
      lastSyncedAt: new Date(),
    });
    await LlmProviderApiKeyModelLinkModel.linkModelsToApiKey(providerKey.id, [
      model.id,
    ]);
    return VirtualApiKeyModel.create({
      organizationId: params.organizationId,
      name: "live",
      ...accessGrants("org"),
      providerApiKeys: [
        { provider: "gemini", providerApiKeyId: providerKey.id },
      ],
    });
  }

  /** Opens a client session; resolves with the socket, or the refusal status. */
  function connect(path: string) {
    const socket = new WebSocket(`${origin}${path}`);
    const received: Record<string, unknown>[] = [];
    socket.on("message", (data: Buffer) => {
      received.push(JSON.parse(data.toString()) as Record<string, unknown>);
    });
    return new Promise<
      | { socket: WebSocket; received: Record<string, unknown>[] }
      | { status: number }
    >((resolve, reject) => {
      socket.once("open", () => resolve({ socket, received }));
      socket.once("unexpected-response", (_request, response) => {
        response.resume();
        resolve({ status: response.statusCode ?? 0 });
      });
      socket.once("error", reject);
    });
  }

  async function until(check: () => boolean) {
    for (let i = 0; i < 200 && !check(); i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    expect(check()).toBe(true);
  }

  test("opens the session upstream with the mapped key, passes frames both ways and logs it", async ({
    makeAgent,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const agent = await makeAgent({ agentType: "llm_proxy", isDefault: true });
    const key = await mappedKey({
      organizationId: agent.organizationId,
      makeSecret,
      makeLlmProviderApiKey,
    });
    const description = attestToolDescription({
      organizationId: agent.organizationId,
      gatewayId: "44f56e01-7167-42c1-88ee-64b566fbc34d",
      advertisedName: "archestra__search_tools",
      kind: "b",
      description: "Search the catalog.",
    });

    const opened = await connect(
      `/v1/gemini/${agent.id}/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=${key.value}`,
    );
    if (!("socket" in opened)) throw new Error(`Refused: ${opened.status}`);
    const { socket, received } = opened;
    socket.send(
      JSON.stringify({
        setup: {
          model: "models/gemini-live-2.5-flash",
          generationConfig: { responseModalities: ["TEXT"] },
          tools: [
            {
              functionDeclarations: [
                { name: "archestra__search_tools", description },
              ],
            },
          ],
        },
      }),
    );
    // Sent before the upstream session exists: held, then forwarded in order.
    socket.send(
      JSON.stringify({
        clientContent: {
          turns: [{ role: "user", parts: [{ text: "Say: proxy works" }] }],
          turnComplete: true,
        },
      }),
    );
    await until(() =>
      received.some(
        (message) =>
          (message.serverContent as { turnComplete?: boolean } | undefined)
            ?.turnComplete,
      ),
    );
    socket.close();
    await once(socket, "close");

    const [connection] = upstreamConnections;
    expect(connection.apiKey).toBe("gemini-mapped-key");
    expect(connection.url).toBe(
      "/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent",
    );
    expect(connection.received.map((message) => Object.keys(message))).toEqual([
      ["setup"],
      ["clientContent"],
    ]);
    const setup = JSON.stringify(connection.received[0]);
    expect(setup).toContain('"model":"models/gemini-live-2.5-flash"');
    expect(setup).toContain("archestra__search_tools");
    expect(setup).not.toContain("[[gwa1.");
    expect(received[0]).toEqual({ setupComplete: {} });

    // The session is logged once the proxy sees the close.
    let rows = await InteractionModel.getAllInteractionsForProfile(agent.id);
    for (let i = 0; i < 100 && rows.length === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      await drainBackgroundWork();
      rows = await InteractionModel.getAllInteractionsForProfile(agent.id);
    }
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      type: "gemini:passthrough",
      model: "gemini-live-2.5-flash",
      inputTokens: 6,
      outputTokens: 2,
    });
    expect(rows[0].response).toMatchObject({
      status: 101,
      body: { turns: 1, text: "proxy works" },
    });
  });

  test("refuses an upgrade without a virtual key before dialing Gemini", async () => {
    const opened = await connect(LIVE_PATH);
    expect(opened).toEqual({ status: 401 });
    expect(upstreamConnections).toHaveLength(0);
  });

  test("closes a session whose first message is not a setup", async ({
    makeAgent,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const agent = await makeAgent({ agentType: "llm_proxy", isDefault: true });
    const key = await mappedKey({
      organizationId: agent.organizationId,
      makeSecret,
      makeLlmProviderApiKey,
    });
    const opened = await connect(
      `/v1/gemini/${agent.id}/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=${key.value}`,
    );
    if (!("socket" in opened)) throw new Error(`Refused: ${opened.status}`);
    opened.socket.send(JSON.stringify({ clientContent: { turns: [] } }));
    const [code] = (await once(opened.socket, "close")) as [number, Buffer];

    expect(code).toBe(1008);
    expect(upstreamConnections).toHaveLength(0);
  });
});
