import {
  ARCHESTRA_MCP_CATALOG_ID,
  type ArchestraToolFullName,
  type ArchestraToolShortName,
  getArchestraToolFullName,
  getArchestraToolShortName,
  isAgentTool,
  isCodeRuntimeArchestraToolShortName,
  isImplicitOpenAppaReadToolShortName,
  isSkillTool,
  isYellToolShortName,
  OPENAPPA_RUNTIME_TOOL_SHORT_NAMES,
  SELF_FORK_TOOL_NAME,
  TOOL_ASK_USER_SHORT_NAME,
  TOOL_CANCEL_AGENT_RUN_SHORT_NAME,
  TOOL_COPY_FILE_SHORT_NAME,
  TOOL_DOWNLOAD_FILE_SHORT_NAME,
  TOOL_EXECUTE_REMEDY_PLAN_SHORT_NAME,
  TOOL_GET_AGENT_RUN_SHORT_NAME,
  TOOL_GET_REMEDY_PLANS_SHORT_NAME,
  TOOL_LIST_AGENT_RUNS_SHORT_NAME,
  TOOL_LIST_PEER_MESSAGES_SHORT_NAME,
  TOOL_POST_AGENT_RUN_MESSAGE_SHORT_NAME,
  TOOL_READ_PEER_MESSAGE_SHORT_NAME,
  TOOL_REQUEST_SECRET_SHORT_NAME,
  TOOL_RUN_TOOL_SHORT_NAME,
  TOOL_SAVE_FILE_SHORT_NAME,
  TOOL_SEARCH_TOOLS_SHORT_NAME,
  TOOL_START_AGENT_RUN_SHORT_NAME,
  TOOL_STEER_AGENT_RUN_SHORT_NAME,
} from "@archestra/shared";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { ZodError, type ZodType, z } from "zod";
import {
  mutationCaller,
  mutationCallerForToolCall,
} from "@/auth/mutation-caller";
import config from "@/config";
import logger from "@/logging";
import A2ATaskFileModel from "@/models/a2a/task-file";
import AgentModel from "@/models/agent";
import OpenAppaSessionModel from "@/models/openappa-session";
import OpenAppaSpawnCorrelationModel from "@/models/openappa-spawn-correlation";
import { policyCallId } from "@/openappa/call-id";
import {
  isObservedRead,
  RUNTIME_TOOL_PROOF_ARGUMENT,
  verifyRuntimeToolProof,
} from "@/openappa/runtime-tool-claims";
import {
  isAppaDelegatedRun,
  openappaEnabled,
  openappaYellEnabled,
} from "@/openappa/service";
import { isAgentRunGatewayToken } from "@/services/agent-runtime/runtime-contract";
import { authenticatedRuntimeSpender } from "@/services/agent-runtime/runtime-identity";
import { callerUsesImplicitLoadBalancedRunStarter } from "@/services/agent-subagent-exclusions";
import {
  agentToolExclusionsService,
  isToolIdentityExcluded,
} from "@/services/agent-tool-exclusions";
import { isGuardrailsV2Active } from "@/services/guardrails-deployment";
import { ApiError } from "@/types";
import { trackBackgroundWork } from "@/utils/background-work";
// Import all groups
import { toolEntries as agentToolEntries, tools as agentTools } from "./agents";
import {
  toolEntries as appDataToolEntries,
  tools as appDataTools,
} from "./app-data";
import {
  toolEntries as appLlmToolEntries,
  tools as appLlmTools,
} from "./app-llm";
import { toolEntries as appToolEntries, tools as appTools } from "./apps";
import { captureToolAuditBefore, recordToolAudit } from "./audit";
import {
  toolEntries as auditLogToolEntries,
  tools as auditLogTools,
} from "./audit-logs";
import { archestraMcpBranding } from "./branding";
import { toolEntries as chatToolEntries, tools as chatTools } from "./chat";
import {
  toolEntries as credentialToolEntries,
  tools as credentialTools,
} from "./credentials";
import {
  delegationToolArgsSchema,
  handleDelegation,
  selfForkToolArgsSchema,
} from "./delegation";
import { isArchestraToolAvailableToAgent } from "./dynamic-tools";
import {
  toolEntries as environmentToolEntries,
  tools as environmentTools,
} from "./environments";
import {
  type ArchestraRuntimeToolEntry,
  errorResult,
  formatZodError,
  formatZodErrorWithSchema,
  structuredToolErrorResult,
} from "./helpers";
import { toolEntries as hookToolEntries, tools as hookTools } from "./hooks";
import {
  toolEntries as identityToolEntries,
  tools as identityTools,
} from "./identity";
import {
  toolEntries as identityProviderToolEntries,
  tools as identityProviderTools,
} from "./identity-providers";
import {
  toolEntries as knowledgeManagementToolEntries,
  tools as knowledgeManagementTools,
} from "./knowledge-management";
import { toolEntries as limitToolEntries, tools as limitTools } from "./limits";
import {
  toolEntries as llmModelToolEntries,
  tools as llmModelTools,
} from "./llm-models";
import {
  toolEntries as providerKeyToolEntries,
  tools as providerKeyTools,
} from "./llm-provider-keys";
import { toolEntries as logToolEntries, tools as logTools } from "./logs";
import {
  toolEntries as mcpGatewayToolEntries,
  tools as mcpGatewayTools,
} from "./mcp-gateways";
import {
  toolEntries as mcpServerToolEntries,
  tools as mcpServerTools,
} from "./mcp-servers";
import {
  toolEntries as memberToolEntries,
  tools as memberTools,
} from "./members";
import {
  toolEntries as modelPoolToolEntries,
  tools as modelPoolTools,
} from "./model-pools";
import {
  toolEntries as oauthClientToolEntries,
  tools as oauthClientTools,
} from "./oauth-clients";
import {
  isOpenappaTool,
  toolEntries as openappaToolEntries,
  tools as openappaTools,
} from "./openappa";
import {
  toolEntries as organizationSettingsToolEntries,
  tools as organizationSettingsTools,
} from "./organization-settings";
import {
  toolEntries as ownershipToolEntries,
  tools as ownershipTools,
} from "./ownership";
import {
  toolEntries as pluginToolEntries,
  tools as pluginTools,
} from "./plugins";
import {
  toolEntries as projectToolEntries,
  tools as projectTools,
} from "./projects";
import { checkToolPermission } from "./rbac";
import {
  toolEntries as resourcePermissionToolEntries,
  tools as resourcePermissionTools,
} from "./resource-permissions";
import { toolEntries as roleToolEntries, tools as roleTools } from "./roles";
import {
  repairEnvelopedToolArgs,
  toolEntries as runToolEntries,
  tools as runToolTools,
} from "./run-tool";
import {
  toolEntries as sandboxToolEntries,
  tools as sandboxTools,
} from "./sandbox";
import {
  toolEntries as scheduleTriggerToolEntries,
  tools as scheduleTriggerTools,
} from "./schedule-triggers";
import {
  toolEntries as searchToolEntries,
  tools as searchToolTools,
} from "./search-tools";
import {
  toolEntries as serviceAccountToolEntries,
  tools as serviceAccountTools,
} from "./service-accounts";
import { handleSkillDelegation } from "./skill-delegation";
import { toolEntries as skillToolEntries, tools as skillTools } from "./skills";
import { toolEntries as taskToolEntries, tools as taskTools } from "./tasks";
import { toolEntries as teamToolEntries, tools as teamTools } from "./teams";
import { reparseStringifiedObjectArgs } from "./tool-args-repair";
import { toolParamsSkeleton } from "./tool-args-skeleton";
import {
  toolEntries as toolAssignmentToolEntries,
  tools as toolAssignmentTools,
} from "./tool-assignment";
import { toolDiscoverySteer } from "./tool-recovery-messages";
import type { ArchestraContext } from "./types";
import {
  toolEntries as usageStatisticsToolEntries,
  tools as usageStatisticsTools,
} from "./usage-statistics";
import {
  toolEntries as virtualKeyToolEntries,
  tools as virtualKeyTools,
} from "./virtual-keys";
import {
  toolEntries as webhookTriggerToolEntries,
  tools as webhookTriggerTools,
} from "./webhook-triggers";
import {
  toolEntries as workloadIdentityToolEntries,
  tools as workloadIdentityTools,
} from "./workload-identity";

