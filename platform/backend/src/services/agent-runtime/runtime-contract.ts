/** Filesystem contract shared by maintained Agent Runtime images and backends. */
export const AGENT_RUNTIME_DIR = "/var/run/archestra";
/** Full Secret-volume mount: subPath mounts would never receive token updates. */
export const AGENT_RUNTIME_CREDENTIALS_DIR = `${AGENT_RUNTIME_DIR}/credentials`;
export const AGENT_RUNTIME_CREDENTIALS_FILE = `${AGENT_RUNTIME_CREDENTIALS_DIR}/current.json`;
export const AGENT_RUNTIME_CREDENTIALS_SECRET_KEY =
  "ARCHESTRA_AGENT_RUNTIME_RENEWABLE_CREDENTIALS";
export const AGENT_RUNTIME_STEER_FIFO = `${AGENT_RUNTIME_DIR}/steer`;
/** The name of the tier the Pod runs at. */
export const AGENT_RUNTIME_TIER_ENV = "ARCHESTRA_AGENT_RUNTIME_TIER";
/** The run's system prompt, with the Agent's own text first. */
export const AGENT_RUNTIME_SYSTEM_PROMPT_ENV =
  "ARCHESTRA_AGENT_RUNTIME_SYSTEM_PROMPT";
/** The name of the largest tier a run of this Agent may ask for. */
export const AGENT_RUNTIME_MAX_TIER_ENV = "ARCHESTRA_AGENT_RUNTIME_MAX_TIER";
/**
 * JSON: the tiers a run of this Agent may move to, smallest first, each with
 * its name, CPU and memory, and `current` on the one the Pod runs at.
 */
export const AGENT_RUNTIME_TIERS_ENV = "ARCHESTRA_AGENT_RUNTIME_TIERS";
/**
 * The Pod's size as Kubernetes quantities, so tools and models can size their
 * work. A runtime Pod usually has no CPU limit: its CPU request is the share
 * it can count on.
 */
export const AGENT_RUNTIME_CPU_REQUEST_ENV =
  "ARCHESTRA_AGENT_RUNTIME_POD_CPU_REQUEST";
export const AGENT_RUNTIME_CPU_LIMIT_ENV =
  "ARCHESTRA_AGENT_RUNTIME_POD_CPU_LIMIT";
export const AGENT_RUNTIME_MEMORY_REQUEST_ENV =
  "ARCHESTRA_AGENT_RUNTIME_POD_MEMORY_REQUEST";
export const AGENT_RUNTIME_MEMORY_LIMIT_ENV =
  "ARCHESTRA_AGENT_RUNTIME_POD_MEMORY_LIMIT";
/** Whole CPUs to run in parallel: the CPU limit, else the request, rounded up. */
export const AGENT_RUNTIME_CPUS_ENV = "ARCHESTRA_AGENT_RUNTIME_POD_CPUS";
/**
 * Thread counts of common toolchains, set to the Pod's CPUs. Without them Go
 * programs (the TypeScript 7 compiler, gh, kubectl), Cargo and Rayon size
 * themselves for every CPU of the node, not the Pod's share. An Agent's own
 * environment can set them to something else.
 */
export const AGENT_RUNTIME_TOOLCHAIN_PARALLELISM_ENVS = [
  "GOMAXPROCS",
  "CARGO_BUILD_JOBS",
  "RAYON_NUM_THREADS",
] as const;
/**
 * The toolchain variables above that the platform set from the run's size,
 * comma-separated. A run served by a Pod of another size updates only these:
 * the rest came from the Agent's environment.
 */
export const AGENT_RUNTIME_SIZED_ENV = "ARCHESTRA_AGENT_RUNTIME_SIZED_ENV";
/** Stable command that joins the interactive session from any exec client. */
export const AGENT_RUNTIME_ATTACH_SCRIPT = `${AGENT_RUNTIME_DIR}/attach`;
/** Startup hook used by interactive shells opened directly in an Agent Runtime pod. */
export const AGENT_RUNTIME_SHELL_INIT_SCRIPT = `${AGENT_RUNTIME_DIR}/shell-init`;
/** Stable input location shared by every runtime backend and Agent image. */
export const AGENT_RUNTIME_ATTACHMENTS_DIR = `${AGENT_RUNTIME_DIR}/attachments`;
export const AGENT_RUNTIME_ATTACHMENTS_MANIFEST = `${AGENT_RUNTIME_DIR}/attachments.json`;
export const AGENT_RUNTIME_INPUTS_READY_FILE = `${AGENT_RUNTIME_DIR}/inputs-ready`;
export const AGENT_RUNTIME_READABLE_TRANSCRIPT_FILE = `${AGENT_RUNTIME_DIR}/readable-transcript.json`;

