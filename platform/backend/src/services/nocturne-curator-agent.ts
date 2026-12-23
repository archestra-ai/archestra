import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type * as Wire from "@archestra/nocturne-rs/wire";
import type {
  NocturneCuratorFailedTurn,
  NocturneCuratorTurnInput,
  NocturneCuratorTurnPurpose,
} from "@archestra/shared/nocturne";
import {
  type JSONSchema7,
  jsonSchema,
  type ModelMessage,
  type ToolChoice,
  type ToolSet,
  tool,
} from "ai";
import logger from "@/logging";
import { NocturneLostClaim } from "@/models/nocturne-write";
import { holdsLoneSurrogate } from "@/utils/lone-surrogates";
import {
  type AskedTurn,
  ChatTurnRequestSchema,
  type CuratorHostTools,
  CuratorOutputSchema,
  type CuratorTurnRecord,
  type CuratorTurnStore,
  HostToolRequestSchema,
  type PlacedTurn,
  type ProviderTurn,
  type ReplayedTurn,
  ResolveTargetArgsSchema,
  SubmitProposalArgsSchema,
} from "./nocturne-curator-ipc";
import {
  type NocturneModelParams,
  NocturneStoreFailed,
  nocturneChatTurn,
} from "./nocturne-llm";
import { NocturneRunError } from "./nocturne-run-support";

/** What the host decides per scope; the relay adds the socket and the token. */
export type CuratorScopeInput = Required<
  Omit<Wire.CuratorInput, "socket_path" | "token">
>;

/** `config.nocturne.curatorIsolation`. */
export type CuratorIsolation = "process" | "sandbox";

/** Why a run produced no result. Callers branch on `kind`. */
export type CuratorRunFailure =
  | { kind: "foreign_frame" }
  | { kind: "protocol"; detail: string }
  | { kind: "model_failed"; cause: unknown }
  /** The model's answer hit its output limit: its tool calls may be cut short. */
  | { kind: "truncated" }
  | { kind: "host_tool_failed"; tool: string; cause: unknown }
  /** The turn store did not keep an answered turn. */
  | { kind: "store_failed"; cause: unknown }
  /**
   * The scope starts over: what the brief quotes no longer stands, or a
   * resumed agent went another way while its subagents had kept turns.
   */
  | { kind: "started_over" }
  | { kind: "timed_out" }
  | { kind: "aborted" }
  | {
      kind: "exited";
      code: number | null;
      signal: NodeJS.Signals | null;
    }
  | { kind: "invalid_output" }
  | { kind: "spawn_failed"; cause: unknown };

export type CuratorRunResult =
  | { ok: true; output: Wire.CuratorOutput }
  | { ok: false; failure: CuratorRunFailure; at: CuratorFailedAt };

/** Where in the agent's conversation a run failed. */
export type CuratorFailedAt = {
  /**
   * The model turn the failure is of: the call in flight or the last one,
   * left unanswered; the answered turn whose host-tool call failed; or,
   * with every call answered, the next one.
   */
  ordinal: number;
  /** Null when every call asked was answered. */
  purpose: NocturneCuratorTurnPurpose | null;
  /** No turn of this attempt, replayed or asked, had been answered. */
  beforeAnsweredTurn: boolean;
};

/** The model of the scope; the relay serves the agent's turns with it. */
export type CuratorChatParams = Omit<
  NocturneModelParams,
  "system" | "abortSignal"
>;

/**
 * Run the curator agent for one scope: a private socket relays its model turns
 * to {@link nocturneChatTurn} and its host-tool calls to `hostTools`; the child
 * gets no environment beyond what git needs, and its whole process group dies
 * when it goes silent, on `abortSignal`, or on the first relay failure.
 * With `turns`, a turn the store already holds is answered from it.
 */
