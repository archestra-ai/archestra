import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { type RawData, WebSocket, WebSocketServer } from "ws";
import {
  getVertexAccessToken,
  getVertexProject,
  getVertexRestHost,
  resolveVertexLocation,
} from "@/clients/gemini-client";
import config from "@/config";
import logger from "@/logging";
import { LlmProviderApiKeyModel } from "@/models";
import { LimitValidationService } from "@/models/limit";
import ModelModel from "@/models/model";
import ProxyRequestContextModel from "@/models/proxy-request-context";
import { getGuardrailsDeploymentFromSnapshot } from "@/services/guardrails-deployment";
import { ApiError } from "@/types";
import { selectModelRouterCredential } from "../model-router-access";
import {
  type PassthroughIdentity,
  recordPassthroughSession,
} from "../passthrough-log";
import {
  authenticateModelRouterBearer,
  ensureModelRouterAgentAccess,
  getMappedProviders,
  getModelRouterAgent,
} from "../routes/model-router";
import { removeMarkersFromBody } from "../utils/gateway-tool-declarations";
import {
  callerIdentity,
  isWebSocketHandshake,
  refuse,
} from "./openai-realtime-proxy";

/**
 * Gemini Live API sessions through the Gemini route.
 *
 * `ai.live.connect()` in the Gemini SDKs, pointed at Archestra, opens a
 * WebSocket to `<base_url>/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent`
 * with the key in `?key=`. The upgrade is admitted with that virtual key (or
 * LLM OAuth token); the session's first frame, `setup`, names the model. Then
 * the virtual key's Gemini connection is chosen, the caller's limits are
 * checked, and the session opens upstream:
 *
 * - on the Gemini API, with the connection's key;
 * - on Vertex AI (Vertex AI mode), as the connection's Google identity, with
 *   the model named as Vertex AI names it.
 *
 * Frames then pass unchanged both ways. The gateway's tool markers are taken
 * out of `setup`. The session is logged as one `gemini:passthrough` row when
 * it ends, with its setup, its turns, the text it returned and the tokens
 * Gemini reported. Like other pass-through calls it is not priced: a hard
 * budget refuses it, as do throughput limits and enforced Guardrails, which
 * cannot meter it or review its tool calls.
 */

const LIVE_PATH =
  /^\/v1\/gemini(?:\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}))?\/ws\/google\.ai\.generativelanguage\.(v1alpha|v1beta)\.GenerativeService\.BidiGenerateContent$/i;
const MAX_FRAME_BYTES = 16 * 1024 * 1024;
const HANDSHAKE_TIMEOUT_MS = 15_000;
/** How long a client has to send `setup` once its socket is open. */
const SETUP_TIMEOUT_MS = 15_000;
/** Bounds a session nobody uses. */
const IDLE_TIMEOUT_MS = 30 * 60_000;
/** The client frames kept while the upstream session opens. */
const MAX_HELD_BYTES = MAX_FRAME_BYTES;
/** The returned text one logged session keeps. */
const MAX_LOGGED_TEXT_CHARS = 64 * 1024;
/** Model ids reach an upstream URL or resource name: only id characters pass. */
const MODEL_ID = /^[\w.@-]+$/;

const acceptor = new WebSocketServer({
  noServer: true,
  maxPayload: MAX_FRAME_BYTES,
  perMessageDeflate: false,
});

/** Whether an upgrade path is a Gemini Live session. */
export function isGeminiLivePath(pathname: string): boolean {
  return LIVE_PATH.test(pathname);
}

export function handleGeminiLiveUpgrade(
  request: IncomingMessage,
  socket: Duplex,
  head: Buffer,
): void {
  admit(request, socket, head).catch((error: unknown) => {
    const status = error instanceof ApiError ? error.statusCode : 500;
    if (status >= 500)
      logger.error({ error }, "Gemini Live upgrade failed unexpectedly");
    refuse(
      socket,
      status,
      error instanceof ApiError
        ? error.message
        : "Gemini Live session could not be opened.",
    );
  });
}