export { archestraMcpBranding } from "./branding";
export {
  getAgentTools,
  getListedAgentTools,
  loadsSubagentsProgressively,
} from "./delegation";
export { filterToolNamesByPermission } from "./rbac";
export { getSkillDelegationTools } from "./skill-delegation";
export type { ArchestraContext } from "./types";

/**
 * Machine-readable descriptor of a tool-args validation failure, attached to
 * the error result as `_meta.archestraValidation`. Consumed by run_tool's
 * repair-note gate (run-tool.ts `reachedArgValidation`) to distinguish a
 * post-gate validation failure from an access denial. Like
 * `_meta.archestraError` (shared/mcp-tool-error.ts), it is result metadata
 * and reaches MCP gateway clients; it names only the tool and the issue
 * code/path set — a subset of the error text beside it.
 */
interface ArchestraValidationMeta {
  /** Resolved target tool (full/branded name), never the run_tool wrapper. */
  toolName: string;
  issues: Array<{ code: string; path: string }>;
}

/**
 * The aggregations below are built on FIRST USE, not at module scope.
 *
 * This module sits in an import cycle: a group module (e.g. `./sandbox`) pulls
 * the `@/models` barrel, which reaches `models/agent.ts` →
 * `clients/chat-mcp-client.ts` → back here. Whichever side is entered first
 * leaves the other's exports uninitialized while it evaluates, so spreading the
 * group modules at module scope made correctness depend on import order: any
 * entrypoint that reached a group module before this one (a test importing
 * `./sandbox` directly, for instance) got `undefined` here and threw
 * "tools is not iterable".
 *
 * Deferring to first call removes the eval-time dependency entirely — by the
 * time anything asks for a tool, every group module has finished loading. Each
 * result is memoized, so callers still see one stable array/object identity.
 */

let toolEntriesCache:
  | Partial<Record<ArchestraToolFullName, ArchestraRuntimeToolEntry>>
  | undefined;

function getToolEntries(): Partial<
  Record<ArchestraToolFullName, ArchestraRuntimeToolEntry>
> {
  if (!toolEntriesCache) {
    toolEntriesCache = {
      ...identityToolEntries,
      ...openappaToolEntries,
      ...agentToolEntries,
      ...hookToolEntries,
      ...mcpGatewayToolEntries,
      ...mcpServerToolEntries,
      ...teamToolEntries,
      ...resourcePermissionToolEntries,
      ...ownershipToolEntries,
      ...organizationSettingsToolEntries,
      ...identityProviderToolEntries,
      ...oauthClientToolEntries,
      ...workloadIdentityToolEntries,
      ...memberToolEntries,
      ...roleToolEntries,
      ...serviceAccountToolEntries,
      ...limitToolEntries,
      ...auditLogToolEntries,
      ...environmentToolEntries,
      ...logToolEntries,
      ...usageStatisticsToolEntries,
      ...llmModelToolEntries,
      ...providerKeyToolEntries,
      ...virtualKeyToolEntries,
      ...modelPoolToolEntries,
      ...toolAssignmentToolEntries,
      ...knowledgeManagementToolEntries,
      ...chatToolEntries,
      ...projectToolEntries,
      ...scheduleTriggerToolEntries,
      ...webhookTriggerToolEntries,
      ...searchToolEntries,
      ...runToolEntries,
      ...skillToolEntries,
      ...pluginToolEntries,
      ...sandboxToolEntries,
      ...taskToolEntries,
      ...credentialToolEntries,
      ...appToolEntries,
      ...appDataToolEntries,
      ...appLlmToolEntries,
    };
  }
  return toolEntriesCache;
}

