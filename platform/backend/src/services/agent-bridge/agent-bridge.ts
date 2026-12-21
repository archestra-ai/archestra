import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { type RawData, type WebSocket, WebSocketServer } from "ws";
import type { z } from "zod";
import {
  AGENT_BRIDGE_HOST_CHANNEL_PATH,
  AGENT_BRIDGE_HOST_TOKEN_PREFIX,
  AGENT_BRIDGE_PROTOCOL_VERSION,
  AGENT_BRIDGE_RUN_CHANNEL_PATH,
  AGENT_BRIDGE_RUN_TOKEN_PREFIX,
  type AgentBridgeAgentRun,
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
 * Two kinds of runs share the channels. A person starts one by hand in a
 * folder they name. An Agent run is a turn of a durable Agent Runtime run
 * (`services/agent-runtime/backends/computer.ts`): the platform's database
 * owns it, so after a restart `adoptAgentRun` takes it back and the host
 * sends its output again.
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
  /** Host id to its Agent runs that were stopped while it was away. */
  private readonly stopOnReturn = new Map<string, Set<string>>();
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
      token: `${AGENT_BRIDGE_HOST_TOKEN_PREFIX}${body}.${this.sign("host", body)}`,
    };
  }

  listHosts(userId: string): AgentBridgeHostView[] {
    return [...this.hosts.values()]
      .filter((host) => host.userId === userId)
      .map(toHostView);
  }

  /** A connected computer by its id. It checks no owner: do not show it. */
  findHost(hostId: string): AgentBridgeHostView | null {
    const host = this.hosts.get(hostId);
    return host ? toHostView(host) : null;
  }

  /** The runs the person started by hand; Agent runs have their own pages. */
  listRuns(userId: string): AgentBridgeRunView[] {
    return [...this.runs.values()]
      .filter((run) => run.userId === userId && !run.isAgentRun)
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
    return this.startRun({
      ...params,
      runId: randomUUID(),
      isAgentRun: false,
      work: {
        workspace: params.workspace,
        permissionMode: params.permissionMode,
      },
    });
  }

  /**
   * Starts one turn of an Agent run. The caller names the run, so it can ask
   * for it again after a restart. The run is kept until `forgetRun`.
   */
  async launchAgentRun(params: {
    userId: string;
    hostId: string;
    runId: string;
    harness: string;
    prompt: string;
    model?: string;
    agentRun: AgentBridgeAgentRun;
  }): Promise<void> {
    await this.startRun({
      ...params,
      workspace: params.agentRun.folder,
      isAgentRun: true,
      work: { agentRun: params.agentRun },
    });
  }

  /**
   * Takes back an Agent run that this process does not know, after a restart.
   * The caller vouches for its owner and computer. The host sends the run's
   * output again; a run the computer no longer has ends as lost.
   */
  adoptAgentRun(params: {
    userId: string;
    hostId: string;
    runId: string;
  }): void {
    if (this.runs.has(params.runId)) return;
    const run = newRun({
      id: params.runId,
      userId: params.userId,
      hostId: params.hostId,
      // The run's own token names it once the host attaches the run channel.
      harness: "",
      workspace: "",
      isAgentRun: true,
    });
    run.status = "working";
    this.runs.set(run.id, run);
    const host = this.hosts.get(run.hostId);
    if (host && !host.runsAtHello.has(run.id)) this.loseRun(run);
  }

  /**
   * Drops an Agent run whose outcome is stored. Until then the host keeps its
   * output, so a restart in between loses nothing.
   */
  forgetRun(params: { userId: string; runId: string }): void {
    const run = this.runs.get(params.runId);
    if (!run || run.userId !== params.userId) return;
    this.runs.delete(run.id);
    clearTimeout(run.exitTimer);
    const host = this.hosts.get(run.hostId);
    if (host) {
      host.runsAtHello.delete(run.id);
      sendFrame<PlatformHostFrame>(host.ws, {
        type: "run.exited.ack",
        runId: run.id,
      });
    }
    run.channel?.close(1000, "run ended");
    notify(run);
  }

  /** Calls `onChange` after each change of the run, until the returned stop. */
  watchRun(params: {
    userId: string;
    runId: string;
    onChange: () => void;
  }): () => void {
    const run = this.requireRun(params.userId, params.runId);
    run.listeners.add(params.onChange);
    return () => run.listeners.delete(params.onChange);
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
    const harness = this.hosts
      .get(run.hostId)
      ?.harnesses.find((h) => h.name === run.harness);
    if (harness?.followUps === false) {
      throw new AgentBridgeError(
        409,
        `"${run.harness}" takes no messages while it works. Send the message once this turn ends`,
      );
    }
    if (run.isAgentRun && run.status === "idle") {
      throw new AgentBridgeError(
        409,
        "This turn just ended. Send the message again to start the next one",
      );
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

  /**
   * Stops a run's harness. With `evenIfAway`, a run on a computer that is not
   * connected ends here at once, and on the computer when it returns.
   */
  async stopRun(params: {
    userId: string;
    runId: string;
    evenIfAway?: boolean;
  }): Promise<AgentBridgeRunView> {
    const run = this.requireRun(params.userId, params.runId);
    if (isEnded(run)) return toRunView(run);
    if (params.evenIfAway && !this.hosts.has(run.hostId)) {
      this.stopUnseen(run);
      this.endRun(run, "stopped", {});
      return toRunView(run);
    }
    const host = this.requireHost(params.userId, run.hostId);
    // The exit can arrive before the answer; it is then no failure.
    run.stopping = true;
    const result = await this.request(host, (requestId) => ({
      type: "run.stop",
      requestId,
      runId: run.id,
    })).catch((error: unknown) => {
      run.stopping = false;
      throw error;
    });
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
      const claims = token ? this.verifyRunToken(token) : null;
      const run = claims ? this.runs.get(claims.r) : undefined;
      // A run unknown here may be adopted later: the host tries again.
      if (!run || run.hostId !== claims?.h || run.channelRetired) {
        return refuseUpgrade(socket);
      }
      run.harness ||= claims.x;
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
      agentRuns: hello.agentRuns,
      url: hello.url ?? null,
      runsAtHello: new Set(hello.runs),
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
    for (const run of this.runs.values()) {
      if (
        run.hostId === host.id &&
        !isEnded(run) &&
        !host.runsAtHello.has(run.id)
      ) {
        this.loseRun(run);
      }
    }
    sendFrame<PlatformHostFrame>(ws, { type: "host.welcome", hostId: host.id });
    const waiting = this.stopOnReturn.get(host.id) ?? [];
    this.stopOnReturn.delete(host.id);
    for (const runId of waiting) {
      if (host.runsAtHello.has(runId)) {
        this.stopUnseen({ id: runId, hostId: host.id });
      }
    }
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
      if (!run || run.hostId !== host.id) return;
      if (!run.isAgentRun) {
        sendFrame<PlatformHostFrame>(host.ws, {
          type: "run.exited.ack",
          runId: run.id,
        });
      }
      if (isEnded(run) || run.exit) return;
      run.exit = frame;
      this.settleExit(run);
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
        this.settleExit(run);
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
        ...(frame.prompt !== undefined ? { prompt: frame.prompt } : {}),
        ...(frame.result !== undefined ? { result: frame.result } : {}),
        ...(frame.isError !== undefined ? { isError: frame.isError } : {}),
      });
      this.settleExit(run);
    });
    ws.on("close", () => {
      if (run.channel === ws) run.channel = null;
    });
    ws.on("error", () => ws.terminate());
  }

  private async startRun(params: {
    userId: string;
    hostId: string;
    runId: string;
    harness: string;
    workspace: string;
    prompt: string;
    model?: string;
    isAgentRun: boolean;
    work:
      | { workspace: string; permissionMode: AgentBridgePermissionMode }
      | { agentRun: AgentBridgeAgentRun };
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

    const run = newRun({
      id: params.runId,
      userId: params.userId,
      hostId: host.id,
      harness: params.harness,
      workspace: params.workspace,
      isAgentRun: params.isAgentRun,
    });
    this.runs.set(run.id, run);

    const result = await this.request(host, (requestId) => ({
      type: "run.launch",
      requestId,
      runId: run.id,
      runToken: this.mintRunToken(run),
      harness: params.harness,
      prompt: params.prompt,
      ...(params.model ? { model: params.model } : {}),
      ...params.work,
    })).catch((error: unknown) => {
      // No answer is not a no: the harness may have started.
      this.stopUnseen(run);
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
    notify(run);
    return toRunView(run);
  }

  /** Stops what a run may still do on its computer, now or on its return. */
  private stopUnseen(run: Pick<RunState, "id" | "hostId">): void {
    const host = this.hosts.get(run.hostId);
    if (!host) {
      const waiting = this.stopOnReturn.get(run.hostId) ?? new Set();
      this.stopOnReturn.set(run.hostId, waiting.add(run.id));
      return;
    }
    this.request(host, (requestId) => ({
      type: "run.stop",
      requestId,
      runId: run.id,
    })).catch((error: unknown) =>
      this.log("warn", "Could not stop a run on the computer", {
        hostId: host.id,
        runId: run.id,
        error: errorMessage(error),
      }),
    );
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

  /**
   * Ends a run whose harness exited. The exit and the last output come on
   * different channels, so it waits a while for output that is still missing.
   */
  private settleExit(run: RunState, options?: { overdue: boolean }): void {
    const { exit } = run;
    if (!exit || isEnded(run)) return;
    if (run.nextSeq <= (exit.lastSeq ?? 0) && !options?.overdue) {
      run.exitTimer ??= setTimeout(
        () => this.settleExit(run, { overdue: true }),
        MISSING_OUTPUT_GRACE_MS,
      ).unref();
      return;
    }
    if (run.stopping) return this.endRun(run, "stopped", {});
    const failed = exit.exitCode !== 0 || Boolean(exit.error);
    this.endRun(run, failed ? "failed" : "exited", {
      exitCode: exit.exitCode,
      error: failed
        ? (exit.error ??
          (exit.signal
            ? `The harness was stopped by ${exit.signal}`
            : `The harness exited with code ${exit.exitCode}`))
        : null,
    });
  }

  /** The computer is back without the run: its harness ended unseen. */
  private loseRun(run: RunState): void {
    run.lost = true;
    this.endRun(run, "failed", {
      error: "The harness is no longer running on the computer",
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
    clearTimeout(run.exitTimer);
    // Output can still be on its way: keep the run channel usable for a while.
    setTimeout(() => {
      run.channelRetired = true;
      run.channel?.close(1000, "run ended");
    }, RUN_CHANNEL_LINGER_MS).unref();
    notify(run);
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
    const claims = this.readToken("host", token);
    return typeof claims?.h === "string" &&
      typeof claims.u === "string" &&
      typeof claims.o === "string"
      ? (claims as unknown as HostTokenClaims)
      : null;
  }

  /** Signed, not stored: after a restart the host can still attach the run. */
  private mintRunToken(run: RunState): string {
    const claims: RunTokenClaims = { r: run.id, h: run.hostId, x: run.harness };
    const body = Buffer.from(JSON.stringify(claims)).toString("base64url");
    return `${AGENT_BRIDGE_RUN_TOKEN_PREFIX}${body}.${this.sign("run", body)}`;
  }

  private verifyRunToken(token: string): RunTokenClaims | null {
    const claims = this.readToken("run", token);
    return typeof claims?.r === "string" &&
      typeof claims.h === "string" &&
      typeof claims.x === "string"
      ? (claims as unknown as RunTokenClaims)
      : null;
  }

  private readToken(
    kind: TokenKind,
    token: string,
  ): Record<string, unknown> | null {
    if (!this.secret) return null;
    const prefix = TOKEN_PREFIXES[kind];
    if (!token.startsWith(prefix)) return null;
    const [body, signature, ...rest] = token.slice(prefix.length).split(".");
    if (!body || !signature || rest.length > 0) return null;
    const expected = Buffer.from(this.sign(kind, body));
    const given = Buffer.from(signature);
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) {
      return null;
    }
    try {
      const claims = JSON.parse(Buffer.from(body, "base64url").toString());
      return claims && typeof claims === "object" ? claims : null;
    } catch {
      return null;
    }
  }

  private sign(kind: TokenKind, body: string): string {
    if (!this.secret) {
      throw new AgentBridgeError(
        503,
        "This deployment has no auth secret, so it cannot connect computers",
      );
    }
    return createHmac("sha256", this.secret)
      .update(`agent-bridge-${kind}-token:${body}`)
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
      prompt?: string;
      result?: string;
      isError?: boolean;
    };

export interface AgentBridgeHostView {
  id: string;
  organizationId: string;
  name: string;
  version: string;
  platform: string;
  harnesses: AgentBridgeHarness[];
  workspaces: string[];
  /** Whether its owner lets Agent runs work on it. */
  agentRuns: boolean;
  /** Archestra's address as this computer reaches it. */
  url: string | null;
  connectedAt: string;
}

export interface AgentBridgeHarness {
  name: string;
  available: boolean;
  followUps: boolean;
  agentRuns: boolean;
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
  /** The computer came back without this run, so its end was not seen. */
  lost: boolean;
  /** Final text of the latest finished turn. */
  result: string | null;
  /** The harness's own session id, to resume it by hand on the computer. */
  sessionId: string | null;
  /** The `seq` of the newest event; pass it as `after` to read on. */
  lastSeq: number;
}

/** Events kept per run. Older ones are dropped; `seq` still tells the gap. */
const MAX_EVENTS_PER_RUN = 5000;
/** An Agent run's events become its stored transcript, so more are kept. */
const MAX_EVENTS_PER_AGENT_RUN = 50_000;

/** How long an ended run still takes its last output. */
const RUN_CHANNEL_LINGER_MS = 60_000;

/** Longer than a host waits between two tries to attach a run channel. */
const MISSING_OUTPUT_GRACE_MS = 15_000;

const TOKEN_PREFIXES = {
  host: AGENT_BRIDGE_HOST_TOKEN_PREFIX,
  run: AGENT_BRIDGE_RUN_TOKEN_PREFIX,
};
type TokenKind = keyof typeof TOKEN_PREFIXES;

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

interface RunTokenClaims {
  /** Run id. */
  r: string;
  /** Host id. */
  h: string;
  /** Harness name. */
  x: string;
}

interface ConnectedHost {
  id: string;
  userId: string;
  organizationId: string;
  name: string;
  version: string;
  platform: string;
  harnesses: AgentBridgeHarness[];
  workspaces: string[];
  agentRuns: boolean;
  url: string | null;
  /** Runs the host still had when it connected. */
  runsAtHello: Set<string>;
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
  /** Set a while after the end: the run takes no more output. */
  channelRetired: boolean;
  isAgentRun: boolean;
  lost: boolean;
  stopping: boolean;
  /** The harness's exit, until its last output arrived. */
  exit: Extract<z.infer<typeof HostFrameSchema>, { type: "run.exited" }> | null;
  exitTimer?: NodeJS.Timeout;
  listeners: Set<() => void>;
}

interface PendingRequest {
  hostId: string;
  resolve: (result: { ok: boolean; error?: string }) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

function toHostView(host: ConnectedHost): AgentBridgeHostView {
  return {
    id: host.id,
    organizationId: host.organizationId,
    name: host.name,
    version: host.version,
    platform: host.platform,
    harnesses: host.harnesses,
    workspaces: host.workspaces,
    agentRuns: host.agentRuns,
    url: host.url,
    connectedAt: host.connectedAt.toISOString(),
  };
}

function newRun(
  params: Pick<
    RunState,
    "id" | "userId" | "hostId" | "harness" | "workspace" | "isAgentRun"
  >,
): RunState {
  return {
    ...params,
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
    channelRetired: false,
    lost: false,
    stopping: false,
    exit: null,
    listeners: new Set(),
  };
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
    lost: run.lost,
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
  const kept = run.isAgentRun ? MAX_EVENTS_PER_AGENT_RUN : MAX_EVENTS_PER_RUN;
  if (run.events.length > kept) {
    run.events.splice(0, run.events.length - kept);
  }
  notify(run);
}

function notify(run: RunState): void {
  for (const listener of [...run.listeners]) listener();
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

function refuseUpgrade(socket: Duplex): void {
  socket.write(
    "HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
  );
  socket.destroy();
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
