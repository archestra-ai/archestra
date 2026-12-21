import { isDeepStrictEqual } from "node:util";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import logger from "@/logging";
import {
  extractAuditResourceName,
  sanitizeAuditSnapshot,
} from "@/middleware/audit-log-hook";
import A2aRemoteAgentModel from "@/models/a2a-remote-agent";
import A2ATaskModel from "@/models/a2a/task";
import AgentModel from "@/models/agent";
import AgentRunModel from "@/models/agent-run";
import AgentToolModel from "@/models/agent-tool";
import AgentWorkspaceModel from "@/models/agent-workspace";
import AppModel from "@/models/app";
import AuditLogModel from "@/models/audit-log";
import EnvironmentModel from "@/models/environment";
import GuardrailsEnvironmentPolicyModel from "@/models/guardrails-environment-policy";
import GuardrailsPolicyModel from "@/models/guardrails-policy";
import HookFileModel from "@/models/hook-file";
import InternalMcpCatalogModel from "@/models/internal-mcp-catalog";
import KnowledgeBaseModel from "@/models/knowledge-base";
import KnowledgeBaseConnectorModel from "@/models/knowledge-base-connector";
import LimitModel from "@/models/limit";
import LlmProviderApiKeyModel from "@/models/llm-provider-api-key";
import ManagedOauthClientModel from "@/models/managed-oauth-client";
import McpServerModel from "@/models/mcp-server";
import ModelModel from "@/models/model";
import ModelPoolModel from "@/models/model-pool";
import OauthClientFederatedCredentialModel from "@/models/oauth-client-federated-credential";
import OpenAppaCredentialBindingModel from "@/models/openappa-credential-binding";
import OpenAppaGithubSyncModel from "@/models/openappa-github-sync";
import OpenAppaYellModel from "@/models/openappa-yell";
import OrganizationModel from "@/models/organization";
import OrganizationRoleModel from "@/models/organization-role";
import PluginModel from "@/models/plugin";
import ProjectModel from "@/models/project";
import ResourcePermissionPolicyModel from "@/models/resource-permission-policy";
import RuntimeCredentialDefinitionModel from "@/models/runtime-credential-definition";
import ScheduleTriggerModel from "@/models/schedule-trigger";
import ServiceAccountModel from "@/models/service-account";
import ServiceAccountFederatedCredentialModel from "@/models/service-account-federated-credential";
import SkillModel from "@/models/skill";
import TeamModel from "@/models/team";
import UserModel from "@/models/user";
import VirtualApiKeyModel from "@/models/virtual-api-key";
import WorkloadIdentityProviderModel from "@/models/workload-identity-provider";
import { reportAuditWriteFailure } from "@/observability/metrics/audit";
import { environmentKey } from "@/openappa/environment-key";
import { parseSkillManifest, SkillParseError } from "@/skills/parser";
import type { AuditEventName } from "@/types/audit-log";

// === Public surface

type ArchestraToolAuditContext = {
  organizationId: string;
  userId: string;
};

/**
 * How to audit one mutating Archestra MCP tool. Mirrors the HTTP registry
 * (`AUDITABLE_ROUTES`): same event vocabulary, same per-model snapshot
 * fetchers, so a mutation reads identically in the audit log whether it
 * arrived over `/api/*` or through the MCP surface.
 */
type ArchestraToolAuditSpec = {
  resourceType: string;
  action: AuditEventName;
  /** Some tools create a resource only in one of their successful branches. */
  recordWhen?: (result: CallToolResult) => boolean;
  /** Match HTTP mutations that skip auditing successful, unchanged state. */
  skipUnchanged?: boolean;
  beforeFromArgs?: (args: Record<string, unknown>) => Record<string, unknown>;
  afterFromResult?: (
    result: Record<string, unknown>,
  ) => Record<string, unknown>;
  /**
   * The `before` snapshot from the tool's result, for a batch whose changed
   * targets are known only once it ran. Applies on success.
   */
  beforeFromResult?: (
    result: Record<string, unknown>,
  ) => Record<string, unknown>;
  /** Pick the target id straight from validated tool args (edits/deletes). */
  idFromArgs?: (args: Record<string, unknown>) => string | null;
  /** Pick the created id from the tool's structuredContent on success. */
  idFromResult?: (
    structured: Record<string, unknown> | undefined,
  ) => string | null;
  /** Pre-invoke lookup for name-addressed targets (skills). */
  lookupIdBefore?: (
    args: Record<string, unknown>,
    ctx: ArchestraToolAuditContext,
  ) => Promise<string | null>;
  /** Post-invoke lookup for creates whose results carry no structured id. */
  lookupIdAfter?: (
    args: Record<string, unknown>,
    ctx: ArchestraToolAuditContext,
  ) => Promise<string | null>;
  /**
   * The org itself is the audited resource (bulk operations) — mirrors the
   * HTTP registry's `resourceIdSource: "organizationContext"`.
   */
  useOrganizationAsResource?: boolean;
  /** `args` are the tool's arguments, for a target the id alone does not name. */
  fetchById?: (
    id: string,
    organizationId: string,
    args: Record<string, unknown>,
  ) => Promise<Record<string, unknown> | null>;
};

/** Resolved pre-invoke state the dispatch threads through to the writer. */
type ArchestraToolAuditCapture = {
  spec: ArchestraToolAuditSpec;
  ctx: ArchestraToolAuditContext;
  targetId: string | null;
  before: Record<string, unknown> | null;
  occurredAt: Date;
};

/**
 * Whether a tool writes an audit row.
 * @public — the coverage test uses it to find mutating tools that write none.
 */
export function isToolAudited(toolName: string): boolean {
  return getToolAuditSpec(toolName) !== undefined;
}

