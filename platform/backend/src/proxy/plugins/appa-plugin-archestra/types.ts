import type { IncomingHttpHeaders } from "node:http";
import type { AppaPreparedRequest } from "@/openappa/request";
import type { AppaChatSource, OpenAppaSession } from "@/openappa/service";
import type { AppaSessionIdentity } from "@/openappa/wire";
import type {
  GatewayToolIdentity,
  ToolNameResolution,
} from "@/routes/proxy/utils/gateway-tool-names";
import type { CommonToolResult } from "@/types/common-llm-format";

export const APPA_PLUGIN_TRUSTED_CONTEXT: unique symbol = Symbol(
  "archestra.appa.trusted-context",
);

export const APPA_CHILD_TRAJECTORY_RECEIPT: unique symbol = Symbol(
  "archestra.appa.child-trajectory-receipt",
);

export const GROK_DEFERRED_TOOLS = Symbol("grok-deferred-tools");

/** Admission verified a child out of OpenAPPA; withdraw old guidance without governing it. */
export const APPA_WITHDRAWN_CHILD_RETURN = Symbol(
  "archestra.appa.withdrawn-child-return",
);

/** The route supplies a turn-scoped recovery budget without exposing its catalog. */
export type GrokDeferredToolRecovery = {
  recoverySearch(call: {
    name: string;
    arguments: string;
  }): boolean | undefined;
};

export type AppaChildTrajectoryReceiptOutput = {
  compactSession?: OpenAppaSession;
  footer: string;
  inHistory: boolean;
};

export type AppaPreflightRunToolArgs = (params: {
  requestedName: string;
  toolArgs: Record<string, unknown>;
  agentId: string;
  organizationId?: string;
  userId?: string;
  conversationId?: string;
}) => Promise<string | null>;

export type AppaTrustedContext = {
  /** Established by the proxy after authentication and session-root validation. */
  session: OpenAppaSession;
  profileId: string;
  /** Which of the request's tools are this platform's gateway tools, and as what. */
  toolIdentity: Pick<
    GatewayToolIdentity,
    "canonicalize" | "attestationOf" | "looseRunToolDispatch"
  >;
  /** What the proxy prepared for this request before any adapter saw it. */
  request: AppaPreparedRequest;
  /** Optional preflight schema check for `archestra__run_tool` third-party targets. */
  preflightRunToolArgs?: AppaPreflightRunToolArgs;
  /** Server-recognized client maintenance, not a child completion. */
  compaction?: boolean;
  /** Stable teammate identity from this caller's allowed native spawn. */
  claudeTeammateNativeId?: string;
  /**
   * Raw X-Appa-* headers from the client before proxy derivation.
   * Child lineage checks compare against these claims.
   */
  claims?: { sessionId?: string; parentId?: string };
  /**
   * Persisted workspace session (`caller|workload`), including its stored
   * parent. Not a client header. Native child session ids do not equal it.
   */
  runtimeSessionId?: string;
  /** Current task from the authenticated runtime credential, not a request header. */
  runtimeTaskId?: string;
  /**
   * The request is an Agent Runtime run's, proven by its runtime credential
   * and binding whatever image it runs. Not set for an in-process subagent.
   */
  agentRuntimeRun?: true;
  /** Present only for the proxy's loopback Chat call path. */
  chatSource?: AppaChatSource;
  /** Server-verified persisted conversations row ID (internal Chat and its in-process subagents). */
  conversationId?: string;
  /** The platform's own compaction summary: its tools are read-only context, never calls. */
  summaryRequest?: true;
  /**
   * Activation captured for this request. Later phases must not re-read the
   * switch, so a change between requests does not land mid-stream.
   */
  enforcement?: "active" | "inactive";
  /**
   * The provider-thread step of this request, when it carries one. A continue
   * is a delta: the thread already holds the system prompt, so guidance that
   * is fixed for the session is not repeated and per-turn guidance travels in
   * the new user turn.
   */
  thread?: "create" | "continue";
};

/** What a governed request's guidance insertion reads of its shape. */
export type AppaRetainedShape = {
  adapter: AppaClientAdapter | undefined;
  identity: AppaTrustedContext["toolIdentity"];
  request: AppaPreparedRequest;
};

export type AppaMatchContext = {
  headers: Readonly<Record<string, string | string[] | undefined>>;
  requestBody: unknown;
  trustedContext?: AppaTrustedContext;
};

