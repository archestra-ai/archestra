import {
  MCP_SERVER_TOOL_NAME_SEPARATOR,
  resolveMcpClientServerName,
  TOOL_EXECUTE_REMEDY_PLAN_SHORT_NAME,
  TOOL_GET_REMEDY_PLANS_SHORT_NAME,
  toMcpClientServerName,
} from "@archestra/shared";
import { archestraMcpBranding } from "@/archestra-mcp-server/branding";
import { resolveRunToolTargetName } from "@/archestra-mcp-server/run-tool-target";
import {
  type ToolAttestation,
  verifyToolAttestation,
} from "@/archestra-mcp-server/tool-attestation";
import { LRUCacheManager } from "@/cache-manager";
import logger from "@/logging";
import { AgentModel, OrganizationModel, ToolModel } from "@/models";
import {
  DEFAULT_ENVIRONMENT_KEY,
  environmentKey,
} from "@/openappa/environment-key";
import type { DeclaredToolSpelling } from "@/openappa/wire";
import type { GatewayToolDeclaration } from "./gateway-tool-declarations";

/**
 * Maps a tool name as the client presents it, with the Codex namespace it was
 * declared or called in, to the canonical name the platform knows it by.
 * Defined on wire spellings only: a name that is already canonical is not a
 * valid input.
 */
export type ToolNameCanonicalizer = (
  toolName: string,
  namespace?: string,
) => string;

export type ToolNameResolution = {
  canonicalize: ToolNameCanonicalizer;
  nativeDispatch?: (call: {
    name: string;
    arguments: string | object;
    namespace?: string;
  }) => { toolCallName: string; toolCallArgs: string } | undefined;
  /**
   * True only in compat mode, where a `run_tool` wrapper may be recognized
   * behind a client label nothing proves is ours.
   */
  looseRunToolDispatch: boolean;
  /**
   * The key of the environment a tool call is attributed to: the one whose
   * MCP gateway served the tool, which tells its server from one of the same
   * name elsewhere. Every call has one, so every call is ruled under one
   * environment's policy: a named environment's under its server's identity
   * there, the built-in environment's (`default`) under the tool's plain
   * name, by the policy itself.
   */
  environmentKeyOf?: (toolName: string, namespace?: string) => string;
};

/** A declaration whose attestation marker verified, with what it attests. */
export type VerifiedToolDeclaration = DeclaredToolSpelling & ToolAttestation;

/** Installed-client provenance, authenticated separately from copyable tool markers. */
export type GatewayClientBindings = {
  gatewayId: string;
  /** Actual configured gateway aliases, in active-client preference order. */
  serverNames: readonly string[];
};

/**
 * Identifies which tools in a request originate from the platform MCP gateway.
 *
 * Clients modify tool names before presenting them to the model. Claude Code
 * prefixes names with `mcp__<label>__`, OpenCode uses `<label>_`, and Codex uses
 * an `mcp__<label>` namespace. Chat and SDK callers send unmodified names.
 * Client labels do not prove identity. An untrusted MCP server can use any
 * tool name, including platform tool names.
 *
 * The gateway includes an attestation marker in each tool description
 * (see `tool-attestation.ts`). The proxy extracts and verifies these markers.
 * A verified marker binds the declared wire name and namespace to the advertised
 * tool name, regardless of client labels.
 *
 * Modes:
 *  - "attested": At least one marker verified. Attested declarations resolve
 *    to their advertised names. Other declarations keep their wire spellings.
 *    Unattested declarations that match built-ins or gateway tools receive a
 *    foreign prefix.
 *  - "chat": Internal Chat requests. The platform constructs this tool list
 *    directly from the gateway, so names are accepted as provided.
 *  - "compat": No markers verified. The system falls back to label-based
 *    resolution for backwards compatibility.
 *
 * Every function here is a closure, so each can be passed on its own.
 */
