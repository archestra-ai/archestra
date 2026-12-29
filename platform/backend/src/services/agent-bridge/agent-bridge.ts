import {
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { type RawData, type WebSocket, WebSocketServer } from "ws";
import type { z } from "zod";
import {
  AGENT_BRIDGE_HOST_CHANNEL_PATH,
  AGENT_BRIDGE_HOST_TOKEN_PREFIX,
  AGENT_BRIDGE_PROTOCOL_VERSION,
  AGENT_BRIDGE_RUN_CHANNEL_PATH,
  type AgentBridgePermissionMode,
  HostFrameSchema,
  HostHelloFrameSchema,
  type PlatformHostFrame,
  type PlatformRunFrame,
  RunFrameSchema,
} from "./protocol";

/**
 * The agent bridge (proof of concept): runs coding harnesses on a person's
 * own computer from a platform that cannot reach that computer.
 *
 * State lives in this process only. A restart forgets hosts and runs; a host
 * dials in again by itself, because its token is signed and not stored.
 * A deployment with several replicas would need the host's replica to be
 * found, which this does not do.
 *
 * A host and its runs belong to the person who made the host's token. Nobody
 * else can list them, launch on them, or read their output: a run executes
 * with that person's rights on their computer.
 */
export class AgentBridge {
  private readonly secret: string | null;
  private readonly requestTimeoutMs: number;
  private readonly pingIntervalMs: number;
  private readonly log: AgentBridgeLog;
  private readonly wss = new WebSocketServer({ noServer: true });
  private readonly hosts = new Map<string, ConnectedHost>();
  private readonly runs = new Map<string, RunState>();
  /** SHA-256 of a run token to its run. */
  private readonly runTokens = new Map<string, string>();
  private readonly pending = new Map<string, PendingRequest>();
  private readonly pingTimer: NodeJS.Timeout;

  constructor(options: {
    /** Signs host tokens. Without one, no host can connect. */
    secret: string | null;
    requestTimeoutMs?: number;
    pingIntervalMs?: number;
    log?: AgentBridgeLog;
  }) {
    this.secret = options.secret;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 20_000;
    this.pingIntervalMs = options.pingIntervalMs ?? 30_000;
    this.log = options.log ?? (() => {});
    this.pingTimer = setInterval(() => this.pingAll(), this.pingIntervalMs);
    this.pingTimer.unref();
  }

  /**
   * A token for one host of one person. It carries its own claims, so it
   * works after a restart of the platform. It cannot be revoked yet.
   */
  mintHostToken(params: {
    userId: string;
    organizationId: string;
    name: string;
  }): { hostId: string; token: string } {
    const hostId = randomUUID();
    const claims: HostTokenClaims = {
      h: hostId,
      u: params.userId,
      o: params.organizationId,
      n: params.name,
    };
    const body = Buffer.from(JSON.stringify(claims)).toString("base64url");
    return {
      hostId,
      token: `${AGENT_BRIDGE_HOST_TOKEN_PREFIX}${body}.${this.sign(body)}`,
    };
  }

  listHosts(userId: string): AgentBridgeHostView[] {
    return [...this.hosts.values()]
      .filter((host) => host.userId === userId)
      .map((host) => ({
        id: host.id,
        name: host.name,
        version: host.version,
        platform: host.platform,
        harnesses: host.harnesses,
        workspaces: host.workspaces,
        connectedAt: host.connectedAt.toISOString(),
      }));
  }

  listRuns(userId: string): AgentBridgeRunView[] {
    return [...this.runs.values()]
      .filter((run) => run.userId === userId)
      .map(toRunView);
  }

  async launchRun(params: {
    userId: string;
    hostId: string;
    harness: string;
    workspace: string;
    prompt: string;
    permissionMode: AgentBridgePermissionMode;
    model?: string;
  }): Promise<AgentBridgeRunView> {
    const host = this.requireHost(params.userId, params.hostId);
    const harness = host.harnesses.find((h) => h.name === params.harness);
    if (!harness) {
      throw new AgentBridgeError(
        400,
        `This computer has no harness named "${params.harness}"`,
      );
    }
    if (!harness.available) {
      throw new AgentBridgeError(
        409,
        `"${params.harness}" is not installed on this computer`,
      );
    }

    const runToken = randomBytes(32).toString("hex");
    const run: RunState = {
      id: randomUUID(),
      userId: params.userId,
      hostId: host.id,
      harness: params.harness,
      workspace: params.workspace,
      status: "launching",
      createdAt: new Date(),
      endedAt: null,
      exitCode: null,
      error: null,
      result: null,
      sessionId: null,
      events: [],
      nextSeq: 1,
      channel: null,
      tokenHash: hashToken(runToken),
    };
    this.runs.set(run.id, run);
    this.runTokens.set(run.tokenHash, run.id);

    const result = await this.request(host, (requestId) => ({
      type: "run.launch",
      requestId,
      runId: run.id,
      runToken,
      harness: params.harness,
      workspace: params.workspace,
      prompt: params.prompt,
      permissionMode: params.permissionMode,
      ...(params.model ? { model: params.model } : {}),
    })).catch((error: unknown) => {
      this.endRun(run, "failed", { error: errorMessage(error) });
      throw error;
    });
    if (!result.ok) {
      const message =
        result.error ?? "The computer could not start the harness";
      this.endRun(run, "failed", { error: message });
      throw new AgentBridgeError(409, message);
    }
    // The harness can finish before its launch is confirmed.
    if (run.status === "launching") run.status = "working";
    return toRunView(run);
  }

  /** The run and its events after `after` (a `seq`), oldest first. */
  getRun(params: {
    userId: string;
    runId: string;
    after?: number;
  }): AgentBridgeRunView & { events: AgentBridgeRunEvent[] } {
    const run = this.requireRun(params.userId, params.runId);
    const after = params.after ?? 0;
    return {
      ...toRunView(run),
      events: run.events.filter((event) => event.seq > after),
    };
  }

  /** Sends a follow-up message to a live harness. */
  sendInput(params: { userId: string; runId: string; text: string }): void {
    const run = this.requireRun(params.userId, params.runId);
    if (isEnded(run)) {
      throw new AgentBridgeError(409, "This run has ended");
    }
    if (!run.channel) {
      throw new AgentBridgeError(
        409,
        "This run is not connected right now. Try again in a moment",
      );
    }
    sendFrame<PlatformRunFrame>(run.channel, {
      type: "run.input",
      text: params.text,
    });
    run.status = "working";
  }

  async stopRun(params: {
    userId: string;
    runId: string;
  }): Promise<AgentBridgeRunView> {
    const run = this.requireRun(params.userId, params.runId);
    if (isEnded(run)) return toRunView(run);
    const host = this.requireHost(params.userId, run.hostId);
    const result = await this.request(host, (requestId) => ({
      type: "run.stop",
      requestId,
      runId: run.id,
    }));
    if (!result.ok) {
      throw new AgentBridgeError(
        409,
        result.error ?? "The computer could not stop the run",
      );
    }
    if (!isEnded(run)) this.endRun(run, "stopped", {});
    return toRunView(run);
  }

  /** True when the path is one of the bridge's channels. */
  ownsUpgradePath(pathname: string): boolean {
    return (
      pathname === AGENT_BRIDGE_HOST_CHANNEL_PATH ||
      pathname === AGENT_BRIDGE_RUN_CHANNEL_PATH
    );
  }

  /** Authenticates a channel before the WebSocket handshake completes. */
  handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    const pathname = (request.url ?? "").split("?")[0];
    const token = bearerToken(request);
    if (pathname === AGENT_BRIDGE_HOST_CHANNEL_PATH) {
      const claims = token ? this.verifyHostToken(token) : null;
      if (!claims) return refuseUpgrade(socket);
      this.wss.handleUpgrade(request, socket, head, (ws) =>
        this.acceptHost(ws, claims),
      );
      return;
    }
    if (pathname === AGENT_BRIDGE_RUN_CHANNEL_PATH) {
      const runId = token ? this.runTokens.get(hashToken(token)) : undefined;
      const run = runId ? this.runs.get(runId) : undefined;
      if (!run) return refuseUpgrade(socket);
      this.wss.handleUpgrade(request, socket, head, (ws) =>
        this.acceptRunChannel(ws, run),
      );
      return;
    }
    refuseUpgrade(socket);
  }

  /** Closes every channel. Runs on the hosts keep going. */
  close(): void {
    clearInterval(this.pingTimer);
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new AgentBridgeError(503, "The platform is stopping"));
    }
    this.pending.clear();
    for (const client of this.wss.clients) client.terminate();
    this.wss.close();
  }

  private acceptHost(ws: WebSocket, claims: HostTokenClaims): void {
    // A host that never says hello holds a socket for nothing.
    const helloTimer = setTimeout(() => ws.close(4000, "no hello"), 10_000);
    let host: ConnectedHost | null = null;

    ws.on("message", (data) => {
      const frame = parseFrame(data);
      if (!host) {
        const hello = HostHelloFrameSchema.safeParse(frame);
        if (!hello.success) return ws.close(4001, "invalid hello");
        if (hello.data.protocol !== AGENT_BRIDGE_PROTOCOL_VERSION) {
          return ws.close(4002, "unsupported protocol version");
        }
        clearTimeout(helloTimer);
        host = this.registerHost(ws, claims, hello.data);
        return;
      }
      const parsed = HostFrameSchema.safeParse(frame);
      if (!parsed.success) {
        this.log("warn", "Agent bridge host sent an invalid frame", {
          hostId: host.id,
        });
        return;
      }
      this.onHostFrame(host, parsed.data);
    });
    ws.on("close", () => {
      clearTimeout(helloTimer);
      if (host && this.hosts.get(host.id) === host) {
        this.hosts.delete(host.id);
        this.log("info", "Agent bridge host disconnected", {
          hostId: host.id,
        });
      }
    });
    ws.on("error", () => ws.terminate());
  }

  private registerHost(
    ws: WebSocket,
    claims: HostTokenClaims,
    hello: z.infer<typeof HostHelloFrameSchema>,
  ): ConnectedHost {
    // One connection per host: a second one replaces the first.
    this.hosts.get(claims.h)?.ws.close(4003, "replaced by a new connection");
    const host: ConnectedHost = {
      id: claims.h,
      userId: claims.u,
      organizationId: claims.o,
      name: hello.name,
      version: hello.version,
      platform: hello.platform,
      harnesses: hello.harnesses,
      workspaces: hello.workspaces,
      connectedAt: new Date(),
      ws,
      alive: true,
    };
    ws.on("pong", () => {
      host.alive = true;
    });
    this.hosts.set(host.id, host);

    // The host owns whether a harness process is alive. A run it no longer
    // lists ended while the host was away.
    const live = new Set(hello.runs);
    for (const run of this.runs.values()) {
      if (run.hostId === host.id && !isEnded(run) && !live.has(run.id)) {
        this.endRun(run, "failed", {
          error: "The harness is no longer running on the computer",
        });
      }
    }
    sendFrame<PlatformHostFrame>(ws, { type: "host.welcome", hostId: host.id });
    this.log("info", "Agent bridge host connected", {
      hostId: host.id,
      name: host.name,
    });
    return host;
  }

  private onHostFrame(
    host: ConnectedHost,
    frame: z.infer<typeof HostFrameSchema>,
  ): void {
    if (frame.type === "run.exited") {
      const run = this.runs.get(frame.runId);
      if (!run || run.hostId !== host.id || isEnded(run)) return;
      const failed = frame.exitCode !== 0 || Boolean(frame.error);
      this.endRun(run, failed ? "failed" : "exited", {
        exitCode: frame.exitCode,
        error: failed
          ? (frame.error ??
            (frame.signal
              ? `The harness was stopped by ${frame.signal}`
              : `The harness exited with code ${frame.exitCode}`))
          : null,
      });
      return;
    }
    const pending = this.pending.get(frame.requestId);
    if (!pending || pending.hostId !== host.id) return;
    this.pending.delete(frame.requestId);
    clearTimeout(pending.timer);
    pending.resolve({ ok: frame.ok, error: frame.error });
  }

  private acceptRunChannel(ws: WebSocket, run: RunState): void {
    run.channel?.close(4003, "replaced by a new connection");
    run.channel = ws;
    sendFrame<PlatformRunFrame>(ws, {
      type: "run.attached",
      resumeFrom: run.nextSeq,
    });
    ws.on("message", (data) => {
      const parsed = RunFrameSchema.safeParse(parseFrame(data));
      if (!parsed.success) return;
      const frame = parsed.data;
      // A host resends what it could not confirm; keep each event once.
      if (frame.seq < run.nextSeq) return;
      run.nextSeq = frame.seq + 1;
      const at = new Date().toISOString();
      if (frame.type === "run.output") {
        pushEvent(run, {
          seq: frame.seq,
          at,
          kind: frame.stream,
          data: frame.data,
        });
        return;
      }
      if (frame.sessionId) run.sessionId = frame.sessionId;
      if (frame.result !== undefined) run.result = frame.result;
      if (!isEnded(run)) run.status = frame.state;
      pushEvent(run, {
        seq: frame.seq,
        at,
        kind: "turn",
        state: frame.state,
        ...(frame.result !== undefined ? { result: frame.result } : {}),
        ...(frame.isError !== undefined ? { isError: frame.isError } : {}),
      });
    });
    ws.on("close", () => {
      if (run.channel === ws) run.channel = null;
    });
    ws.on("error", () => ws.terminate());
  }

  private request(
    host: ConnectedHost,
    build: (requestId: string) => PlatformHostFrame,
  ): Promise<{ ok: boolean; error?: string }> {
    const requestId = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(
          new AgentBridgeError(504, "The computer did not answer in time"),
        );
      }, this.requestTimeoutMs);
      this.pending.set(requestId, {
        hostId: host.id,
        resolve,
        reject,
        timer,
      });
      sendFrame(host.ws, build(requestId));
    });
  }

  private endRun(
    run: RunState,
    status: "exited" | "failed" | "stopped",
    outcome: { exitCode?: number | null; error?: string | null },
  ): void {
    run.status = status;
    run.endedAt = new Date();
    run.exitCode = outcome.exitCode ?? null;
    run.error = outcome.error ?? null;
    // The exit comes on the host channel and the last output on the run
    // channel, in no fixed order: keep the run channel usable for a while.
    setTimeout(() => {
      this.runTokens.delete(run.tokenHash);
      run.channel?.close(1000, "run ended");
    }, RUN_CHANNEL_LINGER_MS).unref();
  }

  private requireHost(userId: string, hostId: string): ConnectedHost {
    const host = this.hosts.get(hostId);
    // A host of another person answers like a missing one.
    if (!host || host.userId !== userId) {
      throw new AgentBridgeError(
        404,
        "This computer is not connected. Start the agent bridge on it and try again",
      );
    }
    return host;
  }

  private requireRun(userId: string, runId: string): RunState {
    const run = this.runs.get(runId);
    if (!run || run.userId !== userId) {
      throw new AgentBridgeError(404, "Run not found");
    }
    return run;
  }

  private verifyHostToken(token: string): HostTokenClaims | null {
    if (!this.secret) return null;
    if (!token.startsWith(AGENT_BRIDGE_HOST_TOKEN_PREFIX)) return null;
    const [body, signature, ...rest] = token
      .slice(AGENT_BRIDGE_HOST_TOKEN_PREFIX.length)
      .split(".");
    if (!body || !signature || rest.length > 0) return null;
    const expected = Buffer.from(this.sign(body));
    const given = Buffer.from(signature);
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) {
      return null;
    }
    try {
      const claims = JSON.parse(Buffer.from(body, "base64url").toString());
      if (
        typeof claims?.h !== "string" ||
        typeof claims.u !== "string" ||
        typeof claims.o !== "string"
      ) {
        return null;
      }
      return claims as HostTokenClaims;
    } catch {
      return null;
    }
  }

  private sign(body: string): string {
    if (!this.secret) {
      throw new AgentBridgeError(
        503,
        "This deployment has no auth secret, so it cannot connect computers",
      );
    }
    return createHmac("sha256", this.secret)
      .update(`agent-bridge-host-token:${body}`)
      .digest("base64url");
  }

  private pingAll(): void {
    for (const host of this.hosts.values()) {
      if (!host.alive) {
        host.ws.terminate();
        continue;
      }
      host.alive = false;
      host.ws.ping();
    }
  }
}