/**
 * Server-minted child identity. `sessionId` identifies the child.
 * `parentId` identifies the spawner trajectory: the root for a direct child,
 * or an intermediate child for a grandchild.
 */
export type AppaChildTrajectory = {
  sessionId: string;
  parentId: string;
  /** Where the lineage came from, and the native ids it was bound for. */
  lineage?: {
    source: "receipt" | "marker" | "native";
    nativeParentId: string;
    /** Actual client-native child ID, when the client reports one. */
    childNativeId?: string;
    /** Original conversation for a server-correlated split-pane teammate. */
    nativeConversationId?: string;
    /** Signed spawn correlation. Marker-only children use this without generating a fake native ID. */
    spawnCallId?: string;
    /** Digest of the opening prompt the verified delegation marker closes. */
    spawnPromptDigest?: string;
    /** True when bound to a fan-out spawn (`appa4-`, e.g. Kimi `AgentSwarm`). */
    fanOut?: boolean;
  };
};

/** A child launch the client made without a spawn call on the parent. */
export type AppaHostLaunchedSpawn = {
  tool: string;
  arguments: Record<string, unknown>;
  /**
   * The native id of the subagent that launched the child, when a subagent
   * did rather than the session's root.
   */
  spawnerNativeId?: string;
};

/**
 * The session a side review assesses, by native id: the agent that asked for
 * the review, and the root of that agent's tree. The proxy adds the caller
 * scope and finds the session the runtime recorded under that root.
 */
export type AppaReviewedSession = {
  rootId: string;
  requesterId: string;
};

/**
 * The argument of a spawn call that carries the child's opening prompt, and
 * how a delegation marker joins it: appended to the text, or pushed onto the
 * item list as a text item of its own.
 */
export type AppaSpawnPromptField = {
  field: string;
  kind: "text" | "items";
  /** True when `field` is a fan-out template expanded into multiple child prompts. */
  fanOut?: boolean;
};

export type AppaSpawnResultDisposition = "pending" | "failed";

/**
 * What a spawn call needs so its child runs on a model this proxy routes:
 * arguments to add to the released call, or a refusal for a call that names
 * a model this proxy does not route.
 */
export type AppaSpawnModel =
  | { stamp: Record<string, unknown> }
  | { refusal: string };

/** A native `<prefix><id><suffix>` file that holds raw child output. */
export type AppaChildTranscriptPath = {
  prefix: string;
  suffix: string;
  /**
   * Anchored shape of ids in the same directory that hold the caller's own
   * non-agent output, such as a background command's.
   */
  ownOutputId?: RegExp;
};