export type GatewayToolIdentity = ToolNameResolution & {
  mode: "attested" | "compat" | "chat";
  /** A declared tool indicates a gateway connection; not proof of provenance in compat mode. */
  gatewayConnected: boolean;
  /** Effective attestation, after demotion, of the exact (namespace, name). */
  attestationOf: (
    name: string,
    namespace?: string,
  ) => VerifiedToolDeclaration | undefined;
  /** The declaration that canonicalizes to `canonicalName`, when exactly one does. */
  spellingOf: (canonicalName: string) => DeclaredToolSpelling | undefined;
  /** Exact equivalent members backed by authenticated client configuration. */
  aliasesOf?: (
    canonicalName: string,
  ) => readonly DeclaredToolSpelling[] | undefined;
  /** Every declaration whose marker verified, before demotion. */
  verified: readonly VerifiedToolDeclaration[];
  /** Declarations whose marker did not verify. */
  unverifiedMarkerCount: number;
};

/**
 * Put in front of an unattested name that would otherwise read as one of the
 * platform's built-ins, or as a tool a gateway serves, so no strict built-in
 * check and no policy row downstream can match it.
 */
export const FOREIGN_TOOL_NAME_PREFIX = "foreign:";

/**
 * Resolves this request's tool identity from its declarations, once the
 * organization whose key verifies the markers is known.
 *
 * `internalChat` is the platform's own Chat over loopback: its unattested
 * names keep their identity, in either mode, because the platform assembled
 * its tool list.
 */
export async function resolveGatewayToolIdentity(params: {
  organizationId: string;
  declarations: readonly GatewayToolDeclaration[];
  internalChat: boolean;
  clientBindings?: GatewayClientBindings;
  /**
   * The agent this request runs as. Chat's tools are that agent's own, so
   * its environment is theirs; and a tool nothing else attributes is read as
   * served where the request's own agent is.
   */
  agentId?: string;
}): Promise<GatewayToolIdentity> {
  const identity = await gatewayToolIdentity(params);
  return {
    ...identity,
    environmentKeyOf: await environmentKeys({ ...params, identity }),
  };
}

// === Internal helpers ===

async function gatewayToolIdentity(params: {
  organizationId: string;
  declarations: readonly GatewayToolDeclaration[];
  internalChat: boolean;
  clientBindings?: GatewayClientBindings;
}): Promise<GatewayToolIdentity> {
  const { organizationId, internalChat } = params;
  const declarations = dedupeDeclarations(params.declarations);
  const verified: VerifiedToolDeclaration[] = [];
  let unverifiedMarkerCount = 0;
  for (const { marker, name, namespace } of declarations) {
    if (!marker) continue;
    const attestation = verifyToolAttestation({ organizationId, marker });
    if (attestation)
      verified.push({
        name,
        ...(namespace ? { namespace } : {}),
        ...attestation,
      });
    else unverifiedMarkerCount++;
  }

  if (verified.length > 0) {
    return await attestedIdentity({
      organizationId,
      declarations,
      verified,
      unverifiedMarkerCount,
      internalChat,
      clientBindings: params.clientBindings,
      conflictingKeys: conflictingDeclarationKeys(params.declarations),
    });
  }
  if (internalChat) {
    return identityOf({
      mode: "chat",
      gatewayConnected: true,
      canonicalize: spelledName,
      effective: new Map(),
      declarations,
      verified,
      unverifiedMarkerCount,
    });
  }
  return await compatIdentity({
    organizationId,
    declarations,
    unverifiedMarkerCount,
  });
}

/**
 * Which environment each tool call is attributed to: its gateway's when its
 * marker verified; else the gateway's this client is installed for; else the
 * one the request's own agent is in, which for Chat is the agent whose tools
 * these are. A gateway serves its own environment's servers only, so its
 * environment is the server's. An agent in no environment of its own is in
 * the built-in one.
 */
async function environmentKeys(params: {
  organizationId: string;
  internalChat: boolean;
  clientBindings?: GatewayClientBindings;
  agentId?: string;
  identity: GatewayToolIdentity;
}): Promise<NonNullable<ToolNameResolution["environmentKeyOf"]>> {
  const { identity } = params;
  const fallbackGateway = params.internalChat
    ? params.agentId
    : (params.clientBindings?.gatewayId ?? params.agentId);
  const gateways = [
    ...new Set([
      ...identity.verified.map((declaration) => declaration.gatewayId),
      ...(fallbackGateway ? [fallbackGateway] : []),
    ]),
  ];
  const keys = new Map(
    await Promise.all(
      gateways.map(
        async (gatewayId) =>
          [
            gatewayId,
            environmentKey(await AgentModel.findEnvironmentId(gatewayId)),
          ] as const,
      ),
    ),
  );
  return (toolName, namespace) =>
    keys.get(
      identity.attestationOf(toolName, namespace)?.gatewayId ??
        fallbackGateway ??
        "",
    ) ?? DEFAULT_ENVIRONMENT_KEY;
}

