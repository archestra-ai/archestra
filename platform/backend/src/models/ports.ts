/**
 * Capabilities lower backend layers need from code above them, reached through
 * ports so those layers import nothing from a higher layer (layers.mjs). Each
 * port is one narrow interface; `server/composition.ts` binds every port to
 * its implementation through a lazy `import()`, and the compiler checks there
 * that each implementation still fits its port.
 * Port members are function-typed properties, not methods, so that check is
 * strict: the implementation must accept every argument the port allows.
 *
 * Every entry point imports `@/server/composition` first, which binds the
 * ports as it loads, and calls `assertPortsBound()` before it does anything
 * else, so a missed entry point fails when it starts, not on the first call; a
 * call through an unbound port throws as a second line. The bindings live on
 * `globalThis`, so a test that resets the module registry keeps them.
 */
import type { LocalMcpInstallationState } from "@archestra/shared";
import type {
  CommonMcpToolDefinition,
  ConnectorRun,
  InternalMcpCatalog,
  TaskHandlerContext,
} from "@/types";
import type {
  AppaEnvironmentFolders,
  AppaEnvironmentsMove,
} from "@/types/openappa-github-sync";

/** Tears down an MCP server's Kubernetes deployment (k8s/mcp-server-runtime). */
export interface McpServerRuntimePort {
  removeMcpServer: (
    mcpServerId: string,
    options?: { strictCleanup?: boolean; requirePlaywrightDisabled?: boolean },
  ) => Promise<void>;
}

/** Connects to an installed MCP server and lists its tools (clients/mcp-client). */
export interface McpToolDiscoveryPort {
  connectAndGetTools: (params: {
    catalogItem: InternalMcpCatalog;
    mcpServerId: string;
    secrets: Record<string, unknown>;
    secretId?: string;
  }) => Promise<CommonMcpToolDefinition[]>;
}

/** Whether an agent's skills can run in the sandbox for a user (skills/skill-sandbox-availability). */
export interface SkillSandboxAvailabilityPort {
  isSkillSandboxAvailableForAgent: (params: {
    userId: string | undefined;
    organizationId: string;
    agentId: string | undefined;
  }) => Promise<boolean>;
}

/** The Archestra MCP server's built-in tools, as the tool rows record them (archestra-mcp-server). */
export interface ArchestraToolCatalogPort {
  getArchestraMcpTools: () => ReadonlyArray<{
    name: string;
    description?: string;
    inputSchema: Record<string, unknown>;
  }>;
}

/** Sessions and API keys, checked by the Better Auth instance (auth/better-auth). */
export interface AuthSessionsPort {
  getSession: (params: {
    headers: Headers;
  }) => Promise<{ user: { id: string } } | null>;
  verifyApiKey: (params: { body: { key: string } }) => Promise<{
    valid: boolean;
    key: { referenceId: string } | null;
  }>;
}

/** Signs a user up with email and password (auth/better-auth). */
export interface AuthAccountsPort {
  signUpEmail: (params: {
    body: { email: string; password: string; name: string };
  }) => Promise<{ user: { id: string } }>;
}

/** Checks that the JWKS signing key still opens under the current secret (auth/jwks-signing-key-guard). */
export interface JwksSigningKeyPort {
  verifyJwksSigningKey: () => Promise<void>;
}

/** Publishes persisted MCP installation status to websocket subscribers. */
export interface McpInstallationEventsPort {
  broadcastMcpInstallationStatus: (
    serverId: string,
    status: LocalMcpInstallationState,
    error: string | null,
  ) => void;
}

/** Rechecks mounted skills before the sandbox materializes or runs them. */
export interface MountedSkillsReadabilityPort {
  assertMountedSkillsReadable: (params: {
    sandboxId: string;
    userId: string;
    organizationId: string;
    agentId?: string;
  }) => Promise<{ ok: true } | { ok: false; code: string; reason: string }>;
}

/** Finalizes a connector run after its last embedding task completes or dies. */
export interface EmbeddingFinalizationPort {
  finalizeConnectorAfterEmbeddingDrain: (
    run: ConnectorRun | null,
  ) => Promise<void>;
}

/**
 * Whether a person holds an action on one object, by the organization's
 * resource permission policies: the MCP registry's own edit rule, read by
 * the policy repository's pull request check.
 */