export type AppaClientAdapter = {
  readonly id: string;
  /** Prefix for this client's native spawn/child namespace. */
  readonly trajectoryPrefix: string;
  /** Client signals select tool syntax, not authority; they may be spoofed. */
  matches(context: AppaMatchContext): boolean;
  /** `namespace` is the tool group the request declared the name under, if any. */
  classifyToolName(name: string, namespace?: string): "gateway" | "local";
  normalizeLocalToolName(name: string): string;
  nativeDispatch?: ToolNameResolution["nativeDispatch"];
  blockedToolReason?(
    name: string,
    args: string | Record<string, unknown>,
  ): string | undefined;
  /**
   * The client's own question tool. Its results need the same decision
   * guidance as ask_user. Clients without MCP forms may also provide an
   * argument converter to receive ask_user calls through their native tool.
   */
  nativeQuestion?: {
    toolName: string;
    /** Gateway questions need this form when the client has no MCP elicitation. */
    requiresNativeForm?: boolean;
    /** False when the client would refuse the tool, from its headers or request. */
    isAvailable?(headers: IncomingHttpHeaders, requestBody?: unknown): boolean;
    supportsMultiple?: boolean;
    /** Keep questions with more choices on the gateway; never discard options. */
    maxOptions?: number;
    /** Total gateway choices a converter can show across bounded native cards. */
    maxConvertedOptions?: number;
    fromAskUser?(
      args: AskUserArguments,
      context?: { headers?: IncomingHttpHeaders; requestBody?: unknown },
    ): Record<string, unknown>;
    /** Repairs an oversized ordinary native question before host validation. */
    fromNativeQuestion?(args: unknown): AskUserArguments | undefined;
    /** Reads an ordinary converted question, never an approval review. */
    ordinaryResultFromAskUser?(
      result: NativeQuestionResult,
      asked: AskUserArguments,
    ): string;
    /**
     * Approve or Deny from the tool's result. `asked` is the question the
     * platform wrote for the review; the ruling is read against it, never
     * found by a search of the result text.
     */
    rulingFromResult?(
      result: NativeQuestionResult,
      asked: AskUserArguments,
    ): NativeQuestionReading;
    /**
     * Which of a card's labels the tool's result selects, for a client whose
     * answer names the question it answers. Without it, the shared reader
     * reads the result. `question` is the question text as the client showed it.
     */
    selectionFromResult?(
      result: NativeQuestionResult,
      question: string,
      labels: readonly string[],
    ): { label: string } | NativeQuestionNoAnswer | "unrecognized";
    /**
     * The client also shows the gateway's MCP form (elicitation), which
     * returns the choice as data. An answer in a wording the proxy does not
     * know is then asked once more there. A known no-answer is not asked again.
     */
    formFallback?: boolean;
  };
  /**
   * The longest tool-call ID the client sends back unchanged. A client that
   * cuts longer IDs gets no trajectory stamps, which are longer than this.
   */
  readonly maxToolCallIdLength?: number;
  /**
   * The client's own tool that waits for MCP servers which are still
   * connecting. The client declares it when it sends requests before its tool
   * list is complete. The call takes no arguments and changes nothing, so it
   * can carry a denial while the gateway notice tool is not declared yet.
   */
  readonly pendingServersTool?: string;
  /** Native catalog search used once to load deferred gateway remedy tools. */
  gatewayToolsSearch?(serverName: string): {
    name: string;
    arguments: string;
  };
  /**
   * On the Anthropic Messages wire, the client answers a call to a tool it
   * never declared with an error result and goes on with its turn. A denial
   * then reaches the model through an undeclared notice call, which the next
   * request restores, while no notice tool is declared.
   */
  readonly answersUndeclaredCalls?: true;
  /**
   * What the person does when this client sends a request without the
   * gateway's tools: where to see the gateway's state in the client, how to
   * sign in to it, and whether to resend or start a new session. Shown with a
   * denial the proxy cannot turn into a remedy. `serverName` is the gateway
   * as the client lists it.
   */
  gatewayToolsHint?(serverName: string): string;
  /**
   * Reads the trajectory identity the client itself puts on the wire: the id
   * it keeps stable across a resumed or compacted conversation, so a resume
   * reopens the same OpenAPPA root. A fork or an out-of-band summarizer gets a
   * new id, but the history it replays carries the parent's trajectory stamps,
   * which continue the parent's root instead (`openappa/trajectory-stamp.ts`).
   * Runs before the generic wire-family fallbacks; returning
   * `undefined` defers to them. A request whose native signals contradict
   * each other is refused rather than bound to a trajectory chosen by
   * precedence.
   *
   * Client forks stay on this identity. Delegated children are rebound
   * separately by `bindChildTrajectory` and must not reuse this path.
   */
  extractSessionIdentity?(
    context: AppaMatchContext,
  ): AppaSessionIdentity | undefined;
  /**
   * False for a client whose body fields carry no known session meaning:
   * when `extractSessionIdentity` finds nothing, the request binds the
   * credential's fallback root instead of a generic body field.
   */
  readonly genericSessionFallback?: false;
  /** Native parent named by a spawn-prepared child request, if any. */
  nativeSpawnParentId?(
    context: AppaMatchContext,
    sessionId: string,
  ): string | undefined;
  /**
   * True for client-generated ephemeral side requests (such as a zero-tool tab
   * title prompt) that carry no tools or tool history and should not open a
   * persisted OpenAPPA trajectory.
   */
  isEphemeralSideRequest?(context: AppaMatchContext): boolean;
  /**
   * For a side review, the session it assesses. A side review is a model call
   * that the client makes by itself to assess another session's action, such
   * as an approval review. It runs in a thread of its own and copies that
   * session's history. It is not a child, so it has no parent. Returns
   * undefined for any other request.
   */
  reviewedSession?(context: AppaMatchContext): AppaReviewedSession | undefined;
  /** True when this local tool starts a delegated child run. */
  isSpawnTool(name: string, namespace?: string, args?: unknown): boolean;
  /**
   * True for a spawn whose child runs while the parent waits and answers in
   * the result of the call that started it: not a background, teammate, or
   * remote launch, whose child reports later. Its parent can decide on a
   * narrowing answer once the child stops. Absent when the client starts no
   * such child.
   */
  isForegroundSpawn?(call: { name: string; arguments: unknown }): boolean;
  /**
   * True when this local tool starts a fan-out spawn (`SpawnKind::FanOut`)
   * whose children bind concurrently under a shared return floor.
   */
  isFanOutSpawnTool?(name: string, namespace?: string): boolean;
  /**
   * True when a synchronous fan-out spawn settles its fan-out window as soon
   * as its own `tool_result` arrives on the parent (e.g. Kimi `AgentSwarm`).
   */
  settlesFanOutOnResult?(name: string, namespace?: string): boolean;
  /**
   * The launch behind a child request whose subagent the client started
   * without a spawn call on the parent (e.g. a Claude Code skill that sets
   * `context: fork`): the tool the parent's policy rules it as, with its
   * arguments. Undefined for any other request.
   */
  hostLaunchedSpawn?(
    context: AppaMatchContext,
  ): AppaHostLaunchedSpawn | undefined;
  /**
   * Classifies a native spawn launch result. A successful launch stays
   * pending until the child binds the prepared fork. A failed launch closes
   * the fork so the parent can retry.
   */
  classifySpawnResult?(
    result: CommonToolResult,
  ): AppaSpawnResultDisposition | undefined;
  /**
   * The client named to the model as reporting an error result of a spawn
   * that never started. Without it, the model reads only that it did not start.
   */
  readonly spawnErrorReporter?: string;
  /** True when this local tool returns completed child output to the parent. */
  isChildCompletionResult?(result: CommonToolResult): boolean;
  /**
   * The tasks a retrieval result is about, when all of it reads as the
   * client's known framing of tasks that are no child: those its call polled
   * and those its task headers name. It is an ordinary tool result once none
   * of them is a child of the session. Undefined when the result may carry a
   * child's output: any other text, or a call that polled no task.
   */
  retrievedOtherTasks?(result: CommonToolResult): string[] | undefined;
  /** Returns bounded launch metadata and strips arbitrary acknowledgment text. */
  normalizeChildLaunchResult?(result: CommonToolResult): string | undefined;
  /** Rebuilds a native completion using only the verified identity and value. */
  formatChildReturn?(params: {
    childNativeId: string | undefined;
    value: string;
  }): string;
  /**
   * The client resumes the parent's conversation by itself when a child it
   * launched in the background finishes, and hands the parent its return
   * then (Copilot CLI: a system notification and its own read_agent call).
   * A reply to a request whose last tool round holds the launch result does
   * not end the turn: the child may not have started yet, and a turn end
   * closes the spawn of a child that has not started. A child that runs
   * keeps its spawn open across turns by itself.
   */
  readonly resumesForBackgroundReturns?: true;
  /**
   * Reads a native message between agents of one session, such as a
   * teammate writing to its lead. `to` is the recipient as the client names
   * it; `value` is the message text the runtime checks and retains. The
   * request the call came back for tells a client that names agents by path
   * who the sender is.
   */
  relayMessage?(
    call: { name: string; arguments: unknown; namespace?: string },
    requestBody?: unknown,
  ): AppaRelayMessage | undefined;
  /** True for the local tool that sends messages between agents. */
  isRelayTool?(name: string, namespace?: string): boolean;
  /** True when a message call's result is only the client's delivery receipt. */
  isRelayReceipt?(content: unknown): boolean;
  /**
   * A failed message call's result is admitted like any other report: the
   * client's error text is not the only text such a result can carry.
   */
  readonly admitsFailedRelayReports?: true;
  /**
   * Admits the report a message call returned from an agent it resumed,
   * against the values this session's children are on record for returning.
   */
  admitRelayReport?(
    content: unknown,
    records: readonly string[],
  ): { content: unknown; withheld: boolean };
  /** Rewrites a native message call so the recipient gets `value` instead. */
  rewriteRelayMessage?(
    args: unknown,
    value: string,
    context?: { senderSessionId: string },
  ): string;
  /**
   * The messages that arrived in this request's history from other agents,
   * each with a setter that replaces the message text the model reads.
   */
  relayArrivals?(requestBody: unknown): AppaRelayArrival[];
  /** The teammates the history's launch receipts name, by name. */
  teammateLaunches?(requestBody: unknown): Map<string, AppaTeammateLaunch>;
  /**
   * The child a durable launch receipt names. Used when compaction has
   * dropped the receipt from the request but the runtime still retained it.
   */
  launchIdentity?(
    text: string,
  ): { name?: string; childNativeId: string } | undefined;
  /** The name a spawn call gives the teammate it starts, if it names one. */
  teammateName?(call: { name: string; arguments: unknown }): string | undefined;
  /**
   * True for a child that reports to its parent in messages rather than in
   * the result of the call that started it: a teammate.
   */
  isTeammate?(childNativeId: string): boolean;
  /** True when this local tool is the child's return to its parent. */
  isChildHandbackTool?(name: string): boolean;
  /** Payload carried by a native child handback call. */
  childHandbackValue?(args: unknown, toolName?: string): string | undefined;
  /**
   * Zero-information placeholder payload for a deferred native child handback,
   * conforming to any schema declared on `requestBody` for `toolName`. Returns
   * `undefined` when the tool's declared schema cannot be satisfied without
   * child data, so the proxy can withhold the call instead of releasing
   * schema-invalid arguments.
   */
  deferredChildHandbackValue?(params: {
    toolName: string;
    requestBody: unknown;
  }): string | undefined;
  /** Rewrites a native handback so the parent receives admitted bytes and a marker. */
  rewriteChildHandback?(
    args: unknown,
    admitted: string,
    toolName?: string,
  ): string | Record<string, unknown> | undefined;
  /**
   * Identifies the prompt argument in a spawn tool call.
   * Returns undefined if the tool executes within the parent trajectory.
   */
  spawnPromptField(
    name: string,
    args: Record<string, unknown>,
  ): AppaSpawnPromptField | undefined;
  /**
   * Argument names the current native spawn declaration rejects.
   * Absent when this client has no closed schema for the call.
   */
  unsupportedSpawnFields?(params: {
    requestBody: unknown;
    name: string;
    namespace?: string;
    arguments: unknown;
  }): string[] | undefined;
  /**
   * Keeps a spawn's child on a model this proxy routes. A client that runs a
   * subagent on its own default model unless the call names one (Copilot CLI
   * signed in to GitHub) would otherwise start the child on a model whose
   * requests never reach this proxy, out of Guardrails' sight. Undefined when
   * the call needs nothing.
   */
  spawnModel?(params: {
    requestBody: unknown;
    /** The model this request asked the proxy for. */
    model: string;
    name: string;
    arguments: Record<string, unknown>;
  }): AppaSpawnModel | undefined;
  /** Native conversation ID that child subagents report as their parent. */
  nativeConversationId(context: AppaMatchContext): string | undefined;
  /**
   * The id a claim on one whole conversation is kept under, such as the one
   * conversation a connect or disconnect reference exempts. Only a client
   * whose session id changes within a conversation names another id here;
   * for every other client the session id is that id.
   */
  conversationClaimId?(context: AppaMatchContext): string | undefined;
  /**
   * Identifies child trajectories named in tool arguments.
   * Uses the same namespace that bindChildTrajectory generates.
   */
  namesChildren(params: { rootId: string; arguments: unknown }): string[];
  /** File paths that contain raw child transcript or output data. */
  childTranscriptPaths?: ReadonlyArray<AppaChildTranscriptPath>;
  /**
   * Binds a child request to a server-minted trajectory.
   * Returns undefined for root requests. Resolves lineage from a verified
   * trajectory receipt, a delegation marker, or the native parent ID.
   * Throws when correlation headers are missing, reused, or contradictory.
   *
   * Never sets `fork_of`. Client forks stay on `extractSessionIdentity`.
   */
  bindChildTrajectory(
    context: AppaMatchContext,
  ): AppaChildTrajectory | undefined;
  /** Remove native child-carrier fields from a provider request body. */
  stripCarrierMetadata(request: unknown): void;
};