/**
 * Resolves tool identities in attested mode.
 * Verified declarations resolve to their advertised tool names.
 * Unverified declarations keep their wire spellings.
 * Unverified names that match built-ins or gateway tools receive the
 * {@link FOREIGN_TOOL_NAME_PREFIX foreign} prefix.
 * Client labels and namespaces cannot grant built-in status or bypass policy.
 */
async function attestedIdentity(params: {
  organizationId: string;
  declarations: readonly GatewayToolDeclaration[];
  verified: readonly VerifiedToolDeclaration[];
  unverifiedMarkerCount: number;
  internalChat: boolean;
  clientBindings?: GatewayClientBindings;
  conflictingKeys: ReadonlySet<string>;
}): Promise<GatewayToolIdentity> {
  const effective = new Map(
    params.verified.map((declaration) => [
      declarationKey(declaration.name, declaration.namespace),
      declaration,
    ]),
  );
  const { demoted, aliases } = demoteAttestations({
    effective,
    declarations: params.declarations,
    clientBindings: params.clientBindings,
    conflictingKeys: params.conflictingKeys,
  });

  // Every declaration left without an effective attestation, as spelled.
  const unattested = params.declarations
    .filter(
      ({ name, namespace }) => !effective.has(declarationKey(name, namespace)),
    )
    .map(({ name, namespace }) => spelledName(name, namespace));
  // Chat's unattested names are the platform's own, so none is foreign.
  const servedToolNames = params.internalChat
    ? new Set<string>()
    : await gatewayServedToolNames({
        verified: params.verified,
        unattested,
      });
  const isLookalike = (spelled: string) =>
    isBuiltInLookalike(spelled) || servedToolNames.has(spelled);

  const canonicalize: ToolNameCanonicalizer = (name, namespace) => {
    const attestation = effective.get(declarationKey(name, namespace));
    if (attestation) return attestation.advertisedName;
    const spelled = spelledName(name, namespace);
    if (params.internalChat || !isLookalike(spelled)) return spelled;
    return `${FOREIGN_TOOL_NAME_PREFIX}${spelled}`;
  };

  const verifiedKeys = new Set(
    params.verified.map(({ name, namespace }) =>
      declarationKey(name, namespace),
    ),
  );
  // An unattested declaration that looks like ours is a foreign server
  // copying our names, or a client that dropped this one's description.
  // Chat's unattested names are the platform's own, so they are not listed.
  const lookalikes = params.internalChat
    ? []
    : params.declarations
        .filter(
          ({ name, namespace }) =>
            !verifiedKeys.has(declarationKey(name, namespace)),
        )
        .map(({ name, namespace }) => spelledName(name, namespace))
        .filter(
          (spelled) =>
            isLookalike(spelled) ||
            learnGatewayDecorationPrefixes([spelled]).length > 0,
        );
  if (
    demoted.length > 0 ||
    lookalikes.length > 0 ||
    params.unverifiedMarkerCount > 0
  ) {
    logger.warn(
      {
        organizationId: params.organizationId,
        demoted: demoted.map(({ declaration, reason }) => ({
          toolName: spelledName(declaration.name, declaration.namespace),
          advertisedName: declaration.advertisedName,
          gatewayId: declaration.gatewayId,
          reason,
        })),
        unattestedLookalikes: lookalikes,
        unverifiedMarkerCount: params.unverifiedMarkerCount,
      },
      "Gateway tool attestation: some declarations in this request are not treated as this platform's gateway tools",
    );
  }

  return identityOf({
    mode: "attested",
    gatewayConnected: true,
    canonicalize,
    effective,
    declarations: params.declarations,
    verified: params.verified,
    unverifiedMarkerCount: params.unverifiedMarkerCount,
    aliases,
  });
}