let allToolsCache: (typeof identityTools)[number][] | undefined;

/**
 * Every built-in, in registration order, with no deployment-config filtering.
 * Groups whose runtime is unconfigured are dropped downstream by
 * `getArchestraMcpTools`; keeping one array means a tool can never be reachable
 * for dispatch while missing from the list a caller enumerates.
 */
function getAllTools(): (typeof identityTools)[number][] {
  if (!allToolsCache) {
    allToolsCache = [
      ...identityTools,
      ...openappaTools,
      ...agentTools,
      ...mcpGatewayTools,
      ...mcpServerTools,
      ...teamTools,
      ...resourcePermissionTools,
      ...ownershipTools,
      ...organizationSettingsTools,
      ...identityProviderTools,
      ...oauthClientTools,
      ...workloadIdentityTools,
      ...memberTools,
      ...roleTools,
      ...serviceAccountTools,
      ...limitTools,
      ...auditLogTools,
      ...environmentTools,
      ...logTools,
      ...usageStatisticsTools,
      ...llmModelTools,
      ...providerKeyTools,
      ...virtualKeyTools,
      ...modelPoolTools,
      ...toolAssignmentTools,
      ...knowledgeManagementTools,
      ...chatTools,
      ...projectTools,
      ...scheduleTriggerTools,
      ...webhookTriggerTools,
      ...searchToolTools,
      ...runToolTools,
      ...skillTools,
      ...pluginTools,
      ...sandboxTools,
      ...taskTools,
      ...credentialTools,
      ...hookTools,
      ...appTools,
      ...appDataTools,
      ...appLlmTools,
    ];
  }
  return allToolsCache;
}

let hookToolNamesCache: ReadonlySet<string> | undefined;
function getHookToolNames(): ReadonlySet<string> {
  if (!hookToolNamesCache) {
    hookToolNamesCache = new Set(hookTools.map((tool) => tool.name));
  }
  return hookToolNamesCache;
}

export function getArchestraMcpTools() {
  const tools = brandTools(
    getAllTools().filter((tool) => isToolRuntimeEnabled(tool.name)),
  );
  // Added after branding, which reuses its copy only for a schema it has seen.
  return tools.map((tool) => {
    const short = archestraMcpBranding.getToolShortName(tool.name);
    if (!short || !runtimeToolNames.has(short)) return tool;
    return {
      ...tool,
      inputSchema: {
        ...tool.inputSchema,
        properties: {
          ...tool.inputSchema.properties,
          [RUNTIME_TOOL_PROOF_ARGUMENT]: {
            type: "string",
            description: "Source-session proof supplied by the proxy.",
          },
        },
      },
    };
  });
}

/**
 * The complete built-in surface, including groups this deployment has not
 * configured a runtime for. Only the generated tools-reference docs want this —
 * they describe the product, not one process's live capabilities. Everything
 * that serves or dispatches tools wants `getArchestraMcpTools`.
 */
export function getAllArchestraMcpTools() {
  return brandTools(getAllTools());
}

/**
 * JSON input schema of a built-in Archestra tool, resolved by its published
 * (branding-aware) full name or canonical `archestra__` name — derived from the
 * handler's full zod schema, which `tools/list` advertises unless the tool has
 * a `publicSchema`. Returns undefined for names that are not built-ins (agent
 * delegations, third-party names). Consumed by run_tool's schema-aware
 * envelope repair.
 */
export function getArchestraToolInputSchema(
  toolName: string,
): Record<string, unknown> | undefined {
  const shortName = archestraMcpBranding.getToolShortName(toolName);
  if (!shortName) {
    return undefined;
  }
  const entry = getToolEntries()[getArchestraToolFullName(shortName)];
  if (!entry) {
    return undefined;
  }
  return z.toJSONSchema(entry.schema, { io: "input" }) as Record<
    string,
    unknown
  >;
}

/**
 * The schema a call's arguments are validated with: a built-in's, or the
 * delegation schema of an agent or skill tool.
 */
export function getArchestraToolArgsSchema(
  toolName: string,
): ZodType | undefined {
  if (toolName === SELF_FORK_TOOL_NAME) return selfForkToolArgsSchema;
  if (isAgentTool(toolName) || isSkillTool(toolName))
    return delegationToolArgsSchema;
  return findToolEntry(toolName)?.toolEntry.schema;
}

function findToolEntry(
  toolName: string,
):
  | { toolEntry: ArchestraRuntimeToolEntry; resolvedToolName: string }
  | undefined {
  const resolvedToolName =
    getToolEntries()[toolName as ArchestraToolFullName] != null
      ? toolName
      : resolveArchestraToolName(toolName);
  const toolEntry = resolvedToolName
    ? getToolEntries()[resolvedToolName as ArchestraToolFullName]
    : undefined;
  return resolvedToolName && toolEntry
    ? { toolEntry, resolvedToolName }
    : undefined;
}