export async function runCuratorAgent(params: {
  binaryPath: string;
  isolation: CuratorIsolation;
  input: CuratorScopeInput;
  chat: CuratorChatParams;
  hostTools: CuratorHostTools;
  turns?: CuratorTurnStore;
  abortSignal?: AbortSignal;
}): Promise<CuratorRunResult> {
  const { binaryPath, isolation, input } = params;
  if (isolation === "sandbox") await assertSandboxUsable();

  const runController = new AbortController();
  // A caller's abort also cancels the model call in flight.
  params.abortSignal?.addEventListener("abort", () => runController.abort(), {
    once: true,
  });
  const relay = await startCuratorRelay({
    chat: params.chat,
    hostTools: params.hostTools,
    turns: params.turns,
    abortSignal: runController.signal,
  });
  try {
    const workDir = path.join(relay.dir, "work");
    await mkdir(workDir, { mode: 0o700 });
    const cwd = input.repo_root ?? workDir;
    const env: Record<string, string> = {
      PATH:
        isolation === "sandbox"
          ? SANDBOX_PATH
          : (process.env.PATH ?? SANDBOX_PATH),
      HOME: workDir,
      LC_ALL: "C",
      GIT_NO_LAZY_FETCH: "1",
      GIT_TERMINAL_PROMPT: "0",
    };
    const [command, args] =
      isolation === "sandbox"
        ? [
            "bwrap",
            bwrapArgs({
              binaryPath,
              repoRoot: input.repo_root,
              evidenceDir: input.evidence_dir,
              runDir: relay.dir,
              cwd,
            }),
          ]
        : [binaryPath, []];
    const stdin = JSON.stringify({
      ...sortedKeys(input),
      socket_path: relay.socketPath,
      token: relay.token,
    });
    const exit = await runChild({
      command,
      args,
      cwd,
      env,
      stdin,
      silenceMs: (input.timeout_secs + KILL_GRACE_SECS) * 1000,
      lastHeardAt: relay.lastHeardAt,
      abortSignal: params.abortSignal,
      relayFailed: relay.failed,
    });
    runController.abort();
    await relay.settled();

    const at = relay.failedAt() ?? relay.position();
    const relayFailure = relay.failure();
    if (relayFailure) return failed(relayFailure, at);
    switch (exit.kind) {
      case "timed_out":
      case "aborted":
        return failed({ kind: exit.kind }, at);
      case "spawn_failed":
        return failed({ kind: "spawn_failed", cause: exit.cause }, at);
      case "relay_failed":
        return failed({ kind: "protocol", detail: "relay failed" }, at);
    }
    if (exit.code === STALLED_EXIT_CODE)
      return failed({ kind: "timed_out" }, at);
    if (exit.code !== 0) {
      return failed(
        { kind: "exited", code: exit.code, signal: exit.signal },
        at,
      );
    }
    const output = parseOutput(exit.stdout);
    return output
      ? { ok: true, output }
      : failed({ kind: "invalid_output" }, at);
  } finally {
    runController.abort();
    await relay.close();
  }
}

/**
 * The agent binary: the image's copy, else the newest local cargo build.
 * Throws with the build command when there is none.
 */
export function resolveCuratorAgentBinary(): string {
  if (existsSync(IMAGE_BINARY)) return IMAGE_BINARY;
  const builds = ["release", "debug"]
    .map((profile) => path.join(CARGO_TARGET, profile, BINARY_NAME))
    .filter((candidate) => existsSync(candidate))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  const [newest] = builds;
  if (!newest) {
    throw new NocturneRunError(
      `The ${BINARY_NAME} binary is missing: not at ${IMAGE_BINARY} nor under ${CARGO_TARGET}. Build it with \`cargo build -p ${BINARY_NAME}\` in platform/archestra-rs.`,
    );
  }
  return newest;
}

/**
 * The bwrap command line: no network, read-only system, repo and evidence,
 * a fresh /tmp, and only the run's own directory (the socket) writable.
 */
function bwrapArgs(params: {
  binaryPath: string;
  repoRoot: string | null;
  evidenceDir: string | null;
  runDir: string;
  cwd: string;
}): string[] {
  const roBind = (target: string) => ["--ro-bind", target, target];
  return [
    "--die-with-parent",
    "--new-session",
    "--unshare-all",
    "--unshare-net",
    ...roBind("/usr"),
    // Merged-/usr systems have these as symlinks; the -try forms skip absent ones.
    ...["/bin", "/lib", "/lib64", "/etc/ld.so.cache"].flatMap((target) => [
      "--ro-bind-try",
      target,
      target,
    ]),
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--tmpfs",
    "/tmp",
    // After the tmpfs, so paths under /tmp stay visible at the same place.
    ...roBind(params.binaryPath),
    ...(params.repoRoot ? roBind(params.repoRoot) : []),
    ...(params.evidenceDir ? roBind(params.evidenceDir) : []),
    "--bind",
    params.runDir,
    params.runDir,
    "--chdir",
    params.cwd,
    "--",
    params.binaryPath,
  ];
}