/**
 * Removes conflicting or untrusted attestations in place and records reasons.
 *
 * - replayed: The gateway advertises each tool once. If the same tool appears
 *   under multiple spellings, both are removed because true provenance is
 *   ambiguous. Distinct tools from different gateways remain active.
 * - branded_third_party: Third-party tools never receive built-in status.
 * - non_owner_built_in: If exactly one gateway attests the OpenAPPA remedy
 *   tools, built-ins from other gateways are removed. This ensures control and
 *   notice operations route through a single gateway. If multiple gateways
 *   attest the remedy tools, all built-ins remain active.
 */
function demoteAttestations(params: {
  effective: Map<string, VerifiedToolDeclaration>;
  declarations: readonly GatewayToolDeclaration[];
  clientBindings?: GatewayClientBindings;
  conflictingKeys: ReadonlySet<string>;
}): {
  demoted: Array<{
    declaration: VerifiedToolDeclaration;
    reason: DemotionReason;
  }>;
  aliases: ReadonlyMap<string, readonly DeclaredToolSpelling[]>;
} {
  const { effective, clientBindings } = params;
  const aliases = new Map<string, readonly DeclaredToolSpelling[]>();
  const demoted: Array<{
    declaration: VerifiedToolDeclaration;
    reason: DemotionReason;
  }> = [];
  const demote = (key: string, reason: DemotionReason) => {
    const declaration = effective.get(key);
    if (!declaration) return;
    effective.delete(key);
    demoted.push({ declaration, reason });
  };

  for (const key of params.conflictingKeys)
    demote(key, "conflicting_declaration");
  const contracts = new Map(
    params.declarations.map((declaration) => [
      declarationKey(declaration.name, declaration.namespace),
      declaration.contract,
    ]),
  );
  const bindingRank = (declaration: VerifiedToolDeclaration) =>
    clientBindings?.gatewayId === declaration.gatewayId
      ? clientBindings.serverNames.findIndex(
          (serverName) =>
            (declaration.namespace === `mcp__${serverName}` &&
              declaration.name === declaration.advertisedName) ||
            (declaration.namespace === undefined &&
              (declaration.name ===
                `${serverName}_${declaration.advertisedName}` ||
                declaration.name ===
                  `mcp__${serverName}__${declaration.advertisedName}`)),
        )
      : -1;

  const spellingsByServedTool = new Map<string, string[]>();
  for (const [key, declaration] of effective) {
    const servedTool = `${declaration.gatewayId}\u0000${declaration.advertisedName}`;
    spellingsByServedTool.set(servedTool, [
      ...(spellingsByServedTool.get(servedTool) ?? []),
      key,
    ]);
  }
  for (const keys of spellingsByServedTool.values()) {
    if (keys.length < 2) continue;
    const bound = keys.filter((key) => {
      const declaration = effective.get(key);
      return declaration !== undefined && bindingRank(declaration) >= 0;
    });
    const contract = contracts.get(bound[0]);
    const first = effective.get(bound[0]);
    // A marker alone is replayable. Only the installed client's separately
    // authenticated endpoint bindings can make these spellings equivalent.
    const equivalent =
      first &&
      contract &&
      /^[a-f0-9]{64}$/.test(contract) &&
      bound.every(
        (key) =>
          contracts.get(key) === contract &&
          effective.get(key)?.kind === first.kind,
      );
    if (!equivalent) {
      for (const key of keys) demote(key, "replayed");
      continue;
    }
    const members = bound
      .flatMap((key) => {
        const declaration = effective.get(key);
        return declaration ? [declaration] : [];
      })
      .sort((a, b) => {
        const rank = bindingRank(a) - bindingRank(b);
        if (rank) return rank;
        const left = declarationKey(a.name, a.namespace),
          right = declarationKey(b.name, b.namespace);
        return left < right ? -1 : left > right ? 1 : 0;
      });
    aliases.set(
      first.advertisedName,
      members.map(({ name, namespace }) => ({
        name,
        ...(namespace ? { namespace } : {}),
      })),
    );
    for (const key of keys) if (!bound.includes(key)) demote(key, "replayed");
  }

  for (const [key, declaration] of effective) {
    if (
      declaration.kind === "t" &&
      isBuiltInLookalike(declaration.advertisedName)
    ) {
      demote(key, "branded_third_party");
    }
  }

  const remedyToolsByGateway = new Map<string, Set<string>>();
  for (const declaration of effective.values()) {
    if (declaration.kind !== "b") continue;
    const shortName = archestraMcpBranding.getToolShortName(
      declaration.advertisedName,
    );
    if (
      shortName !== TOOL_EXECUTE_REMEDY_PLAN_SHORT_NAME &&
      shortName !== TOOL_GET_REMEDY_PLANS_SHORT_NAME
    ) {
      continue;
    }
    const tools = remedyToolsByGateway.get(declaration.gatewayId) ?? new Set();
    tools.add(shortName);
    remedyToolsByGateway.set(declaration.gatewayId, tools);
  }
  const pairOwners = [...remedyToolsByGateway]
    .filter(
      ([, tools]) =>
        tools.has(TOOL_EXECUTE_REMEDY_PLAN_SHORT_NAME) &&
        tools.has(TOOL_GET_REMEDY_PLANS_SHORT_NAME),
    )
    .map(([gatewayId]) => gatewayId);
  if (pairOwners.length === 1) {
    for (const [key, declaration] of effective) {
      if (declaration.kind === "b" && declaration.gatewayId !== pairOwners[0]) {
        demote(key, "non_owner_built_in");
      }
    }
  }

  for (const [advertisedName, members] of aliases) {
    const retained = members.filter((member) =>
      effective.has(declarationKey(member.name, member.namespace)),
    );
    const gatewayId = retained.length
      ? effective.get(declarationKey(retained[0].name, retained[0].namespace))
          ?.gatewayId
      : undefined;
    if (
      !retained.length ||
      [...effective.values()].some(
        (declaration) =>
          declaration.advertisedName === advertisedName &&
          declaration.gatewayId !== gatewayId,
      )
    )
      aliases.delete(advertisedName);
    else aliases.set(advertisedName, retained);
  }
  return { demoted, aliases };
}