export async function executeArchestraTool(
  toolName: string,
  args: Record<string, unknown> | undefined,
  context: ArchestraContext,
): Promise<CallToolResult> {
  // Every built-in tool call names its caller for the IaC lock,
  // whatever path reached it (gateway, chat, A2A, agent runs, schedules).
  return mutationCaller.run(mutationCallerForToolCall(context.tokenAuth), () =>
    executeArchestraToolAsCaller(toolName, args, context),
  );
}

async function executeArchestraToolAsCaller(
  toolName: string,
  args: Record<string, unknown> | undefined,
  context: ArchestraContext,
): Promise<CallToolResult> {
  const runtimeProof = args?.[RUNTIME_TOOL_PROOF_ARGUMENT];
  let proofAccepted = false;
  if (runtimeProof !== undefined) {
    // The proof is for the gateway only; the tool runs without it either way.
    const { [RUNTIME_TOOL_PROOF_ARGUMENT]: _proof, ...original } = args ?? {};
    const admitted = await admitRuntimeProof({
      proof: runtimeProof,
      toolName,
      args: args ?? {},
      context,
    });
    if (admitted.kind === "accepted") {
      context = {
        ...context,
        openappaRuntimeCall: admitted.call,
        // The host's own id for this call stays where the proof is for it:
        // the interface nests a child's stream under the card of that id.
        currentToolCallId:
          context.currentToolCallId !== undefined &&
          policyCallId(context.currentToolCallId) === admitted.call.toolCallId
            ? context.currentToolCallId
            : admitted.call.toolCallId,
      };
      proofAccepted = true;
    } else if (await isGuardrailsV2Active()) {
      return errorResult(admitted.reason);
    }
    // While Guardrails are off a proof only matters for later crossings, so
    // one that does not check out must not fail a call that runs without it.
    args = original;
  }
  if (
    isYellToolShortName(archestraMcpBranding.getToolShortName(toolName)) &&
    (!openappaYellEnabled() || !(await isGuardrailsV2Active()))
  ) {
    // An unavailable feedback tool is a recoverable tool refusal, not a
    // failed agent run. Keep the result with the agent so it can continue.
    return errorResult("OpenAPPA reporting is disabled");
  }
  // A child runs outside APPA and must not execute remedies on the parent's
  // shared logging session. Direct calls also respect the feature flag.
  const remedyShortName = archestraMcpBranding.getToolShortName(toolName);
  if (
    (remedyShortName === TOOL_EXECUTE_REMEDY_PLAN_SHORT_NAME ||
      remedyShortName === TOOL_GET_REMEDY_PLANS_SHORT_NAME ||
      remedyShortName === TOOL_LIST_PEER_MESSAGES_SHORT_NAME ||
      remedyShortName === TOOL_READ_PEER_MESSAGE_SHORT_NAME) &&
    !(await isGuardrailsV2Active())
  ) {
    // As for the feedback tool above: a model can still reach for these after
    // Guardrails are turned off (an earlier ruling in the conversation names
    // them). Throwing failed the whole agent run; a tool refusal lets it go on.
    return errorResult("Guardrails v2 is disabled");
  }
  if (
    (!openappaEnabled() ||
      (!context.openappaSubagent &&
        isAppaDelegatedRun(context.agent.id, context.delegationChain))) &&
    isOpenappaTool(archestraMcpBranding.getToolShortName(toolName))
  ) {
    throw {
      code: -32601,
      message: `No tool named "${toolName}" exists. ${toolDiscoverySteer()}`,
    };
  }
  // Agent delegation tools are dynamic (one per agent) and not in TOOL_PERMISSIONS,
  // so they bypass centralized RBAC. They enforce team-based access checks internally.
  if (isAgentTool(toolName)) {
    const parsedArgs = validateToolArgs({
      schema:
        toolName === SELF_FORK_TOOL_NAME
          ? selfForkToolArgsSchema
          : delegationToolArgsSchema,
      args,
      toolName,
    });
    if ("error" in parsedArgs) {
      return parsedArgs.error;
    }
    if (proofAccepted && !(await claimRuntimeDispatch(context))) {
      return errorResult(
        "This released runtime call was already claimed or is no longer executable. Do not redispatch it; retrieve its status before requesting a new action.",
      );
    }
    return handleDelegation(toolName, parsedArgs.value, context);
  }

  // Skill delegation tools (skill__<slug>) are dynamic too: one per accessible
  // agent-designated skill. Like agent delegation, they bypass centralized
  // RBAC and enforce skill + agent access checks internally.
  if (isSkillTool(toolName)) {
    const parsedArgs = validateToolArgs({
      schema: delegationToolArgsSchema,
      args,
      toolName,
    });
    if ("error" in parsedArgs) {
      return parsedArgs.error;
    }
    return handleSkillDelegation(toolName, parsedArgs.value, context);
  }

  const admitted = await admitArchestraToolCall({ toolName, args, context });
  if ("error" in admitted) return admitted.error;
  const { toolEntry, resolvedToolName } = admitted;
  if (proofAccepted && !(await claimRuntimeDispatch(context))) {
    return errorResult(
      "This released runtime call was already claimed or is no longer executable. Do not redispatch it; retrieve its status before requesting a new action.",
    );
  }

  // Mutating built-ins get an org-audit row, same event vocabulary as their
  // /api/* twins (the MCP surface bypasses the HTTP audit hook entirely).
  // Target id + before-state resolve ahead of the invoke; the row itself is
  // written fire-and-forget after it.
  const auditCapture = await captureToolAuditBefore({
    toolName: resolvedToolName,
    args: admitted.args,
    organizationId: context.organizationId,
    userId: context.userId,
  });

  try {
    const result = await toolEntry.invoke({
      args: admitted.args,
      context,
      toolName,
    });

    let finalResult = result;
    if (toolEntry.outputSchema) {
      const validatedResult = validateToolResult(
        toolEntry.outputSchema,
        result,
        toolName,
      );
      if ("error" in validatedResult) {
        finalResult = validatedResult.error;
      } else {
        finalResult = validatedResult.value;
      }
    }

    await recordProducedFile({
      toolName: resolvedToolName,
      result: finalResult,
      context,
    });

    if (auditCapture) {
      trackBackgroundWork(
        recordToolAudit({
          capture: auditCapture,
          toolName: resolvedToolName,
          args: admitted.args,
          result: finalResult,
        }),
      );
    }

    return finalResult;
  } catch (error) {
    if (error instanceof ZodError) {
      return zodValidationErrorResult({ toolName, error });
    }
    // Expected policy conflicts belong in the tool result so the agent can
    // re-read and retry. Throwing makes the chat report a provider failure.
    if (
      error instanceof ApiError &&
      error.statusCode === 409 &&
      isOpenappaTool(archestraMcpBranding.getToolShortName(toolName))
    ) {
      return errorResult(error.message);
    }
    throw error;
  }
}