/**
 * A maintained runtime can leave a normalized transcript in the shared run
 * directory. The supervisor appends base64 frames to the turn recording after
 * the PTY closes. The control plane reads that file and persists the transcript
 * independently, without copying its contents to container logs.
 */
export const AGENT_RUNTIME_READABLE_TRANSCRIPT_PROTOCOL_START =
  "\u001b]777;archestra-readable-transcript=base64\u0007";
export const AGENT_RUNTIME_READABLE_TRANSCRIPT_PROTOCOL_END =
  "\u001b]777;archestra-readable-transcript=end\u0007";

/** A runtime prints its final answer between these lines, last of all. */
export const AGENT_RUNTIME_FINAL_ANSWER_START = "===ARCHESTRA-FINAL-ANSWER===";
export const AGENT_RUNTIME_FINAL_ANSWER_END =
  "===ARCHESTRA-FINAL-ANSWER-END===";

/** A second readable copy stays useful without doubling very large run logs. */
export const AGENT_RUNTIME_READABLE_TRANSCRIPT_MAX_BYTES = 16 * 1024 * 1024;

/**
 * Stable, portable run name: `agent-run-<slug40>-<id8>`.
 *
 * It is frozen before launch so a display-name change cannot orphan a live
 * run. It also names the run's Kubernetes Service, so it must be a DNS-1035
 * label: lowercase letters, digits and `-` only (a dot becomes `-`). The
 * same set remains safe as an identifier for VM and managed-sandbox adapters.
 */
export function constructStableRunName(
  displayName: string,
  id: string,
): string {
  const slug =
    displayName
      .toLowerCase()
      .replace(/[\s.]+/g, "-")
      .replace(/[^a-z0-9-]/g, "")
      .replace(/-+/g, "-")
      .replace(/^[^a-z0-9]+/, "")
      .slice(0, 40)
      .replace(/[^a-z0-9]+$/, "") || "session";
  return `agent-run-${slug}-${id.slice(0, 8)}`;
}

/**
 * The key a run's LLM traffic is logged under (`interactions.session_id`):
 * its frozen run name.
 *
 * pod-run hands the name to the image as `ARCHESTRA_AGENT_RUNTIME_WORKSPACE_ID`,
 * and the run headers an image sends on every model and gateway request
 * carry it as `X-Archestra-Session-Id` and `X-Appa-Session-ID`. The proxy keys
 * interactions by the first, or by the second when a client sends only that
 * one, and refuses a run-bound request whose OpenAPPA session names another
 * workspace. The platform's own requests for a run (its title) and every
 * link to `/llm/logs/:id` therefore use this key. It is not the task id,
 * which a continued session renews each turn, and not the workspace row's
 * UUID.
 */
export function agentRunLlmSessionId(run: { workloadName: string }): string {
  return run.workloadName;
}

/**
 * Server-signed origin for a gateway call. A team or organization token plus
 * a client-selected session or run id proves the actor can use the gateway,
 * not which workspace originated the call. Without this binding the gateway
 * does not assign a workload principal and does not retarget a sibling.
 * Launch must mint the token and the runtime must send it; a header the
 * client composes is not a substitute.
 */
export const RUNTIME_BINDING_HEADER = "X-Archestra-Runtime-Binding";

/** Secret env only. Do not copy this into logged launch env. */
export const RUNTIME_BINDING_ENV = "ARCHESTRA_AGENT_RUNTIME_BINDING";

/** Platform-issued OAuth client ID for per-run Agent Runtime gateway tokens. */
export const AGENT_RUNTIME_OAUTH_CLIENT_ID = "archestra-agent-runtime";

/** Prefix for deterministic OAuth access token row IDs of Agent Runtime runs. */
const AGENT_RUN_GATEWAY_TOKEN_ID_PREFIX = "agent-run:";

/** Deterministic OAuth access token row ID for an Agent Runtime run session. */
export function agentRunGatewayTokenId(runId: string): string {
  return `${AGENT_RUN_GATEWAY_TOKEN_ID_PREFIX}${runId}`;
}

/**
 * Whether an authenticated gateway caller is using a per-run Agent Runtime
 * OAuth token (`authenticateOAuthTokenByHash` keeps `tokenId: "agent-run:<id>"`
 * and omits `oauthClientId`).
 */
export function isAgentRunGatewayToken(
  tokenAuth:
    | { tokenId?: string | null; oauthClientId?: string | null }
    | null
    | undefined,
): boolean {
  if (!tokenAuth) return false;
  return (
    tokenAuth.oauthClientId === AGENT_RUNTIME_OAUTH_CLIENT_ID ||
    Boolean(tokenAuth.tokenId?.startsWith(AGENT_RUN_GATEWAY_TOKEN_ID_PREFIX))
  );
}