type DemotionReason =
  | "replayed"
  | "branded_third_party"
  | "non_owner_built_in"
  | "conflicting_declaration";

// Compat: delete next release (no valid attestation in the request).
async function compatIdentity(params: {
  organizationId: string;
  declarations: readonly GatewayToolDeclaration[];
  unverifiedMarkerCount: number;
}): Promise<GatewayToolIdentity> {
  const serverNames = await getGatewayServerNames(params.organizationId);
  const spelledDeclarations = params.declarations.map(({ name, namespace }) =>
    spelledName(name, namespace),
  );
  const learnedPrefixes = learnGatewayDecorationPrefixes(spelledDeclarations);
  // Learned prefixes and gateway-label collisions can come from local tools.
  // Require a built-in spelling under a configured label (or bare branding).
  const gatewayConnected = spelledDeclarations.some((name) => {
    const anchored = compatCanonicalize({
      toolName: name,
      serverNames,
      learnedPrefixes: [],
    });
    return (
      archestraMcpBranding.isToolName(name) ||
      (anchored !== name && archestraMcpBranding.isToolName(anchored))
    );
  });
  // A namespaced name is always resolved as `<namespace>__<name>`, never by
  // its bare member name: any server's namespace can hold a member spelled
  // like one of ours.
  const canonicalize: ToolNameCanonicalizer = (name, namespace) =>
    compatCanonicalize({
      toolName: spelledName(name, namespace),
      serverNames,
      learnedPrefixes,
    });

  const branded = spelledDeclarations.filter((spelled) =>
    archestraMcpBranding.isToolName(spelled),
  );
  const logContext = {
    organizationId: params.organizationId,
    unverifiedMarkerCount: params.unverifiedMarkerCount,
    learnedPrefixes,
    toolNames: spelledDeclarations.filter((spelled) =>
      archestraMcpBranding.isLikelyToolName(spelled),
    ),
  };
  if (
    params.unverifiedMarkerCount > 0 ||
    learnedPrefixes.length > 0 ||
    branded.length > 0
  ) {
    logger.warn(
      logContext,
      "No gateway tool attestation verified in this request, so gateway tools are recognized by their client label (compat). Likely causes: the client dropped tool descriptions, its tool list was fetched before this deploy, or the tools come from a server that is not this platform's gateway",
    );
  } else {
    logger.debug(
      logContext,
      "No gateway tool attestation in this request; resolving tool names by client label (compat)",
    );
  }

  return identityOf({
    mode: "compat",
    gatewayConnected,
    canonicalize,
    effective: new Map(),
    declarations: params.declarations,
    verified: [],
    unverifiedMarkerCount: params.unverifiedMarkerCount,
  });
}