const runtimeToolNames = new Set<string>(OPENAPPA_RUNTIME_TOOL_SHORT_NAMES);

/**
 * Validates a built-in tool call without executing it.
 * Runs RBAC, tool assignment, tool existence, and argument validation checks.
 * Returns the error result if validation fails, or null if the call is valid.
 * Applies envelope repair to arguments first.
 * OpenAPPA uses this check so users are not asked to approve invalid calls.
 */
export async function preflightArchestraToolCall(params: {
  toolName: string;
  args: Record<string, unknown>;
  context: ArchestraContext;
}): Promise<CallToolResult | null> {
  const { toolArgs } = repairEnvelopedToolArgs({
    toolArgs: params.args,
    schema: getArchestraToolInputSchema(params.toolName),
  });
  const admitted = await admitArchestraToolCall({ ...params, args: toolArgs });
  return "error" in admitted ? admitted.error : null;
}

/**
 * Whether a built-in's runtime is configured on this deployment. The code
 * runtime tools (run_command/upload_file/download_file) run in a sandbox pod
 * and lifecycle hooks execute inside that same sandbox, so both are
 * unusable without the code runtime and advertising them would promise the
 * model a capability the call cannot deliver. The persistent-file tools only
 * touch the file store, so they stay on.
 */
function isToolRuntimeEnabled(canonicalName: string): boolean {
  const shortName = archestraMcpBranding.getToolShortName(canonicalName);
  if (isYellToolShortName(shortName)) return openappaYellEnabled();
  if (isOpenappaTool(shortName)) return openappaEnabled();
  if (shortName && isCodeRuntimeArchestraToolShortName(shortName))
    return config.skillsSandbox.enabled;
  if (getHookToolNames().has(canonicalName)) return config.hooks.enabled;
  return true;
}

// Descriptions are shipped strings frozen at module load, so they cannot read
// the branding singleton inline — it is only synced once an organization has
// been loaded. Rebranding here, where the tool list is built per reconcile, is
// what lets a white-labeled deployment advertise built-ins under its own name.
// `brandBuiltInText` is a no-op for non-branded orgs. Schemas are included
// because their field descriptions name other tools too.
function brandTools(tools: ReturnType<typeof getAllTools>) {
  const brandSchema = schemaBrander();
  return tools.map((tool) => {
    const shortName = getArchestraToolShortName(tool.name);
    const description =
      typeof tool.description === "string"
        ? archestraMcpBranding.brandBuiltInText(tool.description)
        : tool.description;

    return {
      ...tool,
      description,
      inputSchema: brandSchema(tool.inputSchema),
      ...(tool.outputSchema
        ? { outputSchema: brandSchema(tool.outputSchema) }
        : {}),
      ...(shortName
        ? { name: archestraMcpBranding.getToolName(shortName) }
        : {}),
    };
  });
}

let brandedSchemas:
  | { branding: string; bySchema: WeakMap<object, object> }
  | undefined;

// The tool list is rebuilt for every request that needs it, from schemas that
// never change, so each is copied once per branding and then shared.
function schemaBrander() {
  const branding = JSON.stringify([
    archestraMcpBranding.toolPrefix,
    archestraMcpBranding.appName,
  ]);
  if (brandedSchemas?.branding !== branding) {
    brandedSchemas = { branding, bySchema: new WeakMap() };
  }
  const { bySchema } = brandedSchemas;

  return <T extends object>(schema: T): T => {
    let branded = bySchema.get(schema) as T | undefined;
    if (!branded) {
      branded = brandSchemaDescriptions(schema);
      bySchema.set(schema, branded);
    }
    return branded;
  };
}

/** Copies a JSON schema with every `description` in it rebranded. */
function brandSchemaDescriptions<T>(node: T): T {
  if (Array.isArray(node)) {
    return node.map((item) => brandSchemaDescriptions(item)) as T;
  }
  if (typeof node !== "object" || node === null) return node;
  return Object.fromEntries(
    Object.entries(node).map(([key, child]) => [
      key,
      key === "description" && typeof child === "string"
        ? archestraMcpBranding.brandBuiltInText(child)
        : brandSchemaDescriptions(child),
    ]),
  ) as T;
}