/** Authenticates the upgrade, then accepts it and waits for `setup`. */
async function admit(request: IncomingMessage, socket: Duplex, head: Buffer) {
  const url = new URL(request.url ?? "/", "http://archestra.local");
  const match = LIVE_PATH.exec(url.pathname);
  if (!match) throw new ApiError(404, "Not found.");
  if (!isWebSocketHandshake(request))
    throw new ApiError(400, "Invalid WebSocket handshake.");
  const [, agentId, apiVersion] = match;
  const header = request.headers["x-goog-api-key"];
  const token =
    url.searchParams.get("key") ??
    (typeof header === "string" ? header : undefined) ??
    request.headers.authorization?.match(/^Bearer\s+(.+)$/i)?.[1];
  const auth = await authenticateModelRouterBearer({
    authorization: token ? `Bearer ${token.trim()}` : undefined,
    ip: request.socket.remoteAddress ?? "",
  });
  const agent = await getModelRouterAgent(agentId);
  await ensureModelRouterAgentAccess({ agent, auth });
  if (!getMappedProviders(auth).has("gemini"))
    throw new ApiError(
      400,
      "The virtual key is not mapped to a Gemini connection.",
    );

  acceptor.handleUpgrade(request, socket, head, (client) => {
    openSession({
      client,
      auth,
      agent,
      apiVersion: apiVersion.toLowerCase(),
    }).catch((error: unknown) => {
      if (!(error instanceof ApiError))
        logger.error({ error }, "Gemini Live session failed to open");
      closeClient(
        client,
        error instanceof ApiError && error.statusCode < 500 ? 1008 : 1011,
        error instanceof ApiError
          ? error.message
          : "Gemini Live session could not be opened.",
      );
    });
  });
}

async function openSession(params: {
  client: WebSocket;
  auth: Awaited<ReturnType<typeof authenticateModelRouterBearer>>;
  agent: Awaited<ReturnType<typeof getModelRouterAgent>>;
  apiVersion: string;
}) {
  const { client, auth, agent } = params;
  const startedAt = Date.now();
  let closed = false;
  client.on("close", () => {
    closed = true;
  });
  // One listener from the start: frames can arrive in the same read as
  // `setup`, and each waits here until the upstream session is open.
  const { setup, held, hold } = await firstFrame(client);

  const model = modelIdOf(setup.model);
  const credential = await selectModelRouterCredential({
    auth,
    resolution: {
      provider: "gemini",
      modelId: model,
      requestedModel: model,
      supportedEndpoints: null,
    },
  });
  if (credential.kind === "denied") throw credential.error;
  const identity = callerIdentity(auth);
  const requestContext = await ProxyRequestContextModel.readForProxy({
    organizationId: agent.organizationId,
    provider: "gemini",
    modelId: model,
    agentId: agent.id,
    environmentId: agent.environmentId,
    limitVirtualKeyId: identity.virtualKeyId,
    llmOauthClientId: identity.authenticatedApp?.id,
    userId: identity.userId,
    teamMemberUserId: identity.userId ?? null,
    billingTeamId: identity.billingTeamId,
    virtualKeyId: identity.virtualKeyId,
    oauthClientId: identity.authenticatedApp?.id,
  });
  if (requestContext.throughputRules.length > 0)
    throw new ApiError(
      400,
      "Gemini Live sessions are not available while throughput limits apply to this caller.",
    );
  const guardrails = await getGuardrailsDeploymentFromSnapshot({
    row: requestContext.guardrails,
  });
  if (guardrails.active)
    throw new ApiError(
      403,
      "Gemini Live sessions are not available while Guardrails are enforced: Guardrails cannot review a live session's tool calls.",
    );
  // Not priced, like other pass-through calls: a hard budget refuses it.
  const violation = await LimitValidationService.checkLimitsBeforeRequest({
    unmeteredOperation: true,
    allowUnattributed: !!identity.serviceAccountId,
    agentId: agent.id,
    agent,
    userId: identity.userId,
    virtualKeyId: identity.virtualKeyId,
    llmOauthClientId: identity.authenticatedApp?.id,
    billingTeamId: identity.billingTeamId,
    teamMemberUserId: identity.userId ?? null,
    snapshot: requestContext,
  });
  if (violation) throw new ApiError(402, violation[1]);
  await ModelModel.assertAvailable({ provider: "gemini", modelId: model });

  removeMarkersFromBody(setup);
  const upstreamTarget = config.llm.gemini.vertexAi.enabled
    ? await vertexTarget({
        providerApiKeyId: credential.mappedApiKey.providerApiKeyId,
        model,
      })
    : geminiApiTarget({
        apiKey: credential.apiKey,
        baseUrl: credential.mappedApiKey.baseUrl,
        apiVersion: params.apiVersion,
        model,
      });
  if (closed) return;

  const upstream = new WebSocket(upstreamTarget.url, {
    headers: upstreamTarget.headers,
    handshakeTimeout: HANDSHAKE_TIMEOUT_MS,
    maxPayload: MAX_FRAME_BYTES,
    perMessageDeflate: false,
  });
  await new Promise<void>((resolve, reject) => {
    upstream.once("open", () => resolve());
    upstream.once("unexpected-response", (_request, response) => {
      const status = response.statusCode ?? 502;
      response.resume();
      reject(
        new ApiError(
          502,
          status === 401 || status === 403
            ? "Gemini rejected the connection's credential."
            : `Gemini refused the live session (${status}).`,
        ),
      );
    });
    upstream.once("error", (error) =>
      reject(new ApiError(502, `Gemini Live is unreachable: ${error.message}`)),
    );
  });
  if (closed) {
    upstream.terminate();
    return;
  }

  const log = new LiveSessionLog({
    identity: { ...identity, agent } satisfies PassthroughIdentity,
    startedAt,
    path: `/ws/google.ai.generativelanguage.${params.apiVersion}.GenerativeService.BidiGenerateContent`,
    model,
    setup: { ...setup, model: `models/${model}` },
  });
  upstream.send(
    JSON.stringify({
      setup: { ...setup, model: upstreamTarget.setupModel },
    }),
  );
  client.off("message", hold);
  for (const frame of held)
    upstream.send(frame.data, { binary: frame.isBinary });
  bridge({ client, upstream, log });
}