/** An error with the HTTP status a route should answer with. */
export class AgentBridgeError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "AgentBridgeError";
  }
}

export type AgentBridgeLog = (
  level: "info" | "warn",
  message: string,
  fields: Record<string, unknown>,
) => void;

export type AgentBridgeRunStatus =
  | "launching"
  | "working"
  | "idle"
  | "exited"
  | "failed"
  | "stopped";

export type AgentBridgeRunEvent =
  | { seq: number; at: string; kind: "stdout" | "stderr"; data: string }
  | {
      seq: number;
      at: string;
      kind: "turn";
      state: "working" | "idle";
      result?: string;
      isError?: boolean;
    };

export interface AgentBridgeHostView {
  id: string;
  name: string;
  version: string;
  platform: string;
  harnesses: Array<{ name: string; available: boolean }>;
  workspaces: string[];
  connectedAt: string;
}

export interface AgentBridgeRunView {
  id: string;
  hostId: string;
  harness: string;
  workspace: string;
  status: AgentBridgeRunStatus;
  createdAt: string;
  endedAt: string | null;
  exitCode: number | null;
  error: string | null;
  /** Final text of the latest finished turn. */
  result: string | null;
  /** The harness's own session id, to resume it by hand on the computer. */
  sessionId: string | null;
  /** The `seq` of the newest event; pass it as `after` to read on. */
  lastSeq: number;
}