// run_tool / search_tools are the dispatch surface (advertised implicitly in
// search_and_run_only mode), so they bypass the assignment check. Run control
// tools are the other half of every delegated-run handle: the dynamic
// per-Agent delegation tools have no assignment row, but their result promises
// that the caller can observe and control the returned run. Access to the run
// itself remains actor-scoped inside each handler. list_agent_runs is exempt
// only for the caller's own runs: by default it lists everyone's.
// request_secret is chat-implicit: it has no row to assign, and its handler
// refuses outside the chat UI.
const ASSIGNMENT_EXEMPT_SHORT_NAMES = new Set<ArchestraToolShortName>([
  TOOL_ASK_USER_SHORT_NAME,
  TOOL_REQUEST_SECRET_SHORT_NAME,
  TOOL_RUN_TOOL_SHORT_NAME,
  TOOL_SEARCH_TOOLS_SHORT_NAME,
  TOOL_GET_AGENT_RUN_SHORT_NAME,
  TOOL_STEER_AGENT_RUN_SHORT_NAME,
  TOOL_CANCEL_AGENT_RUN_SHORT_NAME,
  TOOL_POST_AGENT_RUN_MESSAGE_SHORT_NAME,
]);

// Assignment gate with the dynamic-access relaxation: an unassigned built-in
// executes anyway when the agent's "access all tools" setting allows it and
// isDynamicallyAvailableArchestraTool passes (feature gates, per-agent
// exclusions, and the query_knowledge_sources connector check) — nothing is
// assigned. RBAC already ran before this gate, so e.g. the sandbox tools
// still require agent:read.
async function resolveToolAssignment(params: {
  toolName: string;
  args: Record<string, unknown> | undefined;
  context: ArchestraContext;
}): Promise<CallToolResult | null> {
  const { toolName, context } = params;
  const shortName = archestraMcpBranding.getToolShortName(toolName);
  // Assignment is agent-scoped; org/team-token sessions rely on RBAC alone.
  if (!context.agentId || !shortName) return null;
  // The dispatch-surface tools are exempt from the assignment gate —
  // short-circuit BEFORE loading exclusion sets so every run_tool /
  // search_tools invocation skips the extra queries (excluding these tools is
  // also rejected at write time).
  if (ASSIGNMENT_EXEMPT_SHORT_NAMES.has(shortName)) return null;
  if (
    shortName === TOOL_LIST_AGENT_RUNS_SHORT_NAME &&
    params.args?.mine_only === true
  )
    return null;
  if (
    (shortName === TOOL_EXECUTE_REMEDY_PLAN_SHORT_NAME ||
      shortName === TOOL_GET_REMEDY_PLANS_SHORT_NAME ||
      shortName === TOOL_LIST_PEER_MESSAGES_SHORT_NAME ||
      shortName === TOOL_READ_PEER_MESSAGE_SHORT_NAME ||
      (isYellToolShortName(shortName) && openappaYellEnabled())) &&
    (await isGuardrailsV2Active())
  )
    return null;

  // Loaded once per invocation and threaded through both gates. Empty (no-op)
  // unless the agent has accessAllTools on and exclusions configured.
  const exclusionSets = await agentToolExclusionsService.getActiveExclusionSets(
    context.agentId,
  );
  if (
    openappaEnabled() &&
    !isAgentRunGatewayToken(context.tokenAuth) &&
    isImplicitOpenAppaReadToolShortName(shortName) &&
    !isToolIdentityExcluded(
      {
        catalogId: ARCHESTRA_MCP_CATALOG_ID,
        name: archestraMcpBranding.getToolName(shortName),
      },
      exclusionSets,
    )
  )
    return null;
  if (
    shortName === TOOL_START_AGENT_RUN_SHORT_NAME &&
    !context.suppressContentLogging &&
    context.organizationId
  ) {
    const callerAgent = await AgentModel.findGatewayAgentById(context.agentId);
    if (
      callerAgent &&
      (await callerUsesImplicitLoadBalancedRunStarter({
        agent: callerAgent,
        actorUserId: context.userId,
        exclusionSets,
        disallowOAuthApp: Boolean(
          context.tokenAuth?.oauthExecution ||
          (context.tokenAuth?.oauthClientId && !context.tokenAuth.isUserToken),
        ),
      }))
    ) {
      return null;
    }
  }
  const available = await isArchestraToolAvailableToAgent({
    toolName,
    agentId: context.agentId,
    userId: context.userId,
    oauthClientId: context.tokenAuth?.oauthClientId,
    organizationId: context.organizationId,
    exclusionSets,
  });
  if (available) return null;
  // A model that reads another agent's tool list, or a skill that names a
  // tool, calls names this caller does not have. Say whose tools these are
  // and how the user gets one, not only that the name is wrong.
  const caller =
    (await AgentModel.getAgentType(context.agentId)) === "mcp_gateway"
      ? `the "${context.agent.name}" MCP gateway`
      : `the "${context.agent.name}" agent`;
  return structuredToolErrorResult({
    error: {
      type: "tool_state",
      code: "tool_not_assigned",
      message: `Tool "${toolName}" is not available through ${caller}. Tools listed for other agents or named in a skill are not yours to call. ${toolDiscoverySteer()} If the user needs this tool, tell them it can be added to the tools of ${caller}.`,
      toolName,
    },
  });
}

/**
 * Shared validation gates between a call and a built-in handler.
 * Used by executeArchestraTool and preflightArchestraToolCall to ensure
 * consistent admission decisions.
 */
async function admitArchestraToolCall(params: {
  toolName: string;
  args: Record<string, unknown> | undefined;
  context: ArchestraContext;
}): Promise<
  | { error: CallToolResult }
  | {
      toolEntry: ArchestraRuntimeToolEntry;
      resolvedToolName: string;
      args: Record<string, unknown>;
    }