/**
 * Spec for a tool by its full (`archestra__x`) or short name; undefined for
 * read-only tools and for the mutations `UNAUDITED_MUTATING_TOOLS` lists with
 * a reason. Each spec carries the event and snapshot of the tool's route in
 * `AUDITABLE_ROUTES`.
 */
function getToolAuditSpec(toolName: string): ToolAuditSpecEntry | undefined {
  return TOOL_AUDIT_SPECS[toolName.replace(/^archestra__/, "")];
}

/**
 * A spec, or a choice of spec by the call's arguments: one tool over several
 * kinds of resource records the event each kind's route records. Null means
 * this call writes no row.
 */
type ToolAuditSpecEntry =
  | ArchestraToolAuditSpec
  | ((args: Record<string, unknown>) => ArchestraToolAuditSpec | null);

/**
 * Resolve the audited target id and `before` snapshot ahead of the tool's
 * execution. Returns null when the tool isn't audited or the context lacks an
 * authenticated user (app-proxy calls without a user session are skipped).
 */
export async function captureToolAuditBefore(params: {
  toolName: string;
  args: Record<string, unknown>;
  organizationId: string | undefined;
  userId: string | undefined;
}): Promise<ArchestraToolAuditCapture | null> {
  const entry = getToolAuditSpec(params.toolName);
  const spec = typeof entry === "function" ? entry(params.args) : entry;
  if (!spec || !params.organizationId || !params.userId) return null;

  const ctx: ArchestraToolAuditContext = {
    organizationId: params.organizationId,
    userId: params.userId,
  };
  const capture: ArchestraToolAuditCapture = {
    spec,
    ctx,
    targetId: null,
    before: null,
    occurredAt: new Date(),
  };

  try {
    capture.targetId = spec.useOrganizationAsResource
      ? ctx.organizationId
      : (spec.idFromArgs?.(params.args) ??
        (await spec.lookupIdBefore?.(params.args, ctx)) ??
        null);
    // Creates have no prior state; everything else snapshots it when the
    // target resolved.
    if (spec.beforeFromArgs) {
      capture.before = sanitizeAuditSnapshot(spec.beforeFromArgs(params.args));
    } else if (
      capture.targetId &&
      spec.fetchById &&
      !spec.action.endsWith(".created")
    ) {
      capture.before = sanitizeAuditSnapshot(
        await spec.fetchById(capture.targetId, ctx.organizationId, params.args),
      );
    }
  } catch (err) {
    logger.error(
      { err, toolName: params.toolName },
      "audit: mcp before-state failed",
    );
  }
  return capture;
}

/**
 * Write the audit row for an executed mutating tool. Fire-and-forget from the
 * dispatch (`void recordToolAudit(...)`): audit persistence must never fail or
 * slow a tool call, mirroring the HTTP onResponse hook.
 */
export async function recordToolAudit(params: {
  capture: ArchestraToolAuditCapture;
  toolName: string;
  args: Record<string, unknown>;
  result: CallToolResult;
}): Promise<void> {
  const { capture, toolName, args, result } = params;
  const { spec, ctx } = capture;
  if (spec.recordWhen && !spec.recordWhen(result)) return;
  try {
    const outcome = result.isError ? "failure" : "success";

    let resourceId = capture.targetId;
    if (!resourceId && outcome === "success") {
      resourceId =
        spec.idFromResult?.(
          result.structuredContent as Record<string, unknown> | undefined,
        ) ??
        (await spec.lookupIdAfter?.(args, ctx)) ??
        null;
    }

    const before =
      outcome === "success" && spec.beforeFromResult
        ? sanitizeAuditSnapshot(
            spec.beforeFromResult(result.structuredContent ?? {}),
          )
        : capture.before;
    const after =
      outcome === "success" && spec.afterFromResult
        ? sanitizeAuditSnapshot(
            spec.afterFromResult(result.structuredContent ?? {}),
          )
        : outcome === "success" &&
            !spec.action.endsWith(".deleted") &&
            resourceId &&
            spec.fetchById
          ? sanitizeAuditSnapshot(
              await spec.fetchById(resourceId, ctx.organizationId, args),
            )
          : null;

    if (
      outcome === "success" &&
      spec.skipUnchanged &&
      isDeepStrictEqual(before, after)
    )
      return;

    const actor = await UserModel.getById(ctx.userId);
    await AuditLogModel.create({
      organizationId: ctx.organizationId,
      actorId: ctx.userId,
      actorType: "user",
      actorName: actor?.name ?? null,
      actorEmail: actor?.email ?? null,
      action: spec.action,
      outcome,
      resourceType: spec.resourceType,
      resourceId,
      resourceName: extractAuditResourceName(after, before),
      before,
      after,
      httpMethod: null,
      // Not an HTTP path, but the column is the log's searchable "where" —
      // record the tool surface so admins can tell MCP-originated rows apart
      // and filter on the tool name.
      httpPath: `mcp-tool:${toolName}`,
      httpRoute: null,
      httpStatus: null,
      requestId: null,
      sourceIp: null,
      userAgent: null,
      occurredAt: capture.occurredAt,
    });
  } catch (err) {
    logger.error(
      { err, toolName },
      "audit: failed to write MCP tool audit row",
    );
    reportAuditWriteFailure({
      source: "mcp_tool",
      resourceType: spec.resourceType,
    });
  }
}

// === Internal: per-tool spec registry

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);

/**
 * The policy texts a rules move saved, as one snapshot: each by the
 * environment whose policy it is (the organization's has none), its path and
 * one of its revisions.
 */
function movedPolicyDocuments(
  result: Record<string, unknown>,
  revision: "revision" | "previousRevision",
): Record<string, unknown> {
  const documents = (
    Array.isArray(result.documents) ? result.documents : []
  ).flatMap((entry) => {
    if (typeof entry !== "object" || entry === null) return [];
    const document = entry as Record<string, unknown>;
    const environment = document.environment as { id?: unknown } | null;
    return [
      {
        id: str(environment?.id) ?? "organization",
        name: str(document.path),
        revision: document[revision] ?? null,
      },
    ];
  });
  return {
    name: documents.map((document) => document.name).join(", "),
    documents,
  };
}