/**
 * The session's `setup`, and the listener that keeps every later frame in
 * `held` until the caller removes it.
 */
function firstFrame(client: WebSocket): Promise<{
  setup: Record<string, unknown> & { model?: unknown };
  held: Array<{ data: RawData; isBinary: boolean }>;
  hold: (data: RawData, isBinary: boolean) => void;
}> {
  return new Promise((resolve, reject) => {
    const held: Array<{ data: RawData; isBinary: boolean }> = [];
    let heldBytes = 0;
    let setupSeen = false;
    const timer = setTimeout(
      () => reject(new ApiError(400, "No setup message was sent.")),
      SETUP_TIMEOUT_MS,
    );
    const hold = (data: RawData, isBinary: boolean) => {
      if (setupSeen) {
        heldBytes += rawDataBytes(data);
        if (heldBytes > MAX_HELD_BYTES) {
          closeClient(client, 1009, "Too much sent before the session opened.");
          return;
        }
        held.push({ data, isBinary });
        return;
      }
      setupSeen = true;
      clearTimeout(timer);
      const message = parseFrame(data) as { setup?: unknown } | undefined;
      if (!message || !isRecord(message.setup)) {
        reject(new ApiError(400, "The first message must be a setup message."));
        return;
      }
      resolve({ setup: message.setup, held, hold });
    };
    client.on("message", hold);
    client.once("close", () => {
      clearTimeout(timer);
      reject(new ApiError(400, "The client left before its setup."));
    });
  });
}

/** `models/gemini-live-2.5-flash`, a Vertex AI resource name or a bare id. */
function modelIdOf(value: unknown): string {
  const model =
    typeof value === "string" ? value.trim().split("/").at(-1) : undefined;
  if (!model || !MODEL_ID.test(model))
    throw new ApiError(400, "setup.model must name a Gemini model.");
  return model;
}

interface UpstreamTarget {
  url: string;
  headers: Record<string, string>;
  setupModel: string;
}

function geminiApiTarget(params: {
  apiKey: string | undefined;
  baseUrl: string | null | undefined;
  apiVersion: string;
  model: string;
}): UpstreamTarget {
  if (!params.apiKey)
    throw new ApiError(401, "The mapped Gemini connection has no key to send.");
  const url = new URL(
    `${(params.baseUrl ?? config.llm.gemini.baseUrl).replace(/\/+$/, "")}/ws/google.ai.generativelanguage.${params.apiVersion}.GenerativeService.BidiGenerateContent`,
  );
  url.protocol = url.protocol === "http:" ? "ws:" : "wss:";
  return {
    url: url.toString(),
    headers: { "x-goog-api-key": params.apiKey },
    setupModel: `models/${params.model}`,
  };
}

/** Vertex AI's Live endpoint, as the connection's Google identity. */
async function vertexTarget(params: {
  providerApiKeyId: string;
  model: string;
}): Promise<UpstreamTarget> {
  const settings =
    (await LlmProviderApiKeyModel.findById(params.providerApiKeyId))
      ?.vertexAiSettings ?? null;
  const project = getVertexProject(settings);
  if (!project)
    throw new ApiError(
      500,
      "Vertex AI is enabled but no Google Cloud project is set.",
    );
  const location = resolveVertexLocation(params.model, settings);
  const url = new URL(
    `${getVertexRestHost(location)}/ws/google.cloud.aiplatform.v1beta1.LlmBidiService/BidiGenerateContent`,
  );
  url.protocol = "wss:";
  return {
    url: url.toString(),
    headers: {
      authorization: `Bearer ${await getVertexAccessToken(settings)}`,
    },
    setupModel: `projects/${project}/locations/${location}/publishers/google/models/${params.model}`,
  };
}