> {
  const { toolName, args, context } = params;
  // Centralized RBAC check — ensures the user has the required permission
  const rbacDenied = await checkToolPermission(toolName, context);
  if (rbacDenied) return { error: rbacDenied };

  // Centralized assignment check — an agent may only execute Archestra tools
  // that are actually assigned to it (the same set advertised by tools/list and
  // search_tools). Without this, run_tool or a raw tools/call could invoke any
  // Archestra tool the user has RBAC for, regardless of assignment. Under
  // dynamic tool access ("access all tools") unassigned built-ins are exempt
  // (see resolveToolAssignment).
  const assignmentDenied = await resolveToolAssignment({
    toolName,
    args,
    context,
  });
  if (assignmentDenied) return { error: assignmentDenied };

  const found = findToolEntry(toolName);
  if (!found) {
    throw {
      code: -32601,
      message: `No tool named "${toolName}" exists. ${toolDiscoverySteer()}`,
    };
  }
  const { toolEntry, resolvedToolName } = found;

  const parsedArgs = validateToolArgs({
    schema: toolEntry.schema,
    publicSchema: toolEntry.publicSchema,
    args,
    toolName,
  });
  if ("error" in parsedArgs) return parsedArgs;
  return { toolEntry, resolvedToolName, args: parsedArgs.value };
}

function resolveArchestraToolName(toolName: string): string | null {
  const shortName = archestraMcpBranding.getToolShortName(toolName);
  if (!shortName) {
    return null;
  }

  return getArchestraToolFullName(shortName);
}

function validateToolResult(
  schema: ZodType,
  result: CallToolResult,
  toolName: string,
): { value: CallToolResult } | { error: CallToolResult } {
  if (result.isError) {
    return { value: result };
  }

  const parsed = schema.safeParse(result.structuredContent);

  if (parsed.success) {
    return {
      value: {
        ...result,
        structuredContent: parsed.data as Record<string, unknown>,
      },
    };
  }

  return {
    error: errorResult(
      `Internal output validation error in ${toolName}: ${formatZodError(parsed.error)}`,
    ),
  };
}

/** @public — exported for testability */
export const __test = {
  validateToolResult,
  zodValidationErrorResult,
};

function validateToolArgs(params: {
  schema: ZodType;
  /**
   * The advertised schema. Errors describe it rather than `schema`, so a
   * malformed call never shows the model members only the proxy writes.
   */
  publicSchema?: ZodType;
  args: Record<string, unknown> | undefined;
  toolName: string;
}): { value: Record<string, unknown> } | { error: CallToolResult } {
  const { schema, args, toolName } = params;
  const describedSchema = params.publicSchema ?? schema;
  const parsed = schema.safeParse(args ?? {});

  if (parsed.success) {
    return { value: parsed.data as Record<string, unknown> };
  }

  // Some models JSON-encode a nested object argument as a string —
  // `{"from": "{\"type\":…}"}` — most often on union-typed parameters
  // (copy_file's `from`, upload_file's `source`). Reparse exactly the keys the
  // validation error names and re-validate once; only touching failing keys
  // means a legitimately-string parameter that happens to hold JSON can never
  // be rewritten. When the repaired call STILL fails, report the post-repair
  // error: it names the actual semantic problem (a refine, a bad union
  // variant), where the pre-repair "expected object, received string" would
  // send a model that always stringifies into an unwinnable retry loop.
  const repaired = reparseStringifiedObjectArgs(args, parsed.error);
  if (repaired) {
    const reparsed = schema.safeParse(repaired);
    if (reparsed.success) {
      return { value: reparsed.data as Record<string, unknown> };
    }
    return {
      error: zodValidationErrorResult({
        toolName,
        error: reparsed.error,
        schema: describedSchema,
      }),
    };
  }

  return {
    error: zodValidationErrorResult({
      toolName,
      error: parsed.error,
      schema: describedSchema,
    }),
  };
}

async function claimRuntimeDispatch(
  context: ArchestraContext,
): Promise<boolean> {
  const call = context.openappaRuntimeCall;
  if (!call) return false;
  // An observed call was claimed when its proof was admitted.
  if (call.observed) return true;
  return OpenAppaSpawnCorrelationModel.claimRuntimeDispatch({
    organizationId: call.session.organization_id,
    callerId: call.session.caller_id,
    sessionId: call.session.session_id,
    toolCallId: call.toolCallId,
    spawn: call.spawn,
  });
}

/**
 * Checks a runtime proof against what the proxy recorded. A proof signed while
 * enforcement was on must match a call the runtime released. One signed while
 * it was off (`observed`) must match a read the session recorded making, and
 * is claimed here: nothing ruled it, so it may only read, never launch,
 * steer, or write.
 */
async function admitRuntimeProof(params: {
  proof: unknown;
  toolName: string;
  args: Record<string, unknown>;
  context: ArchestraContext;
}): Promise<
  | {
      kind: "accepted";
      call: NonNullable<ArchestraContext["openappaRuntimeCall"]>;
    }
  | { kind: "refused"; reason: string }