/**
 * A federated credential tool's spec: the owner's kind decides the event,
 * as each kind's routes record it. A call naming neither owner is refused
 * before it changes anything, and writes no row.
 */
function federatedCredentialSpec(
  args: Record<string, unknown>,
  verb: "created" | "updated" | "deleted",
): ArchestraToolAuditSpec | null {
  const kind = args.serviceAccountId
    ? "serviceAccountFederatedCredential"
    : args.oauthClientId
      ? "oauthClientFederatedCredential"
      : null;
  if (!kind) return null;
  const model =
    kind === "serviceAccountFederatedCredential"
      ? ServiceAccountFederatedCredentialModel
      : OauthClientFederatedCredentialModel;
  return {
    resourceType: kind,
    action: `${kind}.${verb}`,
    ...(verb === "created"
      ? { idFromResult: (s) => str(s?.id) }
      : { idFromArgs: (a) => str(a.credentialId) }),
    fetchById: (id, orgId) => model.findByIdForAudit(id, orgId),
  };
}

/**
 * Resolve a skill by the name tools address it with. Only an unambiguous
 * match is used — with duplicate names across scopes the row still records
 * the action and actor, just without a snapshot.
 */
async function skillIdByName(
  name: unknown,
  ctx: ArchestraToolAuditContext,
): Promise<string | null> {
  if (typeof name !== "string" || !name) return null;
  const candidates = await SkillModel.findAllByName(ctx.organizationId, name);
  return candidates.length === 1 ? candidates[0].id : null;
}

/**
 * After create_skill succeeds, find the created row: the skill named in the
 * manifest, authored by the caller (create_skill always creates a personal
 * skill owned by the calling user).
 */
async function createdSkillId(
  args: Record<string, unknown>,
  ctx: ArchestraToolAuditContext,
): Promise<string | null> {
  if (typeof args.content !== "string") return null;
  let name: string;
  try {
    name = parseSkillManifest(args.content).name;
  } catch (error) {
    if (error instanceof SkillParseError) return null;
    throw error;
  }
  const candidates = await SkillModel.findAllByName(ctx.organizationId, name);
  const own = candidates.filter((s) => s.authorId === ctx.userId);
  if (own.length === 0) return null;
  return own.reduce((a, b) => (a.createdAt > b.createdAt ? a : b)).id;
}

const agentFetch = (id: string, orgId: string) =>
  AgentModel.findByIdForAudit(id, orgId);
const teamFetch = (id: string, orgId: string) =>
  TeamModel.findByIdForAudit(id, orgId);
const skillFetch = (id: string, orgId: string) =>
  SkillModel.findByIdForAudit(id, orgId);
const appFetch = (id: string, orgId: string) =>
  AppModel.findByIdForAudit(id, orgId);
const catalogFetch = (id: string, orgId: string) =>
  InternalMcpCatalogModel.findByIdForAudit(id, orgId);
const connectorFetch = (id: string, orgId: string) =>
  KnowledgeBaseConnectorModel.findByIdForAudit(id, orgId);
const assignmentCountFetch = (id: string, _orgId: string) =>
  AgentToolModel.countAssignmentsForOrganization(id);

const agentCreateSpec: ArchestraToolAuditSpec = {
  resourceType: "agent",
  action: "agent.created",
  idFromResult: (s) => str(s?.id),
  fetchById: agentFetch,
};
/** A settings group's PATCH, as the routes record it under /api/organization. */
const organizationSettingsSpec: ArchestraToolAuditSpec = {
  resourceType: "organization",
  action: "organization.updated",
  useOrganizationAsResource: true,
  fetchById: (id, orgId) => OrganizationModel.findByIdForAudit(id, orgId),
};

const agentEditSpec: ArchestraToolAuditSpec = {
  resourceType: "agent",
  action: "agent.updated",
  idFromArgs: (a) => str(a.id),
  fetchById: agentFetch,
};

/**
 * A move of rules between the policies saves several of their texts: each is
 * listed, with the revision it replaced and the one it saved.
 */
const policyMoveSpec: ArchestraToolAuditSpec = {
  resourceType: "guardrailsPolicy",
  action: "guardrailsPolicy.updated",
  useOrganizationAsResource: true,
  skipUnchanged: true,
  beforeFromResult: (result) =>
    movedPolicyDocuments(result, "previousRevision"),
  afterFromResult: (result) => movedPolicyDocuments(result, "revision"),
};

/**
 * The organization's policy. Under Git sync a change to it, or a move of
 * rules (which names the commit its preview read), opens a pull request and
 * saves nothing: its row's before and after are the same.
 */
const organizationPolicySpec: ArchestraToolAuditSpec = {
  resourceType: "guardrailsPolicy",
  action: "guardrailsPolicy.updated",
  useOrganizationAsResource: true,
  fetchById: (id, orgId) => GuardrailsPolicyModel.findByIdForAudit(id, orgId),
};