/** Events kept per run. Older ones are dropped; `seq` still tells the gap. */
const MAX_EVENTS_PER_RUN = 5000;

/** How long an ended run still takes its last output. */
const RUN_CHANNEL_LINGER_MS = 60_000;

interface HostTokenClaims {
  /** Host id. */
  h: string;
  /** Owner's user id. */
  u: string;
  /** Owner's organization id. */
  o: string;
  /** Name the token was made for. */
  n?: string;
}

interface ConnectedHost {
  id: string;
  userId: string;
  organizationId: string;
  name: string;
  version: string;
  platform: string;
  harnesses: Array<{ name: string; available: boolean }>;
  workspaces: string[];
  connectedAt: Date;
  ws: WebSocket;
  alive: boolean;
}

interface RunState {
  id: string;
  userId: string;
  hostId: string;
  harness: string;
  workspace: string;
  status: AgentBridgeRunStatus;
  createdAt: Date;
  endedAt: Date | null;
  exitCode: number | null;
  error: string | null;
  result: string | null;
  sessionId: string | null;
  events: AgentBridgeRunEvent[];
  nextSeq: number;
  channel: WebSocket | null;
  tokenHash: string;
}

interface PendingRequest {
  hostId: string;
  resolve: (result: { ok: boolean; error?: string }) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

function toRunView(run: RunState): AgentBridgeRunView {
  return {
    id: run.id,
    hostId: run.hostId,
    harness: run.harness,
    workspace: run.workspace,
    status: run.status,
    createdAt: run.createdAt.toISOString(),
    endedAt: run.endedAt?.toISOString() ?? null,
    exitCode: run.exitCode,
    error: run.error,
    result: run.result,
    sessionId: run.sessionId,
    lastSeq: run.nextSeq - 1,
  };
}

function isEnded(run: RunState): boolean {
  return (
    run.status === "exited" ||
    run.status === "failed" ||
    run.status === "stopped"
  );
}

function pushEvent(run: RunState, event: AgentBridgeRunEvent): void {
  run.events.push(event);
  if (run.events.length > MAX_EVENTS_PER_RUN) {
    run.events.splice(0, run.events.length - MAX_EVENTS_PER_RUN);
  }
}

function sendFrame<T>(ws: WebSocket, frame: T): void {
  ws.send(JSON.stringify(frame));
}

function parseFrame(data: RawData): unknown {
  try {
    return JSON.parse(data.toString());
  } catch {
    return null;
  }
}

function bearerToken(request: IncomingMessage): string | null {
  const header = request.headers.authorization;
  if (!header?.startsWith("Bearer ")) return null;
  return header.slice("Bearer ".length).trim() || null;
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function refuseUpgrade(socket: Duplex): void {
  socket.write(
    "HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
  );
  socket.destroy();
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