/** A message one agent sends another through the client. */
export type AppaRelayMessage = {
  /** The recipient: the lead, a teammate's name, or another session. */
  to: AppaRelayRecipient;
  value: string;
  /** A protocol message (such as a shutdown request) rather than free text. */
  structured: boolean;
};

export type AppaRelayRecipient =
  | { kind: "lead" }
  /** An exact native child identity, never a name, prefix, or display alias. */
  | { kind: "native-child"; id: string }
  | {
      kind: "teammate";
      name: string;
      /**
       * Where the name is: among the sender's own children or among its
       * siblings. Without it, the sender's children are looked in first.
       */
      among?: "children" | "siblings";
    }
  | { kind: "session"; id: string }
  | { kind: "broadcast" };

/** A teammate a launch receipt names: its child id, and the call that launched it. */
export type AppaTeammateLaunch = { childNativeId: string; spawnCallId: string };

/**
 * A message the client delivered into a conversation from another agent: a
 * teammate's or the lead's message, a subagent's message or hand-back, the
 * main conversation's word to a background agent, or another session's.
 */
/** A free-text peer trailer. Malformed trailers must not use historic matching. */
export type AppaPeerTrailer =
  | { messageId: string; value: string }
  | "malformed";

export type AppaRelayArrival = {
  kind: "teammate" | "agent" | "coordinator" | "session";
  /** The sender as the client names it. */
  from: string;
  /** Envelope hint only; the persisted family and runtime release verify it. */
  senderSessionId?: string;
  /**
   * For a client that names its agents by place, whether the sender is one
   * of this agent's children or one of its siblings. Without it, the sender
   * is looked for among the children first, and the parent's envelope names
   * name the parent.
   */
  sender?: "child" | "sibling";
  /** The message as its envelope carries it. */
  body: string;
  /**
   * A peer-message trailer at the end of the body. Present only for new
   * sends. Historic matching must not run when this is set.
   */
  peer?: AppaPeerTrailer;
  /** A shutdown or plan body. It has no safe id slot and must stay byte-stable. */
  structured: boolean;
  /** Harness fields only, with no agent text. The proxy leaves this body unchanged. */
  harnessOnly?: boolean;
  /**
   * Found where a tool's output could have written it. Its admission only
   * replays what already crossed: it never takes an unread peer message and
   * never settles a spawn.
   */
  replayOnly?: boolean;
  /**
   * The retained value this body carries, however the client re-rendered it;
   * undefined when it carries none. A field that merely equals an older
   * string does not count.
   */
  recorded?(records: readonly string[]): string | undefined;
  /**
   * Puts the record the body carries in its place, in the proxy's own
   * framing, and withholds the rest in the request the model reads. Records
   * are the retained crossings into this session.
   */
  admit(records: readonly string[]): {
    withheld: boolean;
    unmatched?: AppaRelayUnmatched;
  };
  /** Replaces the text the model reads. Does not decide whether it crossed. */
  replace(text: string): void;
};