/**
 * The relay alone: a 0700 directory holding a socket that answers one frame
 * per connection, checked against a fresh bearer token.
 * @public — exported for testability
 */
export async function startCuratorRelay(params: {
  chat: CuratorChatParams;
  hostTools: CuratorHostTools;
  turns?: CuratorTurnStore;
  abortSignal: AbortSignal;
}) {
  const dir = await mkdtemp(path.join(tmpdir(), "nocturne-"));
  const socketPath = path.join(dir, "relay.sock");
  if (Buffer.byteLength(socketPath) > MAX_SOCKET_PATH_BYTES) {
    await rm(dir, { recursive: true, force: true });
    throw new NocturneRunError(
      `The curator relay socket path is too long for a Unix socket: ${socketPath}`,
    );
  }
  const token = randomBytes(32).toString("base64url");
  const tokenBytes = Buffer.from(token);
  let failure: CuratorRunFailure | undefined;
  let failedAt: CuratorFailedAt | undefined;
  const failedController = new AbortController();
  const inFlight = new Set<Promise<void>>();
  // One past the highest ordinal a turn was given.
  let nextOrdinal = 0;
  // The model turns each lane asked for so far. A lane asks one at a time, and
  // one started again asks the same turns in the same order.
  const asked = new Map<Wire.AgentLane, number>();
  // The agent turn whose answer each lane acts on: its host-tool calls belong to it.
  const lastTurns = new Map<Wire.AgentLane, number>();
  // The model calls asked and not answered, by ordinal: in flight, or ended
  // unanswered (a caller's abort cuts one short before the child is seen to end).
  const asking = new Map<number, TurnAt>();
  // Turns of this attempt answered, replayed ones included.
  let answered = 0;
  const position = (
    turn: TurnAt | undefined = [...asking.values()].at(-1),
  ): CuratorFailedAt => ({
    ...(turn ?? { ordinal: nextOrdinal, purpose: null }),
    beforeAnsweredTurn: answered === 0,
  });
  // The provider's own messages of each answered turn, by the answer as the
  // agent sends it back: reasoning signatures go back to the provider as it
  // sent them. Keyed by content, since compaction drops earlier answers from
  // the conversation. They never leave the host; an agent started again
  // rebuilds them turn by turn from the store.
  // By lane: two agents may give the same answer from different reasoning.
  const providerTurns = new Map<Wire.AgentLane, Map<string, ProviderTurn>>();
  const answersOf = (lane: Wire.AgentLane) => {
    const answers = providerTurns.get(lane) ?? new Map<string, ProviderTurn>();
    providerTurns.set(lane, answers);
    return answers;
  };

  const failAt = (
    reason: CuratorRunFailure,
    at: CuratorFailedAt = position(),
  ) => {
    // Once the run is ending, a call cut short is a consequence, not a cause.
    if (params.abortSignal.aborted) return;
    if (failure) return;
    failure = reason;
    failedAt = at;
    failedController.abort();
  };

  let heardAt = 0;
  const handleFrame = async (line: string): Promise<unknown> => {
    heardAt = Date.now();
    let frame: unknown;
    try {
      frame = JSON.parse(line);
    } catch {
      failAt({ kind: "protocol", detail: "a frame is not JSON" });
      return errorReply("malformed frame");
    }
    if (!hasToken(frame, tokenBytes)) {
      failAt({ kind: "foreign_frame" });
      return errorReply("unauthorized");
    }
    if (failure || params.abortSignal.aborted) {
      return errorReply("the run has ended");
    }
    if (typeof frame === "object" && frame !== null && "hostTool" in frame) {
      return handleHostTool(frame);
    }
    const parsed = ChatTurnRequestSchema.safeParse(frame);
    if (!parsed.success) {
      failAt({ kind: "protocol", detail: "invalid model turn frame" });
      return errorReply("invalid model turn frame");
    }
    const request = parsed.data;
    const { lane, purpose } = request;
    const nth = asked.get(lane) ?? 0;
    asked.set(lane, nth + 1);
    const hash = params.turns ? requestHash(request) : "";
    let placed: PlacedTurn;
    try {
      placed = (await params.turns?.place({ lane, nth }, hash)) ?? {
        kind: "placed",
        ordinal: nextOrdinal,
      };
    } catch (error) {
      failAt({ kind: "store_failed", cause: error });
      return errorReply("the turn was not kept");
    }
    if (placed.kind === "diverged") {
      failAt({ kind: "started_over" });
      return errorReply("the run has ended");
    }
    const { ordinal, kept } = placed;
    nextOrdinal = Math.max(nextOrdinal, ordinal + 1);
    const turnAt = { ordinal, purpose };
    asking.set(ordinal, turnAt);
    return handleTurn(request, { turnAt, hash, kept });
  };

  const handleTurn = async (
    request: Wire.ChatTurnRequest,
    placed: { turnAt: TurnAt; hash: string; kept?: ReplayedTurn },
  ): Promise<unknown> => {
    const { turnAt, hash, kept } = placed;
    const { ordinal } = turnAt;
    // Failures of this turn are of this turn, whatever else is in flight.
    const fail = (reason: CuratorRunFailure) =>
      failAt(reason, position(turnAt));
    const compaction = request.purpose === "compaction";
    // The scope goes on without a summary, and without a subagent: the agent
    // that spawned it reads that it failed.
    const survivable = compaction || request.lane !== MAIN_LANE;
    const failedReply = compaction ? COMPACTION_FAILED : SUBAGENT_FAILED;
    const answer = (turn: CuratorTurnRecord) => {
      answersOf(request.lane).set(answerKey(turn), turn.providerTurn);
      if (!compaction) lastTurns.set(request.lane, ordinal);
      answered++;
      asking.delete(ordinal);
      return sortedReply(replyOf(turn));
    };
    switch (kept?.kind) {
      case "answered":
        return answer(kept.turn);
      case "failed":
        asking.delete(ordinal);
        return errorReply(failedReply);
      case undefined:
        break;
    }
    const input = askedOf(request);
    // Such a failure is kept, so an agent started again goes on from the same
    // turn; the scope goes on either way.
    const survived = async (failed: NocturneCuratorFailedTurn) => {
      // A call cut short by the run ending is not the model's failure.
      if (params.abortSignal.aborted) return errorReply("the run has ended");
      try {
        await params.turns?.record(ordinal, hash, failed, input);
      } catch (error) {
        fail({ kind: "store_failed", cause: error });
        return errorReply("the turn was not kept");
      }
      asking.delete(ordinal);
      return errorReply(failedReply);
    };
    // A billed answer that ends an agent turn goes to the trajectory alone.
    const billedFailure = async (
      failed: NocturneCuratorFailedTurn,
      failure: CuratorRunFailure,
      message: string,
    ) => {
      if (survivable) return survived(failed);
      await params.turns?.logFailed(ordinal, failed, input);
      fail(failure);
      return errorReply(message);
    };
    // Checked right before the call: what the brief quotes may have been
    // taken back since the agent started, and the model must not read it.
    try {
      if (params.turns && !(await params.turns.admit())) {
        fail({ kind: "started_over" });
        return errorReply("the run has ended");
      }
    } catch (error) {
      fail({ kind: "store_failed", cause: error });
      return errorReply("the turn was not kept");
    }
    let turn: CuratorTurnRecord;
    try {
      turn = await relayChatTurn(
        request,
        answersOf(request.lane),
        params.chat,
        params.abortSignal,
      );
    } catch (error) {
      // A call the run could not account for, or one it no longer holds the
      // run for, is the run's failure, whatever the model did.
      if (
        error instanceof NocturneStoreFailed ||
        error instanceof NocturneLostClaim
      ) {
        fail({ kind: "store_failed", cause: error });
        return errorReply("the turn was not kept");
      }
      if (error instanceof ProtocolError) {
        if (request.lane !== MAIN_LANE) {
          return survived({ kind: "failed", reason: "model_failed" });
        }
        fail({ kind: "protocol", detail: error.message });
        return errorReply(error.message);
      }
      if (error instanceof TruncatedTurn) {
        return billedFailure(
          { kind: "failed", reason: "truncated", usage: error.usage },
          { kind: "truncated" },
          "the model's answer was cut short",
        );
      }
      if (survivable) {
        return survived({ kind: "failed", reason: "model_failed" });
      }
      fail({ kind: "model_failed", cause: error });
      return errorReply("the model call failed");
    }
    // The run keeps every turn, and no store takes a NUL or half a
    // surrogate pair: such an answer ends this scope, not the run.
    if (holdsUnstorable(turn)) {
      return billedFailure(
        { kind: "failed", reason: "unstorable", usage: turn.usage },
        {
          kind: "protocol",
          detail: "the model's turn holds a NUL or a lone surrogate",
        },
        "the model's answer holds a character that cannot be kept",
      );
    }
    try {
      await params.turns?.record(
        ordinal,
        hash,
        { kind: "answered", turn },
        input,
      );
    } catch (error) {
      fail({ kind: "store_failed", cause: error });
      return errorReply("the turn was not kept");
    }
    return answer(turn);
  };

  const handleHostTool = async (frame: unknown): Promise<unknown> => {
    const parsed = HostToolRequestSchema.safeParse(frame);
    if (!parsed.success) {
      failAt({ kind: "protocol", detail: "invalid host tool frame" });
      return errorReply("invalid host tool frame");
    }
    const { hostTool, args, lane, toolCallId } = parsed.data;
    const lastTurn = lastTurns.get(lane) ?? -1;
    const call = { toolCallId, turn: lastTurn };
    // A host tool acts on the agent turn it answers.
    const fail = (reason: CuratorRunFailure) =>
      failAt(
        reason,
        position(
          lastTurn < 0 ? undefined : { ordinal: lastTurn, purpose: "agent" },
        ),
      );
    if (holdsUnstorable(args)) {
      fail({
        kind: "protocol",
        detail: `${hostTool} arguments hold a NUL or a lone surrogate`,
      });
      return errorReply(
        `${hostTool} arguments hold a character that cannot be kept`,
      );
    }
    try {
      switch (hostTool) {
        case "resolve_target": {
          const typed = ResolveTargetArgsSchema.safeParse(args);
          if (!typed.success) break;
          return {
            result: sortedKeys(
              await params.hostTools.resolveTarget(typed.data, call),
            ),
          };
        }
        case "submit_proposal": {
          const typed = SubmitProposalArgsSchema.safeParse(args);
          if (!typed.success) break;
          return {
            result: sortedKeys(
              await params.hostTools.submitProposal(typed.data, call),
            ),
          };
        }
      }
    } catch (error) {
      fail({ kind: "host_tool_failed", tool: hostTool, cause: error });
      return errorReply("the host tool failed");
    }
    fail({ kind: "protocol", detail: `invalid ${hostTool} arguments` });
    return errorReply(`invalid ${hostTool} arguments`);
  };

  const server: Server = createServer((socket) => {
    const work = serveConnection(socket, handleFrame, failAt).finally(() =>
      inFlight.delete(work),
    );
    inFlight.add(work);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => resolve());
  });

  const settled = async () => {
    while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
  };
  return {
    dir,
    socketPath,
    token,
    failed: failedController.signal,
    failure: () => failure,
    /** Where the first failure happened. */
    failedAt: () => failedAt,
    /** Where the agent is: the turn it asked and has no answer to, or the next one. */
    position: () => position(),
    /** When the agent last sent a frame, in ms since the epoch; 0 before the first. */
    lastHeardAt: () => heardAt,
    /** Resolves once every frame in progress has its reply. */
    settled,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await settled();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

// ===== Internal helpers =====

const BINARY_NAME = "nocturne-curator-agent";
const IMAGE_BINARY = `/app/bin/${BINARY_NAME}`;
const CARGO_TARGET = fileURLToPath(
  new URL("../../../archestra-rs/target", import.meta.url),
);
const SANDBOX_PATH = "/usr/local/bin:/usr/bin:/bin";
/**
 * The agent stops itself after `timeout_secs` without a new decision; this
 * is for one that hangs, which sends nothing for longer than that.
 */
const KILL_GRACE_SECS = 15;
/** The agent's own exit when it stopped itself as stuck. */
const STALLED_EXIT_CODE = 3;
/** `sun_path` on macOS; Linux allows 108. */
const MAX_SOCKET_PATH_BYTES = 103;
/** A model turn frame carries the whole conversation so far. */
const MAX_FRAME_BYTES = 64 * 1024 * 1024;
const MAX_STDOUT_BYTES = 1024 * 1024;

class ProtocolError extends Error {}

type TurnAt = { ordinal: number; purpose: NocturneCuratorTurnPurpose };

/** The lane of the scope's own agent. */
const MAIN_LANE: Wire.AgentLane = "main";

/**
 * The turn's purpose, and the messages it added after the agent's last
 * answer: a summary's too, since the tool results of the turn before it may
 * reach no later turn once the summary replaces the history.
 */
function askedOf(request: Wire.ChatTurnRequest): AskedTurn {
  const lastAnswer = request.messages.findLastIndex(
    (message) => message.role === "assistant",
  );
  const input = request.messages
    .slice(lastAnswer + 1)
    .filter(
      (message): message is NocturneCuratorTurnInput[number] =>
        message.role === "user" || message.role === "tool",
    );
  return {
    lane: request.lane,
    purpose: request.purpose,
    input: holdsUnstorable(input) ? null : input,
  };
}

/** Whether any string in `value`, a key or a value, is no text `jsonb` keeps. */
function holdsUnstorable(value: unknown): boolean {
  if (typeof value === "string")
    return value.includes("\0") || holdsLoneSurrogate(value);
  if (Array.isArray(value)) return value.some(holdsUnstorable);
  if (typeof value === "object" && value !== null)
    return Object.entries(value).some(
      ([key, inner]) => holdsUnstorable(key) || holdsUnstorable(inner),
    );
  return false;
}

function failed(
  failure: CuratorRunFailure,
  at: CuratorFailedAt,
): CuratorRunResult {
  const exit =
    failure.kind === "exited"
      ? { code: failure.code, signal: failure.signal }
      : {};
  logger.warn(
    { kind: failure.kind, ...exit, ...at },
    "[nocturne] The curator agent failed",
  );
  return { ok: false, failure, at };
}

function errorReply(message: string) {
  return { error: message };
}

/** The conversation of a turn as the store keys it. */
function requestHash(request: Wire.ChatTurnRequest): string {
  const { messages, tools, toolChoice } = request;
  return createHash("sha256")
    .update(
      JSON.stringify(
        sortedKeys({ messages, tools, toolChoice: toolChoice ?? null }),
      ),
    )
    .digest("hex");
}

/**
 * What the agent reads (its input, answers and tool results) is sent with
 * sorted keys: a store that does not keep key order (jsonb) then gives a
 * resumed agent the same text, so its conversation hashes the same.
 */
function sortedKeys<T>(value: T): T {
  if (Array.isArray(value)) return value.map(sortedKeys) as T;
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, sortedKeys((value as Record<string, unknown>)[key])]),
  ) as T;
}