export interface ScopedPermissionsPort {
  allows: (params: {
    organizationId: string;
    userId: string;
    resource: "mcpRegistry";
    scope: string;
    action: "read" | "update";
  }) => Promise<boolean>;
}

/**
 * Proposes the include of the servers' folder in the policy file when
 * MCP Guardrails Self-Service needs it (services/openappa-server-rules), for
 * the Git sync pull that finds it missing.
 */
export interface SelfServiceIncludePort {
  proposeSelfServiceInclude: (
    organizationId: string,
  ) => Promise<{ number: number; url: string } | null>;
}

/**
 * Brings the environments' folders in the Git sync policy repository in line
 * with the organization's environments (services/openappa-environment-mirror):
 * after each pull, and soon after an environment is created, renamed or
 * deleted. None of these throws.
 */
export interface EnvironmentFoldersPort {
  maintainEnvironmentFolders: (
    organizationId: string,
  ) => Promise<AppaEnvironmentFolders | undefined>;
  environmentFoldersSoon: (organizationId: string) => Promise<void>;
  /**
   * Why an environment cannot be deleted yet: a pull request still carries a
   * moved server's rules out of its folder. Null when nothing does.
   */
  environmentRulesLeaving: (params: {
    organizationId: string;
    environmentId: string;
  }) => Promise<string | null>;
  /** An environment was deleted: compose the policy again, then look at its folder. */
  environmentDeleted: (organizationId: string) => Promise<void>;
  getEnvironmentFoldersState: (
    organizationId: string,
  ) => Promise<AppaEnvironmentFolders | undefined>;
  forgetEnvironmentFoldersState: (organizationId: string) => Promise<void>;
}

/**
 * Moves the MCP servers' rules files beside the Git sync root policy into
 * the environments' folders (services/openappa-environments-move): proposed
 * after each pull, and judged by the policy check, with a root file's
 * removal once every environment holds its rules, and with what a server
 * that left the built-in environment takes along. The maintenance never
 * throws; the judges throw when the repository could not be read.
 */
export interface EnvironmentsMovePort {
  maintainEnvironmentsMove: (
    organizationId: string,
  ) => Promise<AppaEnvironmentsMove | undefined>;
  getEnvironmentsMoveState: (
    organizationId: string,
  ) => Promise<AppaEnvironmentsMove | undefined>;
  forgetEnvironmentsMoveState: (organizationId: string) => Promise<void>;
  environmentsMoveRefusal: (params: {
    organizationId: string;
    parent: string;
    head: string;
    /** Every file the pull request changes, from the repository's root. */
    paths: ReadonlySet<string>;
  }) => Promise<string | null>;
  unshadowedRootFile: (params: {
    organizationId: string;
    parent: string;
    head: string;
    paths: readonly string[];
  }) => Promise<string | null>;
  validationsTakenAlong: (params: {
    organizationId: string;
    parent: string;
    head: string;
    /** From the repository's root. */
    paths: readonly string[];
  }) => Promise<Set<string>>;
  serverLeavingDefaultDocuments: (params: {
    organizationId: string;
    parent: string;
    /** The environment the server is in now, by its key, and its tool prefix. */
    environment: string;
    prefix: string;
    /** The answer its commit names where that environment held rules of its own. */
    held?: "replace" | "keep";
  }) => Promise<Map<string, string | null> | null>;
}

/**
 * Gives the resources a departing member shared with others to an admin
 * (services/owned-resource-handoff), for the member removal and user
 * deletion paths. Never throws.
 */
export interface OwnedResourceHandoffPort {
  handOffSharedResources: (params: {
    userId: string;
    organizationId: string;
    recipientId?: string | null;
  }) => Promise<unknown>;
}

/**
 * Answers a Slack message whose turn a platform shutdown cut short
 * (agents/chatops/chatops-message-replay), for its task-queue handler.
 */
export interface ChatOpsMessageReplayPort {
  handleChatOpsMessageReplay: (
    payload: Record<string, unknown>,
  ) => Promise<void>;
}

/**
 * The nocturne's review of one uploaded coding session
 * (services/session-upload-nocturne), for its task-queue handler.
 */

/**
 * Runs, or resumes, one nocturne run (services/nocturne-job), for its
 * task-queue handler.
 */
export interface NocturneRunPort {
  handleNocturneRun: (
    payload: Record<string, unknown>,
    context: TaskHandlerContext,
  ) => Promise<void>;
}