/** Why a withheld body matched no record, for the host's logs. */
export type AppaRelayUnmatched = {
  /** The last match the body failed. */
  step: "exact" | "unmarked" | "handback_report" | "team_protocol";
  recordCount: number;
};

/** The arguments of the platform's ask_user tool. */
export type AskUserArguments = {
  question: string;
  /**
   * For a server-held review only: the one-line question for hosts with
   * option previews (Claude Code), and the preview of the call each option
   * shows. Together they carry what `question` spells out.
   */
  shortQuestion?: string;
  callPreview?: string;
  /** Complete, unwrapped server-held review for plain-text native previews. */
  plainCallPreview?: string;
  /** Short tab label; unvalidated here, as the model wrote it. */
  header?: unknown;
  /** A server-held review's option `preview` replaces its `callPreview`. */
  options: Array<{ label: string; description?: string; preview?: string }>;
  allowMultiple?: boolean;
  remedy_offer_ids?: string[];
};

export type NativeQuestionResult = {
  content: string;
  isError?: boolean;
};

export type NativeQuestionRuling = "approve" | "deny" | "none";

/** A known terminal no-answer. It is not a human ruling and is not asked again. */
export type NativeQuestionNoAnswer =
  | "declined"
  | "cancelled"
  | "unanswered"
  | "unavailable";

/**
 * A ruling, a known no-answer, or "unrecognized" for a wording the adapter
 * does not know. An unrecognized answer is never read as a choice. Only that
 * unrecognized wording may fall back to a form; a known no-answer may not.
 */
export type NativeQuestionReading =
  | NativeQuestionRuling
  | NativeQuestionNoAnswer
  | "unrecognized";