/** The reply with each tool call's arguments in sorted key order. */
function sortedReply(reply: Wire.ChatTurnReply): Wire.ChatTurnReply {
  return {
    ...reply,
    toolCalls: reply.toolCalls.map((call) => ({
      ...call,
      arguments: sortedKeys(call.arguments),
    })),
  };
}

/** An answer as the agent sends it back in a later turn's conversation. */
function answerKey(answer: Pick<Wire.ChatTurnReply, "content" | "toolCalls">) {
  const { content, toolCalls } = answer;
  return createHash("sha256")
    .update(JSON.stringify(sortedKeys({ content, toolCalls })))
    .digest("hex");
}

const COMPACTION_FAILED = "the summary failed; go on without it";
const SUBAGENT_FAILED = "the subagent's model call failed";

/** A kept turn as the agent reads it: the provider's own messages stay here. */
export function replyOf(turn: CuratorTurnRecord): Wire.ChatTurnReply {
  return {
    content: turn.content,
    toolCalls: turn.toolCalls,
    usage: turn.usage,
  };
}

function hasToken(frame: unknown, expected: Buffer): boolean {
  if (typeof frame !== "object" || frame === null || !("token" in frame)) {
    return false;
  }
  const { token } = frame;
  if (typeof token !== "string") return false;
  const given = Buffer.from(token);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** One newline-terminated request in, one newline-terminated reply out. */
async function serveConnection(
  socket: Socket,
  handleFrame: (line: string) => Promise<unknown>,
  fail: (reason: CuratorRunFailure) => void,
): Promise<void> {
  const line = await new Promise<string | undefined>((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    socket.on("data", (chunk: Buffer) => {
      const newline = chunk.indexOf(0x0a);
      const part = newline === -1 ? chunk : chunk.subarray(0, newline);
      chunks.push(part);
      size += part.length;
      if (size > MAX_FRAME_BYTES) {
        fail({ kind: "protocol", detail: "a frame is too large" });
        socket.destroy();
        resolve(undefined);
      } else if (newline !== -1) {
        socket.removeAllListeners("data");
        resolve(Buffer.concat(chunks).toString("utf8"));
      }
    });
    socket.on("error", () => resolve(undefined));
    socket.on("end", () => resolve(undefined));
  });
  if (line === undefined) return;
  const reply = await handleFrame(line);
  await new Promise<void>((resolve) => {
    socket.end(`${JSON.stringify(reply)}\n`, () => resolve());
    socket.on("error", () => resolve());
  });
}

/** An answer that hit the output limit: its tool calls are never run. */
class TruncatedTurn extends Error {
  /** What the provider billed for the cut answer. */
  constructor(readonly usage: CuratorTurnRecord["usage"]) {
    super("the model's answer was cut short");
  }
}

async function relayChatTurn(
  request: Wire.ChatTurnRequest,
  earlier: ReadonlyMap<string, ProviderTurn>,
  chat: CuratorChatParams,
  abortSignal: AbortSignal,
): Promise<CuratorTurnRecord> {
  const { system, messages } = toModelMessages(request.messages, earlier);
  const { tools, toolChoice } = toToolSet(
    request.tools,
    request.toolChoice ?? undefined,
  );
  const turn = await nocturneChatTurn({
    ...chat,
    system,
    messages,
    tools,
    toolChoice,
    abortSignal,
    cache: request.cache,
  });
  if (turn.finishReason === "length") throw new TruncatedTurn(turn.usage);
  const toolCalls = turn.toolCalls.map(({ toolCallId, toolName, input }) => {
    if (typeof input !== "object" || input === null || Array.isArray(input)) {
      // A failure's detail reaches the run's error, which the whole
      // organization reads: the tool name is the model's to choose.
      throw new ProtocolError("the model called a tool without an object");
    }
    return {
      id: toolCallId,
      name: toolName,
      // The provider SDK parsed it from JSON.
      arguments: input as Record<string, Wire.JsonValue>,
    };
  });
  return {
    content: turn.content,
    toolCalls,
    usage: turn.usage,
    providerTurn: turn.providerMeta as ProviderTurn,
  };
}

/**
 * The agent's conversation as SDK messages. Each assistant message is taken
 * from the relay's own record of that turn, so the provider sees exactly what
 * it answered, reasoning included.
 */
function toModelMessages(
  wire: Wire.WireMessage[],
  earlier: ReadonlyMap<string, ProviderTurn>,
): { system: string; messages: ModelMessage[] } {
  const systemParts: string[] = [];
  const messages: ModelMessage[] = [];
  for (const message of wire) {
    switch (message.role) {
      case "system":
        if (messages.length === 0) systemParts.push(message.content);
        else messages.push({ role: "system", content: message.content });
        break;
      case "user":
        messages.push({ role: "user", content: message.content });
        break;
      case "assistant": {
        const providerTurn = earlier.get(answerKey(message));
        if (!providerTurn) {
          throw new ProtocolError(
            "the conversation holds an answer the relay did not give",
          );
        }
        messages.push(...(providerTurn as unknown as ModelMessage[]));
        break;
      }
      case "tool": {
        const part = {
          type: "tool-result" as const,
          toolCallId: message.toolCallId,
          toolName: message.name,
          output: message.isError
            ? { type: "error-text" as const, value: message.content }
            : { type: "text" as const, value: message.content },
        };
        const last = messages.at(-1);
        if (last?.role === "tool") last.content.push(part);
        else messages.push({ role: "tool", content: [part] });
        break;
      }
    }
  }
  return { system: systemParts.join("\n\n"), messages };
}

function toToolSet(
  wire: Wire.WireTool[],
  choice: Wire.WireToolChoice | undefined,
): { tools: ToolSet; toolChoice: ToolChoice<ToolSet> | undefined } {
  const only =
    choice?.type === "tools" && choice.names.length > 1
      ? new Set(choice.names)
      : undefined;
  const tools: ToolSet = {};
  for (const definition of wire) {
    if (only && !only.has(definition.name)) continue;
    tools[definition.name] = tool({
      description: definition.description,
      inputSchema: jsonSchema(definition.parameters as JSONSchema7),
    });
  }
  switch (choice?.type) {
    case undefined:
      return { tools, toolChoice: undefined };
    case "auto":
    case "none":
    case "required":
      return { tools, toolChoice: choice.type };
    case "tools": {
      const [first] = choice.names;
      // A choice of several tools is "required" over just those.
      return choice.names.length === 1 && first !== undefined
        ? { tools, toolChoice: { type: "tool", toolName: first } }
        : { tools, toolChoice: "required" };
    }
  }
}

type ChildExit =
  | {
      kind: "exited";
      code: number | null;
      signal: NodeJS.Signals | null;
      stdout: string;
    }
  | { kind: "timed_out" }
  | { kind: "aborted" }
  | { kind: "relay_failed" }
  | { kind: "spawn_failed"; cause: unknown };

async function runChild(params: {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  stdin: string;
  silenceMs: number;
  lastHeardAt: () => number;
  abortSignal: AbortSignal | undefined;
  relayFailed: AbortSignal;
}): Promise<ChildExit> {
  return new Promise<ChildExit>((resolve) => {
    let killedFor: "timed_out" | "aborted" | "relay_failed" | undefined;
    const child = spawn(params.command, params.args, {
      cwd: params.cwd,
      env: params.env,
      // Its own process group, so one kill reaches the git it runs too.
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const killGroup = () => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        // The group is already gone.
      }
    };
    const stop = (reason: NonNullable<typeof killedFor>) => {
      killedFor ??= reason;
      killGroup();
    };
    const startedAt = Date.now();
    let timer: NodeJS.Timeout;
    const watch = () => {
      const heardAt = Math.max(startedAt, params.lastHeardAt());
      const left = heardAt + params.silenceMs - Date.now();
      if (left <= 0) return stop("timed_out");
      timer = setTimeout(watch, left);
    };
    watch();
    const onAbort = () => stop("aborted");
    const onRelayFailed = () => stop("relay_failed");
    params.abortSignal?.addEventListener("abort", onAbort, { once: true });
    params.relayFailed.addEventListener("abort", onRelayFailed, {
      once: true,
    });
    if (params.abortSignal?.aborted) onAbort();

    let stdout = "";
    let stdoutBytes = 0;
    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes <= MAX_STDOUT_BYTES) stdout += chunk.toString("utf8");
    });
    // Drained, never read: it may quote repo or model text.
    child.stderr.resume();
    // The child may exit before reading its input.
    child.stdin.on("error", () => {});
    child.stdin.end(params.stdin);

    let done = false;
    const finish = (exit: ChildExit) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      params.abortSignal?.removeEventListener("abort", onAbort);
      params.relayFailed.removeEventListener("abort", onRelayFailed);
      // Whatever the agent left running in its group goes with it.
      killGroup();
      resolve(exit);
    };
    child.once("error", (cause) => finish({ kind: "spawn_failed", cause }));
    child.once("close", (code, signal) => {
      if (killedFor) return finish({ kind: killedFor });
      // An oversized output is no answer.
      const output = stdoutBytes > MAX_STDOUT_BYTES ? "" : stdout;
      finish({ kind: "exited", code, signal, stdout: output });
    });
  });
}