const TOOL_AUDIT_SPECS: Record<string, ToolAuditSpecEntry> = {
  create_schedule_trigger: {
    resourceType: "scheduleTrigger",
    action: "scheduleTrigger.created",
    recordWhen: (result) => result.structuredContent?.created !== false,
    idFromResult: (s) => str(s?.id),
    fetchById: (id, orgId) => ScheduleTriggerModel.findByIdForAudit(id, orgId),
  },
  update_schedule_trigger: {
    resourceType: "scheduleTrigger",
    action: "scheduleTrigger.updated",
    idFromArgs: (a) => str(a.schedule_trigger_id),
    fetchById: (id, orgId) => ScheduleTriggerModel.findByIdForAudit(id, orgId),
  },
  delete_schedule_trigger: {
    resourceType: "scheduleTrigger",
    action: "scheduleTrigger.deleted",
    idFromArgs: (a) => str(a.schedule_trigger_id),
    fetchById: (id, orgId) => ScheduleTriggerModel.findByIdForAudit(id, orgId),
  },
  enable_schedule_trigger: {
    resourceType: "scheduleTrigger",
    action: "scheduleTrigger.updated",
    idFromArgs: (a) => str(a.schedule_trigger_id),
    fetchById: (id, orgId) => ScheduleTriggerModel.findByIdForAudit(id, orgId),
  },
  disable_schedule_trigger: {
    resourceType: "scheduleTrigger",
    action: "scheduleTrigger.updated",
    idFromArgs: (a) => str(a.schedule_trigger_id),
    fetchById: (id, orgId) => ScheduleTriggerModel.findByIdForAudit(id, orgId),
  },
  run_schedule_trigger_now: {
    resourceType: "scheduleTrigger",
    action: "scheduleTrigger.triggered",
    idFromArgs: (a) => str(a.schedule_trigger_id),
    fetchById: (id, orgId) => ScheduleTriggerModel.findByIdForAudit(id, orgId),
    afterFromResult: (s) => ({
      runId: s.id,
      triggerId: s.trigger_id,
      status: s.status,
      runKind: s.run_kind,
    }),
  },

  resolve_openappa_yell: {
    resourceType: "openappaYell",
    action: "openappaYell.updated",
    idFromArgs: (args) => str(args.id),
    fetchById: (id, orgId) => OpenAppaYellModel.findByIdForAudit(id, orgId),
  },
  // The organization's policy, or with `environment`, that environment's own;
  // with `move`, each of the policy's texts the move saved, or under Git
  // sync, where the move is a pull request, the organization's policy.
  update_guardrails_policy: (args) => {
    if (args.move && typeof args.move === "object")
      return str((args.move as { commit?: unknown }).commit)
        ? organizationPolicySpec
        : policyMoveSpec;
    return str(args.environment)
      ? {
          resourceType: "guardrailsPolicy",
          action: "guardrailsPolicy.updated",
          idFromArgs: (a) => environmentKey(str(a.environment)),
          fetchById: (environment, orgId) =>
            GuardrailsEnvironmentPolicyModel.findByIdForAudit(
              environment,
              orgId,
            ),
        }
      : organizationPolicySpec;
  },
  bind_guardrails_credential: {
    resourceType: "openappaCredentialBinding",
    action: "openappaCredentialBinding.updated",
    idFromArgs: (args) => str(args.variable),
    fetchById: (variable, orgId) =>
      OpenAppaCredentialBindingModel.findByIdForAudit(variable, orgId),
  },
  create_guardrails_repository: {
    resourceType: "organization",
    action: "organization.updated",
    useOrganizationAsResource: true,
    fetchById: (id, orgId) =>
      OpenAppaGithubSyncModel.findByIdForAudit(id, orgId),
  },
  connect_guardrails_repository: {
    resourceType: "organization",
    action: "organization.updated",
    useOrganizationAsResource: true,
    fetchById: (id, orgId) =>
      OpenAppaGithubSyncModel.findByIdForAudit(id, orgId),
  },
  sync_guardrails_repository: {
    resourceType: "organization",
    action: "organization.updated",
    useOrganizationAsResource: true,
    fetchById: (id, orgId) =>
      OpenAppaGithubSyncModel.findByIdForAudit(id, orgId),
  },
  write_workspace_file: {
    resourceType: "agentRun",
    action: "agentRun.updated",
    idFromArgs: (args) => str(args.run_id),
    beforeFromArgs: (args) => ({
      workspaceFile: { path: args.path, writeApplied: false },
    }),
    afterFromResult: (result) => ({
      workspaceFile: {
        path: result.path,
        writeApplied: true,
        size: result.size,
        sha256: result.sha256,
      },
    }),
  },
  delete_workspace: {
    resourceType: "agentRun",
    action: "agentRun.updated",
    idFromArgs: (args) => str(args.run_id),
    fetchById: async (id, organizationId) => {
      const run = await AgentRunModel.findByTaskId(id);
      if (run?.organizationId !== organizationId) return null;
      const workspace = await AgentWorkspaceModel.findByWorkloadName(
        run.workloadName,
      );
      return workspace?.organizationId === organizationId
        ? { workspaceState: workspace.state }
        : null;
    },
  },
  steer_agent_run: {
    resourceType: "agentRun",
    action: "agentRun.created",
    // Steering a live terminal creates no run turn; continuing a finished
    // run in its retained workspace does.
    recordWhen: (result) =>
      !result.isError && result.structuredContent?.status === "continued",
    idFromResult: (result) => str(result?.run_id),
    fetchById: async (id, organizationId) => {
      const taskId = await AgentRunModel.findCurrentTurnTaskId({
        runId: id,
        organizationId,
      });
      const task = taskId ? await A2ATaskModel.findById(taskId) : null;
      if (!task?.agentId) return null;
      const agent = await AgentModel.findById(task.agentId);
      if (agent?.organizationId !== organizationId) return null;
      // Do not retain messages, terminal content, or credentials in the audit.
      return { taskId: task.id, agentId: task.agentId, state: task.state };
    },
  },
  // Agents / MCP gateways (all rows in the agents table).
  create_agent: agentCreateSpec,
  create_mcp_gateway: agentCreateSpec,
  edit_agent: agentEditSpec,
  delete_agent: {
    resourceType: "agent",
    action: "agent.deleted",
    idFromArgs: (a) => str(a.id),
    fetchById: agentFetch,
  },
  edit_mcp_gateway: agentEditSpec,
  patch_agent_skill_policy: { ...agentEditSpec, skipUnchanged: true },

  // One tool over several kinds: each call records its route's event.
  transfer_ownership: (args) => {
    const fetchers: Record<
      string,
      [
        string,
        AuditEventName,
        (id: string, orgId: string) => Promise<Record<string, unknown> | null>,
      ]
    > = {
      agent: ["agent", "agent.updated", AgentModel.findByIdForAudit],
      skill: ["skill", "skill.updated", SkillModel.findByIdForAudit],
      plugin: ["plugin", "plugin.updated", PluginModel.findByIdForAudit],
      project: ["project", "project.updated", ProjectModel.findByIdForAudit],
      app: ["app", "app.updated", AppModel.findByIdForAudit],
      mcp_registry_entry: [
        "internalMcpCatalog",
        "internalMcpCatalog.updated",
        InternalMcpCatalogModel.findByIdForAudit,
      ],
      remote_agent: [
        "agent",
        "agent.updated",
        A2aRemoteAgentModel.findByIdForAudit,
      ],
    };
    const chosen = fetchers[str(args.kind) ?? ""];
    if (!chosen) return null;
    const [resourceType, action, fetch] = chosen;
    return {
      resourceType,
      action,
      idFromArgs: (a) => str(a.id),
      fetchById: (id, orgId) => fetch(id, orgId),
      skipUnchanged: true,
    };
  },

  // Roles
  create_role: {
    resourceType: "role",
    action: "role.created",
    idFromResult: (s) => str(s?.id),
    fetchById: (id, orgId) => OrganizationRoleModel.findByIdForAudit(id, orgId),
  },
  update_role: {
    resourceType: "role",
    action: "role.updated",
    idFromArgs: (a) => str(a.id),
    fetchById: (id, orgId) => OrganizationRoleModel.findByIdForAudit(id, orgId),
  },
  delete_role: {
    resourceType: "role",
    action: "role.deleted",
    idFromArgs: (a) => str(a.id),
    fetchById: (id, orgId) => OrganizationRoleModel.findByIdForAudit(id, orgId),
  },

  // Service accounts
  create_service_account: {
    resourceType: "serviceAccount",
    action: "serviceAccount.created",
    idFromResult: (s) => str(s?.id),
    fetchById: (id, orgId) => ServiceAccountModel.findByIdForAudit(id, orgId),
  },
  update_service_account: {
    resourceType: "serviceAccount",
    action: "serviceAccount.updated",
    idFromArgs: (a) => str(a.id),
    fetchById: (id, orgId) => ServiceAccountModel.findByIdForAudit(id, orgId),
  },
  delete_service_account: {
    resourceType: "serviceAccount",
    action: "serviceAccount.deleted",
    idFromArgs: (a) => str(a.id),
    fetchById: (id, orgId) => ServiceAccountModel.findByIdForAudit(id, orgId),
  },

  // Environments
  create_environment: {
    resourceType: "environment",
    action: "environment.created",
    idFromResult: (s) => str(s?.id),
    fetchById: (id, orgId) => EnvironmentModel.findByIdForAudit(id, orgId),
  },
  update_environment: {
    resourceType: "environment",
    action: "environment.updated",
    idFromArgs: (a) => str(a.id),
    fetchById: (id, orgId) => EnvironmentModel.findByIdForAudit(id, orgId),
  },
  delete_environment: {
    resourceType: "environment",
    action: "environment.deleted",
    idFromArgs: (a) => str(a.id),
    fetchById: (id, orgId) => EnvironmentModel.findByIdForAudit(id, orgId),
  },

  // Organization settings
  update_skills_settings: organizationSettingsSpec,
  update_connection_settings: organizationSettingsSpec,
  update_knowledge_settings: organizationSettingsSpec,
  update_mcp_settings: organizationSettingsSpec,
  update_security_settings: organizationSettingsSpec,
  update_auth_settings: organizationSettingsSpec,
  update_agent_settings: organizationSettingsSpec,
  update_integration_settings: organizationSettingsSpec,
  update_default_environment: organizationSettingsSpec,

  // OAuth clients
  update_oauth_client: {
    resourceType: "oauthClient",
    action: "oauthClient.updated",
    idFromArgs: (a) => str(a.id),
    fetchById: (id, orgId) =>
      ManagedOauthClientModel.findByIdForAudit(id, orgId),
  },
  delete_oauth_client: {
    resourceType: "oauthClient",
    action: "oauthClient.deleted",
    idFromArgs: (a) => str(a.id),
    fetchById: (id, orgId) =>
      ManagedOauthClientModel.findByIdForAudit(id, orgId),
  },

  // Workload identity providers, as their routes record.
  create_workload_identity_provider: {
    resourceType: "workloadIdentityProvider",
    action: "workloadIdentityProvider.created",
    idFromResult: (s) => str(s?.id),
    fetchById: (id, orgId) =>
      WorkloadIdentityProviderModel.findByIdForAudit(id, orgId),
  },
  update_workload_identity_provider: {
    resourceType: "workloadIdentityProvider",
    action: "workloadIdentityProvider.updated",
    idFromArgs: (a) => str(a.id),
    fetchById: (id, orgId) =>
      WorkloadIdentityProviderModel.findByIdForAudit(id, orgId),
  },
  delete_workload_identity_provider: {
    resourceType: "workloadIdentityProvider",
    action: "workloadIdentityProvider.deleted",
    idFromArgs: (a) => str(a.id),
    fetchById: (id, orgId) =>
      WorkloadIdentityProviderModel.findByIdForAudit(id, orgId),
  },
  // Federated credentials: the event of the owner's kind, as each kind's
  // routes record. The credential is also the audited resource when one of
  // its agents is removed.
  create_federated_credential: (args) =>
    federatedCredentialSpec(args, "created"),
  update_federated_credential: (args) =>
    federatedCredentialSpec(args, "updated"),
  delete_federated_credential: (args) =>
    federatedCredentialSpec(args, "deleted"),
  remove_workload_agent: {
    resourceType: "oauthClientFederatedCredential",
    action: "oauthClientFederatedCredential.agent_removed",
    idFromArgs: (a) => str(a.credentialId),
    fetchById: (id, orgId) =>
      OauthClientFederatedCredentialModel.findByIdForAudit(id, orgId),
  },

  // Members: one row for the batch, naming only the removed targets, as the
  // bulk route records.
  remove_members: {
    resourceType: "member",
    action: "member.bulk_deleted",
    useOrganizationAsResource: true,
    recordWhen: (result) =>
      !result.isError &&
      Array.isArray(result.structuredContent?.succeeded) &&
      result.structuredContent.succeeded.length > 0,
    beforeFromResult: (result) => ({ members: result.succeeded }),
    afterFromResult: () => ({ members: [] }),
  },

  // Models
  update_llm_model: {
    resourceType: "llmModel",
    action: "llmModel.updated",
    idFromArgs: (a) => str(a.id),
    fetchById: (id, orgId) => ModelModel.findByIdForAudit(id, orgId),
  },
  delete_llm_model: {
    resourceType: "llmModel",
    action: "llmModel.deleted",
    idFromArgs: (a) => str(a.id),
    fetchById: (id, orgId) => ModelModel.findByIdForAudit(id, orgId),
  },

  // Provider keys
  update_llm_provider_key: {
    resourceType: "llmProviderApiKey",
    action: "llmProviderApiKey.updated",
    idFromArgs: (a) => str(a.id),
    fetchById: (id, orgId) =>
      LlmProviderApiKeyModel.findByIdForAudit(id, orgId),
  },
  delete_llm_provider_key: {
    resourceType: "llmProviderApiKey",
    action: "llmProviderApiKey.deleted",
    idFromArgs: (a) => str(a.id),
    fetchById: (id, orgId) =>
      LlmProviderApiKeyModel.findByIdForAudit(id, orgId),
  },

  // Virtual keys
  create_virtual_key: {
    resourceType: "virtualApiKey",
    action: "virtualApiKey.created",
    idFromResult: (s) => str(s?.id),
    fetchById: (id, orgId) => VirtualApiKeyModel.findByIdForAudit(id, orgId),
  },
  update_virtual_key: {
    resourceType: "virtualApiKey",
    action: "virtualApiKey.updated",
    idFromArgs: (a) => str(a.id),
    fetchById: (id, orgId) => VirtualApiKeyModel.findByIdForAudit(id, orgId),
  },
  delete_virtual_key: {
    resourceType: "virtualApiKey",
    action: "virtualApiKey.deleted",
    idFromArgs: (a) => str(a.id),
    fetchById: (id, orgId) => VirtualApiKeyModel.findByIdForAudit(id, orgId),
  },

  // Model pools
  create_model_pool: {
    resourceType: "modelPool",
    action: "modelPool.created",
    idFromResult: (s) => str(s?.id),
    fetchById: (id, orgId) => ModelPoolModel.findByIdForAudit(id, orgId),
  },
  update_model_pool: {
    resourceType: "modelPool",
    action: "modelPool.updated",
    idFromArgs: (a) => str(a.id),
    fetchById: (id, orgId) => ModelPoolModel.findByIdForAudit(id, orgId),
  },
  delete_model_pool: {
    resourceType: "modelPool",
    action: "modelPool.deleted",
    idFromArgs: (a) => str(a.id),
    fetchById: (id, orgId) => ModelPoolModel.findByIdForAudit(id, orgId),
  },

  // Hooks
  create_hook: {
    resourceType: "hook",
    action: "hook.created",
    idFromResult: (s) =>
      str((s?.hook as Record<string, unknown> | undefined)?.id),
    fetchById: (id, orgId) => HookFileModel.findByIdForAudit(id, orgId),
  },
  update_hook: {
    resourceType: "hook",
    action: "hook.updated",
    idFromArgs: (a) => str(a.id),
    fetchById: (id, orgId) => HookFileModel.findByIdForAudit(id, orgId),
  },
  delete_hook: {
    resourceType: "hook",
    action: "hook.deleted",
    idFromArgs: (a) => str(a.id),
    fetchById: (id, orgId) => HookFileModel.findByIdForAudit(id, orgId),
  },

  // Projects
  create_project_from_conversation: {
    resourceType: "project",
    action: "project.created",
    idFromResult: (s) => str(s?.project_id),
    fetchById: (id, orgId) => ProjectModel.findByIdForAudit(id, orgId),
  },
  link_app_to_project: {
    resourceType: "project",
    action: "project.updated",
    idFromArgs: (a) => str(a.project_id),
    fetchById: (id, orgId) => ProjectModel.findByIdForAudit(id, orgId),
    skipUnchanged: true,
  },
  unlink_app_from_project: {
    resourceType: "project",
    action: "project.updated",
    idFromArgs: (a) => str(a.project_id),
    fetchById: (id, orgId) => ProjectModel.findByIdForAudit(id, orgId),
    skipUnchanged: true,
  },

  // Runtime credentials, named by key as on the `/api/credentials/:key` routes.
  create_runtime_credential: {
    resourceType: "credential",
    action: "credential.created",
    idFromResult: (s) => str(s?.key),
    fetchById: (key, orgId) =>
      RuntimeCredentialDefinitionModel.findByKeyForAudit(key, orgId),
  },
  update_runtime_credential: {
    resourceType: "credential",
    action: "credential.updated",
    idFromArgs: (a) => str(a.key),
    fetchById: (key, orgId) =>
      RuntimeCredentialDefinitionModel.findByKeyForAudit(key, orgId),
  },
  delete_runtime_credential: {
    resourceType: "credential",
    action: "credential.deleted",
    idFromArgs: (a) => str(a.key),
    fetchById: (key, orgId) =>
      RuntimeCredentialDefinitionModel.findByKeyForAudit(key, orgId),
  },

  // The policy is named by its scope and the resource type together.
  update_resource_permissions: {
    resourceType: "resourcePermissions",
    action: "resourcePermissions.updated",
    idFromArgs: (args) => str(args.scope),
    fetchById: (scope, orgId, args) =>
      ResourcePermissionPolicyModel.findByIdForAudit(scope, orgId, args),
    skipUnchanged: true,
  },

  // Teams (incl. membership and external-group mutations — team.updated with
  // the members/externalGroups diff, same as the HTTP child routes).
  create_team: {
    resourceType: "team",
    action: "team.created",
    idFromResult: (s) =>
      str((s?.team as Record<string, unknown> | undefined)?.id),
    fetchById: teamFetch,
  },
  edit_team: {
    resourceType: "team",
    action: "team.updated",
    idFromArgs: (a) => str(a.id),
    fetchById: teamFetch,
  },
  delete_team: {
    resourceType: "team",
    action: "team.deleted",
    idFromArgs: (a) => str(a.id),
    fetchById: teamFetch,
  },
  add_team_member: {
    resourceType: "team",
    action: "team.updated",
    idFromArgs: (a) => str(a.team_id),
    fetchById: teamFetch,
  },
  remove_team_member: {
    resourceType: "team",
    action: "team.updated",
    idFromArgs: (a) => str(a.team_id),
    fetchById: teamFetch,
  },
  add_team_external_group: {
    resourceType: "team",
    action: "team.updated",
    idFromArgs: (a) => str(a.team_id),
    fetchById: teamFetch,
  },
  remove_team_external_group: {
    resourceType: "team",
    action: "team.updated",
    idFromArgs: (a) => str(a.team_id),
    fetchById: teamFetch,
  },

  // Skills (name-addressed; snapshots include content + file fingerprints).
  create_skill: {
    resourceType: "skill",
    action: "skill.created",
    lookupIdAfter: createdSkillId,
    fetchById: skillFetch,
  },
  uninstall_mcp_server: {
    resourceType: "mcpServer",
    action: "mcpServer.deleted",
    idFromArgs: (a) => str(a.id),
    fetchById: (id, orgId) => McpServerModel.findByIdForAudit(id, orgId),
  },
  delete_mcp_registry_entry: {
    resourceType: "internalMcpCatalog",
    action: "internalMcpCatalog.deleted",
    idFromArgs: (a) => str(a.id),
    fetchById: (id, orgId) =>
      InternalMcpCatalogModel.findByIdForAudit(id, orgId),
  },
  delete_skill: {
    resourceType: "skill",
    action: "skill.deleted",
    idFromArgs: (a) => str(a.id),
    fetchById: skillFetch,
  },
  update_skill: {
    resourceType: "skill",
    action: "skill.updated",
    lookupIdBefore: (a, ctx) => skillIdByName(a.name, ctx),
    fetchById: skillFetch,
  },
  edit_skill: {
    resourceType: "skill",
    action: "skill.updated",
    lookupIdBefore: (a, ctx) => skillIdByName(a.name, ctx),
    fetchById: skillFetch,
  },

  // Plugins (id-addressed; findByIdForAudit redacts file bytes to digests).
  create_plugin: {
    resourceType: "plugin",
    action: "plugin.created",
    idFromResult: (s) => str(s?.id),
    fetchById: (id, orgId) => PluginModel.findByIdForAudit(id, orgId),
  },
  update_plugin: {
    resourceType: "plugin",
    action: "plugin.updated",
    idFromArgs: (a) => str(a.id),
    fetchById: (id, orgId) => PluginModel.findByIdForAudit(id, orgId),
  },
  edit_plugin: {
    resourceType: "plugin",
    action: "plugin.updated",
    idFromArgs: (a) => str(a.id),
    fetchById: (id, orgId) => PluginModel.findByIdForAudit(id, orgId),
  },
  delete_plugin: {
    resourceType: "plugin",
    action: "plugin.deleted",
    idFromArgs: (a) => str(a.id),
    fetchById: (id, orgId) => PluginModel.findByIdForAudit(id, orgId),
  },

  // Limits.
  create_limit: {
    resourceType: "limit",
    action: "limit.created",
    idFromResult: (s) =>
      str((s?.limit as Record<string, unknown> | undefined)?.id),
    fetchById: (id, orgId) => LimitModel.findByIdForAudit(id, orgId),
  },
  update_limit: {
    resourceType: "limit",
    action: "limit.updated",
    idFromArgs: (a) => str(a.id),
    fetchById: (id, orgId) => LimitModel.findByIdForAudit(id, orgId),
  },
  delete_limit: {
    resourceType: "limit",
    action: "limit.deleted",
    idFromArgs: (a) => str(a.id),
    fetchById: (id, orgId) => LimitModel.findByIdForAudit(id, orgId),
  },

  // Apps.
  scaffold_app: {
    resourceType: "app",
    action: "app.created",
    idFromResult: (s) => str(s?.id),
    fetchById: appFetch,
  },
  edit_app: {
    resourceType: "app",
    action: "app.updated",
    idFromArgs: (a) => str(a.appId),
    fetchById: appFetch,
  },
  restore_app_version: {
    resourceType: "app",
    action: "app.updated",
    idFromArgs: (a) => str(a.appId),
    fetchById: appFetch,
  },
  refine_app: {
    resourceType: "app",
    action: "app.updated",
    idFromArgs: (a) => str(a.appId),
    fetchById: appFetch,
  },
  set_app_tools: {
    resourceType: "app",
    action: "app.updated",
    idFromArgs: (a) => str(a.appId),
    fetchById: appFetch,
  },
  set_app_lock: {
    resourceType: "app",
    action: "app.updated",
    idFromArgs: (a) => str(a.appId),
    fetchById: appFetch,
  },
  set_app_labels: {
    resourceType: "app",
    action: "app.updated",
    idFromArgs: (a) => str(a.appId),
    fetchById: appFetch,
  },
  // Publishing rewrites the app's permission policy, as the permissions route
  // does, and is recorded the same way.
  publish_app: {
    resourceType: "resourcePermissions",
    action: "resourcePermissions.updated",
    idFromArgs: (a) => str(a.appId),
    fetchById: (scope, orgId) =>
      ResourcePermissionPolicyModel.findByIdForAudit(scope, orgId, {
        resource: "app",
      }),
    skipUnchanged: true,
  },
  delete_app: {
    resourceType: "app",
    action: "app.deleted",
    idFromArgs: (a) => str(a.appId),
    fetchById: appFetch,
  },

  // Internal MCP catalog + deployments.
  create_mcp_server: {
    resourceType: "internalMcpCatalog",
    action: "internalMcpCatalog.created",
    idFromResult: (s) => str(s?.id),
    fetchById: catalogFetch,
  },
  edit_mcp_description: {
    resourceType: "internalMcpCatalog",
    action: "internalMcpCatalog.updated",
    idFromArgs: (a) => str(a.id),
    fetchById: catalogFetch,
  },
  edit_mcp_config: {
    resourceType: "internalMcpCatalog",
    action: "internalMcpCatalog.updated",
    idFromArgs: (a) => str(a.id),
    fetchById: catalogFetch,
  },
  deploy_mcp_server: {
    resourceType: "mcpServer",
    action: "mcpServer.created",
    // A repeat call returns the existing personal install.
    recordWhen: (result) => result.structuredContent?.created !== false,
    idFromResult: (s) => str(s?.id ?? s?.serverId),
    fetchById: (id, orgId) => McpServerModel.findByIdForAudit(id, orgId),
  },
  reload_mcp_server_tools: {
    resourceType: "mcpServer",
    action: "mcpServer.updated",
    idFromArgs: (a) => str(a.serverId),
    fetchById: (id, orgId) => McpServerModel.findByIdForAudit(id, orgId),
  },

  // Bulk tool assignment — the org is the resource, same as the HTTP
  // /api/agents/tools/bulk-assign registration.
  bulk_assign_tools_to_agents: {
    resourceType: "agentTool",
    action: "agentTool.bulk_assigned",
    useOrganizationAsResource: true,
    fetchById: assignmentCountFetch,
  },
  bulk_assign_tools_to_mcp_gateways: {
    resourceType: "agentTool",
    action: "agentTool.bulk_assigned",
    useOrganizationAsResource: true,
    fetchById: assignmentCountFetch,
  },
  bulk_remove_tools_from_agents: {
    resourceType: "agentTool",
    action: "agentTool.bulk_removed",
    useOrganizationAsResource: true,
    fetchById: assignmentCountFetch,
  },

  // Knowledge bases and connectors.
  create_knowledge_base: {
    resourceType: "knowledgeBase",
    action: "knowledgeBase.created",
    idFromResult: (s) =>
      str((s?.knowledgeBase as Record<string, unknown> | undefined)?.id),
    fetchById: (id, orgId) => KnowledgeBaseModel.findByIdForAudit(id, orgId),
  },
  update_knowledge_base: {
    resourceType: "knowledgeBase",
    action: "knowledgeBase.updated",
    idFromArgs: (a) => str(a.id),
    fetchById: (id, orgId) => KnowledgeBaseModel.findByIdForAudit(id, orgId),
  },
  delete_knowledge_base: {
    resourceType: "knowledgeBase",
    action: "knowledgeBase.deleted",
    idFromArgs: (a) => str(a.id),
    fetchById: (id, orgId) => KnowledgeBaseModel.findByIdForAudit(id, orgId),
  },
  create_knowledge_connector: {
    resourceType: "connector",
    action: "connector.created",
    idFromResult: (s) =>
      str((s?.knowledgeConnector as Record<string, unknown> | undefined)?.id),
    fetchById: connectorFetch,
  },
  update_knowledge_connector: {
    resourceType: "connector",
    action: "connector.updated",
    idFromArgs: (a) => str(a.id),
    fetchById: connectorFetch,
  },
  delete_knowledge_connector: {
    resourceType: "connector",
    action: "connector.deleted",
    idFromArgs: (a) => str(a.id),
    fetchById: connectorFetch,
  },
  assign_knowledge_connector_to_knowledge_base: {
    resourceType: "connector",
    action: "connector.updated",
    idFromArgs: (a) => str(a.connector_id),
    fetchById: connectorFetch,
  },
  unassign_knowledge_connector_from_knowledge_base: {
    resourceType: "connector",
    action: "connector.updated",
    idFromArgs: (a) => str(a.connector_id),
    fetchById: connectorFetch,
  },
  assign_knowledge_base_to_agent: {
    resourceType: "agent",
    action: "agent.updated",
    idFromArgs: (a) => str(a.agent_id),
    fetchById: agentFetch,
  },
  unassign_knowledge_base_from_agent: {
    resourceType: "agent",
    action: "agent.updated",
    idFromArgs: (a) => str(a.agent_id),
    fetchById: agentFetch,
  },
  assign_knowledge_connector_to_agent: {
    resourceType: "agent",
    action: "agent.updated",
    idFromArgs: (a) => str(a.agent_id),
    fetchById: agentFetch,
  },
  unassign_knowledge_connector_from_agent: {
    resourceType: "agent",
    action: "agent.updated",
    idFromArgs: (a) => str(a.agent_id),
    fetchById: agentFetch,
  },
};