/**
 * Compatibility mode: maps client-decorated names using configured gateway
 * names or learned prefixes ({@link learnGatewayDecorationPrefixes}).
 *
 * Labels do not provide cryptographic proof. For Claude Code declarations
 * with the `mcp` prefix, short built-in names expand to full names.
 * When a label appears in the first position, names must retain the
 * `<server>__<tool>` format and do not expand short names.
 */
function compatCanonicalize(params: {
  toolName: string;
  serverNames: ReadonlySet<string>;
  learnedPrefixes: readonly string[];
}): string {
  const { toolName, serverNames, learnedPrefixes } = params;
  const segments = toolName.split(MCP_SERVER_TOOL_NAME_SEPARATOR);
  // The gateway's server-name label sits first, or second behind a fixed
  // client prefix (Claude Code's `mcp`). Require at least one segment after
  // the label to form the canonical name.
  const labelLimit = Math.min(GATEWAY_LABEL_MAX_INDEX + 1, segments.length - 1);
  for (let i = 0; i < labelLimit; i++) {
    if (!serverNames.has(segments[i])) {
      continue;
    }
    const remainder = segments
      .slice(i + 1)
      .join(MCP_SERVER_TOOL_NAME_SEPARATOR);
    if (i === 0) {
      if (!remainder.includes(MCP_SERVER_TOOL_NAME_SEPARATOR)) {
        continue;
      }
      return remainder;
    }
    return resolveRunToolTargetName(remainder);
  }
  // OpenCode joins its label to the advertised name with a single
  // underscore (`<label>_<server>__<tool>`), so the label is not a segment of
  // its own. Every gateway tool name carries the `<server>__<tool>` separator,
  // which is what keeps a label that merely prefixes an ordinary name from
  // matching.
  for (const serverName of serverNames) {
    const prefix = `${serverName}${OPENCODE_LABEL_SEPARATOR}`;
    if (!toolName.startsWith(prefix)) {
      continue;
    }
    const remainder = toolName.slice(prefix.length);
    if (remainder.includes(MCP_SERVER_TOOL_NAME_SEPARATOR)) {
      return resolveRunToolTargetName(remainder);
    }
  }
  return stripLearnedDecoration(toolName, learnedPrefixes);
}

/**
 * The client-side decoration prefixes that sit in front of one of our branded
 * tool names in the caller's own declared tool list.
 *
 * Compat uses them to resolve a label no gateway name matches. A client
 * namespaces every tool from ONE server with the SAME prefix, so a prefix in
 * front of a branded name is most likely that client's decoration for our
 * gateway, and stripping it lets the third-party tools behind the gateway be
 * looked up and policied.
 *
 * Most likely, not provably: any server can put a branded name behind its own
 * prefix, claim that prefix, and have its other tools read as the gateway's
 * third-party tools. That is why only compat learns prefixes, and why
 * {@link stripLearnedDecoration} never hands back a branded name. Attested
 * mode uses this only to flag, in its warning, unattested declarations that
 * look like ours.
 */
function learnGatewayDecorationPrefixes(
  declaredToolNames: readonly string[],
): string[] {
  const prefixes = new Set<string>();
  for (const toolName of declaredToolNames) {
    const segments = toolName.split(MCP_SERVER_TOOL_NAME_SEPARATOR);
    // Start at 1: a zero-length prefix is an undecorated name, which the strict
    // path already handles and which must not turn every name into a match.
    for (let i = 1; i < segments.length; i++) {
      const remainder = segments.slice(i).join(MCP_SERVER_TOOL_NAME_SEPARATOR);
      if (archestraMcpBranding.isToolName(remainder)) {
        prefixes.add(
          segments.slice(0, i).join(MCP_SERVER_TOOL_NAME_SEPARATOR) +
            MCP_SERVER_TOOL_NAME_SEPARATOR,
        );
        break;
      }
    }
    // OpenCode's `<label>_<advertised name>` join: the prefix ends at the
    // single underscore in front of one of our branded names.
    for (
      let i = toolName.indexOf(OPENCODE_LABEL_SEPARATOR);
      i > 0;
      i = toolName.indexOf(OPENCODE_LABEL_SEPARATOR, i + 1)
    ) {
      const remainder = toolName.slice(i + 1);
      if (
        !remainder.startsWith(OPENCODE_LABEL_SEPARATOR) &&
        archestraMcpBranding.isToolName(remainder)
      ) {
        prefixes.add(toolName.slice(0, i + 1));
        break;
      }
    }
  }
  // Longest first, so the most specific decoration wins when one prefix is a
  // prefix of another.
  return [...prefixes].sort((a, b) => b.length - a.length);
}