function parseOutput(stdout: string): Wire.CuratorOutput | undefined {
  try {
    const parsed = CuratorOutputSchema.safeParse(JSON.parse(stdout));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

let sandboxProbe: Promise<void> | undefined;

/**
 * Sandbox mode runs only where bwrap can make its namespaces; anything else
 * stops the run before the agent starts, never falling back to `process`.
 */
async function assertSandboxUsable(): Promise<void> {
  if (process.platform !== "linux") {
    throw new NocturneRunError(
      "ARCHESTRA_NOCTURNE_CURATOR_ISOLATION=sandbox needs Linux with bubblewrap (bwrap).",
    );
  }
  sandboxProbe ??= promisify(execFile)(
    "bwrap",
    ["--unshare-all", "--die-with-parent", "--ro-bind", "/", "/", "true"],
    { env: { PATH: SANDBOX_PATH }, timeout: 10_000 },
  ).then(
    () => undefined,
    (error: unknown) => {
      sandboxProbe = undefined;
      const stderr =
        typeof error === "object" && error !== null && "stderr" in error
          ? String(error.stderr).trim()
          : "";
      throw new NocturneRunError(
        `ARCHESTRA_NOCTURNE_CURATOR_ISOLATION=sandbox, but bubblewrap cannot run: ${stderr || String(error)}`,
      );
    },
  );
  return sandboxProbe;
}