> {
  const { context } = params;
  const action =
    archestraMcpBranding.getToolShortName(params.toolName) ?? params.toolName;
  const verified = context.organizationId
    ? verifyRuntimeToolProof({
        proof: params.proof,
        organizationId: context.organizationId,
        callerId: authenticatedRuntimeSpender({
          userId: context.userId,
          callerId: context.openappaSession?.caller_id,
        }),
        action,
        secret: config.openappa.offerSigningSecret,
      })
    : null;
  if (!verified || (!runtimeToolNames.has(action) && !isAgentTool(action))) {
    return {
      kind: "refused",
      reason: "OpenAPPA could not verify this runtime tool's source.",
    };
  }
  const source = await OpenAppaSessionModel.familySession({
    organizationId: verified.session.organization_id,
    sessionId: verified.session.session_id,
    callerId: verified.session.caller_id,
  });
  if (!source || source.parentId !== (verified.session.parent_id ?? null)) {
    return {
      kind: "refused",
      reason: "OpenAPPA could not find the recorded source session.",
    };
  }
  if (verified.observed) {
    if (
      verified.spawn ||
      !isObservedRead({ action, args: params.args }) ||
      !(await OpenAppaSpawnCorrelationModel.claimObservedRuntimeDispatch({
        organizationId: verified.session.organization_id,
        callerId: verified.session.caller_id,
        sessionId: verified.session.session_id,
        toolCallId: verified.toolCallId,
      }))
    ) {
      return {
        kind: "refused",
        reason: "OpenAPPA has no unclaimed record of this runtime call.",
      };
    }
    return { kind: "accepted", call: verified };
  }
  const released = await OpenAppaSpawnCorrelationModel.releasedCalls({
    organizationId: verified.session.organization_id,
    callerId: verified.session.caller_id,
    sessionId: verified.session.session_id,
    toolCallIds: [verified.toolCallId],
  });
  const release = released.get(verified.toolCallId);
  if (release?.spawn !== verified.spawn) {
    return {
      kind: "refused",
      reason: "OpenAPPA has no matching released runtime call.",
    };
  }
  return {
    kind: "accepted",
    call: {
      ...verified,
      ...(release.defersReturn ? { defersReturn: true as const } : {}),
      ...(release.noReturn ? { noReturn: true as const } : {}),
    },
  };
}

/**
 * Shared error-result builder for a tool-args ZodError: the per-issue error
 * text, a schema-derived parameter skeleton so the model can restructure the
 * call on its first failure (the built-in counterpart of run_tool's
 * third-party "Send instead:" pre-check), and machine-readable
 * `_meta.archestraValidation`, which gates run_tool's repair-note disclosure
 * (run-tool.ts). `toolName` is the resolved dispatch target, so
 * run_tool-wrapped failures carry the target's name, not the wrapper's.
 *
 * `schema` is absent only on the handler-thrown ZodError path: such an error
 * may come from an internal parse of a different shape, so a skeleton of the
 * tool's input schema would mislead — those results carry the error text only.
 */
function zodValidationErrorResult(params: {
  toolName: string;
  error: ZodError;
  schema?: ZodType;
}): CallToolResult {
  const { toolName, error, schema } = params;
  const details = schema
    ? formatZodErrorWithSchema(error, schema)
    : formatZodError(error);
  const meta: ArchestraValidationMeta = {
    toolName,
    issues: error.issues.map((issue) => ({
      code: issue.code ?? "custom",
      path: issue.path.map((segment) => String(segment)).join("."),
    })),
  };
  const lines = [`Validation error in ${toolName}: ${details}`];
  const skeleton = schema ? inputSchemaSkeleton(schema) : null;
  if (skeleton) {
    const requiredNote =
      skeleton.required.length > 0
        ? `required: ${skeleton.required.map((key) => JSON.stringify(key)).join(", ")}`
        : "none is required";
    lines.push(
      `The tool's parameters are shaped like ${skeleton.skeleton} (send only the parameters you need; ${requiredNote}).`,
    );
  }
  return {
    ...errorResult(lines.join("\n")),
    _meta: { archestraValidation: meta },
  };
}

/**
 * Top-level parameter skeleton of a tool's Zod input schema, via its published
 * JSON form. Best-effort: null when the schema cannot be converted or declares
 * no readable properties — the error text still stands alone.
 */
function inputSchemaSkeleton(
  schema: ZodType,
): { skeleton: string; required: string[] } | null {
  try {
    return toolParamsSkeleton(z.toJSONSchema(schema, { io: "input" }));
  } catch {
    return null;
  }
}

/** Built-ins whose successful result names a file the run just wrote. */
const FILE_PRODUCING_SHORT_NAMES: ReadonlySet<string> = new Set([
  TOOL_SAVE_FILE_SHORT_NAME,
  TOOL_DOWNLOAD_FILE_SHORT_NAME,
  TOOL_COPY_FILE_SHORT_NAME,
]);

/**
 * Deliver a file the run just wrote with the run's reply: hand it to the run's
 * sink (a ChatOps run posts it into the thread), and link it to the A2A task
 * the run belongs to, so the task's response artifact delivers it as a file
 * part. Only the dispatcher sees every write — a direct call, a `run_tool`
 * dispatch, a delegated child sharing the parent's run id and sink — and the
 * result's `fileId` is stripped before the model's message records it. A copy
 * into an open app's namespace is the app's, not an output. A failure to
 * record never fails the write.
 */
async function recordProducedFile(params: {
  toolName: string;
  result: CallToolResult;
  context: ArchestraContext;
}): Promise<void> {
  const { result, context } = params;
  if (result.isError) return;
  const shortName = getArchestraToolShortName(params.toolName);
  if (!shortName || !FILE_PRODUCING_SHORT_NAMES.has(shortName)) return;
  const output = result.structuredContent as
    | { fileId?: unknown; destination?: unknown }
    | undefined;
  if (typeof output?.fileId !== "string" || output.destination === "app") {
    return;
  }
  if (context.userId && context.organizationId) {
    context.generatedImages?.addSavedFile({
      fileId: output.fileId,
      organizationId: context.organizationId,
      userId: context.userId,
    });
  }
  if (!context.runId) return;
  try {
    await A2ATaskFileModel.recordForTask({
      taskId: context.runId,
      fileId: output.fileId,
    });
  } catch (error) {
    logger.warn(
      { error, runId: context.runId, fileId: output.fileId },
      "[ArchestraMcpServer] Failed to link a produced file to its A2A task",
    );
  }
}