/**
 * Loads log content the Enterprise log archive moved to a blob provider back
 * into rows, in place (log-archive/hydrate.ee). Content gone for good (a
 * deleted provider, a file a lifecycle rule removed) leaves the marker,
 * flagged `unavailable`; a provider that can't be read right now is an
 * ApiError, or a flagged marker where the caller asks for that.
 */
export interface ArchivedLogContentPort {
  loadArchivedInteractionContent: (
    rows: Array<{
      id: string;
      request: unknown;
      processedRequest?: unknown;
      response?: unknown;
    }>,
    /**
     * "throw" for one log the reader opened; "flag" for a list or a delta
     * chain, where a row whose object can't be read right now is marked
     * `unavailable: "read_failed"` rather than failing the rest.
     */
    options: { readErrors: "throw" | "flag" },
  ) => Promise<void>;
  loadArchivedMcpToolCallContent: (row: {
    id: string;
    toolCall: unknown;
    toolResult: unknown;
  }) => Promise<void>;
}

/** Every port, by name. */
export interface Ports {
  mcpServerRuntime: McpServerRuntimePort;
  mcpToolDiscovery: McpToolDiscoveryPort;
  skillSandboxAvailability: SkillSandboxAvailabilityPort;
  archestraToolCatalog: ArchestraToolCatalogPort;
  authSessions: AuthSessionsPort;
  authAccounts: AuthAccountsPort;
  jwksSigningKey: JwksSigningKeyPort;
  mcpInstallationEvents: McpInstallationEventsPort;
  mountedSkillsReadability: MountedSkillsReadabilityPort;
  embeddingFinalization: EmbeddingFinalizationPort;
  scopedPermissions: ScopedPermissionsPort;
  selfServiceInclude: SelfServiceIncludePort;
  environmentFolders: EnvironmentFoldersPort;
  environmentsMove: EnvironmentsMovePort;
  ownedResourceHandoff: OwnedResourceHandoffPort;
  chatOpsMessageReplay: ChatOpsMessageReplayPort;
  nocturneRun: NocturneRunPort;
  archivedLogContent: ArchivedLogContentPort;
}

/** A binding for each port: loads the implementation when the port is first used. */
export type PortBindings = {
  [Name in keyof Ports]: () => Promise<Ports[Name]>;
};

/** Binds every port. Called once, by server/composition.ts. */
export function bindPorts(next: PortBindings): void {
  store()[BINDINGS] = next;
}

/**
 * Throws, naming them, when ports are unbound. Every entry point calls it right
 * after binding, so a missed binding stops the process at startup.
 */
export function assertPortsBound(): void {
  const bindings = store()[BINDINGS];
  const unbound = PORT_NAMES.filter((name) => !bindings?.[name]);
  if (unbound.length > 0) throw unboundError(unbound);
}

/** The implementation behind a port, loaded on first use. */
export async function port<Name extends keyof Ports>(
  name: Name,
): Promise<Ports[Name]> {
  const load = store()[BINDINGS]?.[name];
  if (!load) throw unboundError([name]);
  return load();
}

// ===== Internal helpers =====

/** Where the bindings live: one slot per process, shared by every module instance. */
const BINDINGS = Symbol.for("archestra.backend.ports");

function store(): { [BINDINGS]?: PortBindings } {
  return globalThis as { [BINDINGS]?: PortBindings };
}

function unboundError(names: readonly string[]): Error {
  return new Error(
    `Unbound ports: ${names.join(", ")}. The entry point must import @/server/composition before anything else.`,
  );
}

const PORT_NAMES = [
  "mcpServerRuntime",
  "mcpToolDiscovery",
  "skillSandboxAvailability",
  "archestraToolCatalog",
  "authSessions",
  "authAccounts",
  "jwksSigningKey",
  "mcpInstallationEvents",
  "mountedSkillsReadability",
  "scopedPermissions",
  "embeddingFinalization",
  "selfServiceInclude",
  "environmentFolders",
  "environmentsMove",
  "ownedResourceHandoff",
  "chatOpsMessageReplay",
  "nocturneRun",
  "archivedLogContent",
] as const satisfies readonly (keyof Ports)[];

/** Fails to compile when a port is missing from PORT_NAMES. */
const _everyPortNamed: Exclude<
  keyof Ports,
  (typeof PORT_NAMES)[number]
> extends never
  ? true
  : false = true;