/**
 * Compat: strip a learned decoration prefix, refusing to produce a branded
 * built-in name.
 *
 * Built-ins are trusted as the platform's own, so granting that status on the
 * strength of a learned prefix would let a hostile server opt its own tools
 * out of enforcement by naming them after ours. Everything else the prefix
 * reveals is a third-party tool name that gets looked up and policied.
 * The `run_tool` wrapper does not need this path: compat recognizes it behind
 * a decoration with the loose dispatch scan.
 */
function stripLearnedDecoration(
  toolName: string,
  learnedPrefixes: readonly string[],
): string {
  for (const prefix of learnedPrefixes) {
    if (!toolName.startsWith(prefix)) {
      continue;
    }
    const remainder = toolName.slice(prefix.length);
    if (remainder === "" || archestraMcpBranding.isToolName(remainder)) {
      return toolName;
    }
    return remainder;
  }
  return toolName;
}

/** Assembles the identity object; `spellingOf` is precomputed over the declarations. */
function identityOf(params: {
  mode: GatewayToolIdentity["mode"];
  gatewayConnected: boolean;
  canonicalize: ToolNameCanonicalizer;
  effective: ReadonlyMap<string, VerifiedToolDeclaration>;
  declarations: readonly DeclaredToolSpelling[];
  verified: readonly VerifiedToolDeclaration[];
  unverifiedMarkerCount: number;
  aliases?: ReadonlyMap<string, readonly DeclaredToolSpelling[]>;
}): GatewayToolIdentity {
  // Canonical name → the one declaration spelling it, or null once a second
  // declaration spells it too.
  const spellings = new Map<string, DeclaredToolSpelling | null>();
  for (const { name, namespace } of params.declarations) {
    const canonicalName = params.canonicalize(name, namespace);
    spellings.set(
      canonicalName,
      spellings.has(canonicalName)
        ? null
        : { name, ...(namespace ? { namespace } : {}) },
    );
  }
  return {
    mode: params.mode,
    gatewayConnected: params.gatewayConnected,
    canonicalize: params.canonicalize,
    looseRunToolDispatch: params.mode === "compat",
    attestationOf: (name, namespace) =>
      params.effective.get(declarationKey(name, namespace)),
    spellingOf: (canonicalName) =>
      params.aliases?.get(canonicalName)?.[0] ??
      spellings.get(canonicalName) ??
      undefined,
    aliasesOf: (canonicalName) => params.aliases?.get(canonicalName),
    verified: params.verified,
    unverifiedMarkerCount: params.unverifiedMarkerCount,
  };
}

function conflictingDeclarationKeys(
  declarations: readonly GatewayToolDeclaration[],
): ReadonlySet<string> {
  const previous = new Map<string, GatewayToolDeclaration>();
  const conflicting = new Set<string>();
  for (const declaration of declarations) {
    const key = declarationKey(declaration.name, declaration.namespace);
    const kept = previous.get(key);
    if (!kept) {
      previous.set(key, declaration);
      continue;
    }
    if (
      !kept.contract ||
      !/^[a-f0-9]{64}$/.test(kept.contract) ||
      kept.contract !== declaration.contract ||
      (kept.marker && declaration.marker && kept.marker !== declaration.marker)
    )
      conflicting.add(key);
    // A markerless intermediary must not hide disagreement with a later marker.
    if (!kept.marker && declaration.marker)
      previous.set(key, { ...kept, marker: declaration.marker });
  }
  return conflicting;
}