/** Pipes frames both ways; the upstream's messages feed the session log. */
function bridge(params: {
  client: WebSocket;
  upstream: WebSocket;
  log: LiveSessionLog;
}) {
  const { client, upstream, log } = params;
  let idle: NodeJS.Timeout | undefined;
  const touch = () => {
    clearTimeout(idle);
    idle = setTimeout(() => close(1000, "Idle session"), IDLE_TIMEOUT_MS);
  };
  let done = false;
  const close = (code: number, reason: string) => {
    if (done) return;
    done = true;
    clearTimeout(idle);
    log.finish({ code, reason });
    closeClient(client, code, reason);
    if (upstream.readyState === WebSocket.OPEN) upstream.close(1000);
    else upstream.terminate();
  };
  touch();
  client.on("message", (data, isBinary) => {
    touch();
    if (upstream.readyState === WebSocket.OPEN)
      upstream.send(data, { binary: isBinary });
  });
  upstream.on("message", (data, isBinary) => {
    touch();
    log.observe(data);
    if (client.readyState === WebSocket.OPEN)
      client.send(data, { binary: isBinary });
  });
  client.on("close", () => close(1000, "Client closed"));
  upstream.on("close", (code, reason) =>
    close(validCloseCode(code), reason.toString().slice(0, 120)),
  );
  client.on("error", (error) => {
    logger.warn({ error }, "Gemini Live client socket error");
    close(1011, "Client error");
  });
  upstream.on("error", (error) => {
    logger.warn({ error }, "Gemini Live upstream socket error");
    close(1011, "Upstream error");
  });
}

/** What one session logs: its setup, its turns, its text and its tokens. */
class LiveSessionLog {
  private turns = 0;
  private text = "";
  private truncated = false;
  private input: number | undefined;
  private output: number | undefined;
  private finished = false;

  constructor(
    private readonly params: {
      identity: PassthroughIdentity;
      startedAt: number;
      path: string;
      model: string;
      setup: unknown;
    },
  ) {}

  observe(data: RawData): void {
    const message = parseFrame(data);
    if (!message) return;
    const content = message.serverContent;
    if (isRecord(content)) {
      if (content.turnComplete === true) this.turns += 1;
      const parts = isRecord(content.modelTurn)
        ? content.modelTurn.parts
        : undefined;
      if (Array.isArray(parts))
        for (const part of parts)
          if (isRecord(part) && typeof part.text === "string" && !part.thought)
            this.append(part.text);
      const transcript = content.outputTranscription;
      if (isRecord(transcript) && typeof transcript.text === "string")
        this.append(transcript.text);
    }
    const usage = message.usageMetadata;
    if (isRecord(usage)) {
      const prompt = usage.promptTokenCount;
      const response = usage.responseTokenCount ?? usage.candidatesTokenCount;
      if (typeof prompt === "number") this.input = (this.input ?? 0) + prompt;
      if (typeof response === "number")
        this.output = (this.output ?? 0) + response;
    }
  }

  /** Logs the session once, with how it closed. */
  finish(close: { code: number; reason: string }): void {
    if (this.finished) return;
    this.finished = true;
    recordPassthroughSession({
      provider: "gemini",
      identity: this.params.identity,
      startedAt: this.params.startedAt,
      path: this.params.path,
      requestBody: { model: this.params.model, setup: this.params.setup },
      status: 101,
      responseBody: {
        turns: this.turns,
        text: this.text,
        close,
        ...(this.truncated ? { text_truncated: true } : {}),
        usageMetadata: {
          ...(this.input !== undefined ? { promptTokenCount: this.input } : {}),
          ...(this.output !== undefined
            ? { candidatesTokenCount: this.output }
            : {}),
        },
      },
    });
  }

  private append(text: string): void {
    if (this.truncated) return;
    const room = MAX_LOGGED_TEXT_CHARS - this.text.length;
    if (text.length > room) {
      this.text += text.slice(0, room);
      this.truncated = true;
      return;
    }
    this.text += text;
  }
}

function closeClient(client: WebSocket, code: number, reason: string) {
  if (
    client.readyState === WebSocket.OPEN ||
    client.readyState === WebSocket.CONNECTING
  )
    // A close reason is at most 123 bytes.
    client.close(code, Buffer.from(reason).subarray(0, 123).toString());
}

/** Codes a server may send; reserved ones (1005, 1006, 1015) become 1011. */
function validCloseCode(code: number): number {
  return (code >= 1000 && code <= 1003) ||
    (code >= 1007 && code <= 1014) ||
    (code >= 3000 && code <= 4999)
    ? code
    : 1011;
}

function parseFrame(data: RawData): Record<string, unknown> | undefined {
  try {
    const text = Array.isArray(data)
      ? Buffer.concat(data).toString("utf8")
      : Buffer.from(data as ArrayBuffer).toString("utf8");
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rawDataBytes(data: RawData): number {
  if (Array.isArray(data))
    return data.reduce((sum, chunk) => sum + chunk.length, 0);
  return data instanceof ArrayBuffer ? data.byteLength : data.length;
}