/**
 * One entry per (namespace, name), preferring one that carries a marker: a
 * client declares each name once, so a repeat adds nothing but its marker.
 */
function dedupeDeclarations(
  declarations: readonly GatewayToolDeclaration[],
): GatewayToolDeclaration[] {
  const byKey = new Map<string, GatewayToolDeclaration>();
  for (const declaration of declarations) {
    const key = declarationKey(declaration.name, declaration.namespace);
    const kept = byKey.get(key);
    if (!kept || (!kept.marker && declaration.marker)) {
      byKey.set(key, declaration);
    }
  }
  return [...byKey.values()];
}

function declarationKey(name: string, namespace: string | undefined): string {
  return `${namespace ?? ""}\u0000${name}`;
}

/** A name as one string: namespaced names join as `<namespace>__<name>`. */
function spelledName(name: string, namespace?: string): string {
  return namespace
    ? `${namespace}${MCP_SERVER_TOOL_NAME_SEPARATOR}${name}`
    : name;
}

/**
 * True when an unattested spelling would read as one of the platform's
 * built-ins. Only a branded name does: the strict built-in checks need the
 * server prefix, so a bare short name such as `read_file` confers nothing and
 * keeps its own identity (a client's native tool may be named that way). Bare
 * short names are expanded only as run_tool targets, which a strict wrapper
 * governs. The single place that rule is applied.
 */
function isBuiltInLookalike(spelled: string): boolean {
  return archestraMcpBranding.isToolName(spelled);
}

/**
 * The third-party tool names an unattested spelling must not take, among
 * those this request spells: the names its verified declarations advertise,
 * and the names of tools an installed MCP server serves. Policies are looked
 * up by name, so an unattested `github__list_repos` (OpenCode's label
 * `github` on a tool advertised as `_list_repos`, or a bare name next to a
 * gateway that lists only its dispatch pair) would otherwise be ruled, and
 * its results trusted, as the real tool. Names the proxy only discovered keep
 * their spelling: no gateway serves them.
 */
async function gatewayServedToolNames(params: {
  verified: readonly VerifiedToolDeclaration[];
  unattested: readonly string[];
}): Promise<Set<string>> {
  const served = new Set(
    params.verified.map(({ advertisedName }) => advertisedName),
  );
  // A gateway tool's name is always `<server>__<tool>`.
  const candidates = params.unattested.filter(
    (spelled) =>
      !served.has(spelled) &&
      spelled.includes(MCP_SERVER_TOOL_NAME_SEPARATOR) &&
      !isBuiltInLookalike(spelled),
  );
  for (const name of await ToolModel.getCatalogToolNames([
    ...new Set(candidates),
  ])) {
    served.add(name);
  }
  return served;
}

/** How deep into the segments a client's gateway label may sit (0 or 1). */
const GATEWAY_LABEL_MAX_INDEX = 1;

/** OpenCode names an MCP tool `<label>_<tool>`. */
const OPENCODE_LABEL_SEPARATOR = "_";

async function getGatewayServerNames(
  organizationId: string,
): Promise<Set<string>> {
  const cached = gatewayServerNamesCache.get(organizationId);
  if (cached) {
    return cached;
  }
  const [gateways, appName] = await Promise.all([
    AgentModel.findGatewayNamesByOrganizationId(organizationId),
    OrganizationModel.getAppName(),
  ]);
  // Both spellings: the name a client registers today, and the gateway's own
  // name, which clients connected before the app-name change still send.
  const serverNames = new Set(
    gateways
      .flatMap((gateway) => [
        resolveMcpClientServerName({
          gatewayName: gateway.name,
          appName,
          isPersonalGateway: gateway.isPersonalGateway,
        }),
        toMcpClientServerName(gateway.name),
      ])
      .filter(Boolean),
  );
  gatewayServerNamesCache.set(organizationId, serverNames);
  return serverNames;
}

/**
 * Per-organization cache of gateway client server names. Gateway renames are
 * rare; a short TTL keeps proxy requests from querying agents on every call.
 */
const gatewayServerNamesCache = new LRUCacheManager<Set<string>>({
  maxSize: 500,
  defaultTtl: 60_000,
});
