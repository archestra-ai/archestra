import {
  hasIacManagedLabel,
  type IacManagedLabel,
  type ScopedResource,
} from "@archestra/shared";
import { inArray } from "drizzle-orm";
import { mutationCaller } from "@/auth/mutation-caller";
import db, { schema } from "@/database";
import type { EntityLabelModel } from "@/models/entity-label";
import {
  AgentEntityLabelModel,
  AppEntityLabelModel,
  CredentialDefinitionLabelModel,
  EnvironmentLabelModel,
  KbFileLabelModel,
  KnowledgeBaseConnectorLabelModel,
  KnowledgeBaseLabelModel,
  LimitLabelModel,
  LlmProviderApiKeyLabelModel,
  McpCatalogEntityLabelModel,
  modelLabelsFor,
  OauthClientLabelModel,
  OrganizationRoleLabelModel,
  PluginLabelModel,
  ProjectLabelModel,
  ScheduleTriggerLabelModel,
  ServiceAccountLabelModel,
  SkillLabelModel,
  SlackAgentBotLabelModel,
  TeamEntityLabelModel,
  VirtualApiKeyLabelModel,
} from "@/models/entity-labels";
import OrganizationModel from "@/models/organization";
import { ApiError } from "@/types";

/**
 * The IaC lock: when an organization names a label (Settings → Auth), objects
 * carrying it can only be changed by service accounts, the identity
 * infrastructure as code (Terraform, Crossplane) signs in with. Everyone else
 * — browser sessions, personal API keys, models calling built-in tools — is
 * refused, so nobody edits by hand what the code owns.
 *
 * The lock covers configuration only. Using a locked object (chatting with an
 * agent, a proxy call through a key, a connector sync, an app's data, picking
 * a skill) is never checked here. Nor is the trash: a deleted object is out
 * of the code's hands, so a person may restore or purge it (a restored object
 * carries the label again, and with it the lock).
 *
 * Every check passes when the caller is a service account or there is no
 * caller (internal work, see `auth/mutation-caller.ts`), and when the
 * organization has no label set. Only then is anything read.
 */

/** A labelled kind the lock covers. */
interface LockableKindSpec {
  /** Its label model; the lookup skips deleted rows and other organizations. */
  labels: Pick<EntityLabelModel, "findOwnersWithLabel">;
  /** Singular, lower case where it is not a name, for messages. */
  noun: string;
  /** A finer noun per object, when one kind holds several. */
  nounsOf?: (ids: string[]) => Promise<string[]>;
}

const LOCKABLE_KINDS = {
  agent: {
    labels: AgentEntityLabelModel,
    noun: "agent",
    nounsOf: async (ids) => {
      const rows = await db
        .select({ agentType: schema.agentsTable.agentType })
        .from(schema.agentsTable)
        .where(inArray(schema.agentsTable.id, ids));
      return rows.map((row) =>
        row.agentType === "mcp_gateway" ? "MCP gateway" : "agent",
      );
    },
  },
  app: { labels: AppEntityLabelModel, noun: "app" },
  credential: { labels: CredentialDefinitionLabelModel, noun: "credential" },
  environment: { labels: EnvironmentLabelModel, noun: "environment" },
  knowledgeBase: { labels: KnowledgeBaseLabelModel, noun: "knowledge base" },
  knowledgeConnector: {
    labels: KnowledgeBaseConnectorLabelModel,
    noun: "connector",
  },
  knowledgeFile: { labels: KbFileLabelModel, noun: "file" },
  limit: { labels: LimitLabelModel, noun: "limit" },
  llmProviderApiKey: {
    labels: LlmProviderApiKeyLabelModel,
    noun: "provider key",
  },
  llmVirtualKey: { labels: VirtualApiKeyLabelModel, noun: "virtual key" },
  mcpCatalog: { labels: McpCatalogEntityLabelModel, noun: "MCP server" },
  // The model catalog is deployment-wide, so its labels are too.
  model: {
    // Models are shared by the deployment; the label is the organization's.
    labels: {
      findOwnersWithLabel: (params) =>
        modelLabelsFor(params.organizationId).findOwnersWithLabel(params),
    },
    noun: "model",
  },
  oauthClient: { labels: OauthClientLabelModel, noun: "OAuth client" },
  plugin: { labels: PluginLabelModel, noun: "plugin" },
  project: { labels: ProjectLabelModel, noun: "project" },
  role: { labels: OrganizationRoleLabelModel, noun: "role" },
  schedule: { labels: ScheduleTriggerLabelModel, noun: "schedule" },
  serviceAccount: {
    labels: ServiceAccountLabelModel,
    noun: "service account",
  },
  skill: { labels: SkillLabelModel, noun: "skill" },
  // Keyed by the agent the bot belongs to (it has no row of its own).
  slackAgentBot: { labels: SlackAgentBotLabelModel, noun: "Slack bot" },
  team: { labels: TeamEntityLabelModel, noun: "team" },
} satisfies Record<string, LockableKindSpec>;

export type LockableKind = keyof typeof LOCKABLE_KINDS;

/** Which lockable kind a resource-permission policy's object is. */
const LOCKABLE_PERMISSION_RESOURCES: Partial<
  Record<ScopedResource, LockableKind>
> = {
  agent: "agent",
  mcpGateway: "agent",
  app: "app",
  credential: "credential",
  environment: "environment",
  knowledgeBase: "knowledgeBase",
  knowledgeConnector: "knowledgeConnector",
  knowledgeFile: "knowledgeFile",
  llmProviderApiKey: "llmProviderApiKey",
  llmVirtualKey: "llmVirtualKey",
  mcpRegistry: "mcpCatalog",
  llmModel: "model",
  oauthClient: "oauthClient",
  plugin: "plugin",
  project: "project",
  serviceAccount: "serviceAccount",
  skill: "skill",
  team: "team",
};

const IAC_MANAGED_LOCKED_CODE = "iac_managed_locked";

/**
 * Refuse an interactive caller changing any of `ids` that carries the label:
 * an update, delete, or a change to something the object owns (its tools,
 * members, keys, grants...). `refusedBecause` words the refusal when `ids`
 * are not the objects the caller named (a primary key a promotion demotes).
 */
export async function assertNotManaged(params: {
  organizationId: string;
  kind: LockableKind;
  ids: readonly string[];
  refusedBecause?: (label: string) => string;
}): Promise<void> {
  if (params.ids.length === 0) return;
  const label = await labelForInteractiveCaller(params.organizationId);
  if (!label) return;
  const managed = await findManaged({ ...params, label });
  if (managed.length === 0) return;
  throw params.refusedBecause
    ? refusal(params.refusedBecause(formatLabel(label)))
    : await lockedError({ kind: params.kind, label, managed });
}

/**
 * Refuse an interactive caller adding or removing the label. `currentIds` are
 * the objects whose labels are being replaced (empty for a create);
 * `nextLabels` undefined means the labels are left as they are.
 */
export async function assertLabelsWritable(params: {
  organizationId: string;
  kind: LockableKind;
  currentIds: readonly string[];
  nextLabels: ReadonlyArray<{ key: string; value: string }> | undefined;
}): Promise<void> {
  if (params.nextLabels === undefined) return;
  const label = await labelForInteractiveCaller(params.organizationId);
  if (!label) return;
  const managed =
    params.currentIds.length > 0
      ? await findManaged({
          organizationId: params.organizationId,
          kind: params.kind,
          ids: params.currentIds,
          label,
        })
      : [];
  if (managed.length > 0) {
    throw await lockedError({ kind: params.kind, label, managed });
  }
  if (hasIacManagedLabel(params.nextLabels, label)) {
    throw refusal(
      `Only a service account can add the label ${formatLabel(label)}, which marks what is managed as code.`,
    );
  }
}

/**
 * Refuse an interactive caller changing who can reach a managed object: its
 * grants are part of the configuration the code owns. Organization-wide
 * policies (`*`) name no object and are not affected.
 */
export async function assertPermissionPolicyWritable(params: {
  organizationId: string;
  resource: ScopedResource;
  scope: string;
}): Promise<void> {
  const kind = LOCKABLE_PERMISSION_RESOURCES[params.resource];
  if (!kind || params.scope === "*") return;
  await assertNotManaged({
    organizationId: params.organizationId,
    kind,
    ids: [params.scope],
  });
}

/**
 * The objects among `ids` an interactive caller may not change, for a batch
 * that leaves them out instead of refusing (empty for a service account, for
 * internal work, and when the organization names no label).
 */
export async function findManagedForCaller(params: {
  organizationId: string;
  kind: LockableKind;
  ids: readonly string[];
}): Promise<string[]> {
  if (params.ids.length === 0) return [];
  const label = await labelForInteractiveCaller(params.organizationId);
  if (!label) return [];
  return findManaged({ ...params, label });
}

/**
 * The labels a copy gets. Anyone may copy a managed object, but no code
 * declared the copy, so it drops the label whoever made it.
 */
export async function labelsForCopy<T extends { key: string; value: string }>(
  organizationId: string,
  labels: T[],
): Promise<T[]> {
  const label = await OrganizationModel.getIacManagedLabel(organizationId);
  if (!label) return labels;
  return labels.filter((entry) => !hasIacManagedLabel([entry], label));
}

// === Internal helpers

async function labelForInteractiveCaller(
  organizationId: string,
): Promise<IacManagedLabel | null> {
  if (mutationCaller.current() !== "interactive") return null;
  return OrganizationModel.getIacManagedLabel(organizationId);
}

/** The objects among `ids`, in the organization, that carry the label. */
async function findManaged(params: {
  organizationId: string;
  kind: LockableKind;
  ids: readonly string[];
  label: IacManagedLabel;
}): Promise<string[]> {
  const spec: LockableKindSpec = LOCKABLE_KINDS[params.kind];
  return spec.labels.findOwnersWithLabel({
    organizationId: params.organizationId,
    ownerIds: params.ids,
    key: params.label.key,
    value: params.label.value,
  });
}

async function lockedError(params: {
  kind: LockableKind;
  label: IacManagedLabel;
  managed: string[];
}): Promise<ApiError> {
  const spec: LockableKindSpec = LOCKABLE_KINDS[params.kind];
  const nouns = new Set(
    spec.nounsOf ? await spec.nounsOf(params.managed) : [spec.noun],
  );
  const name = nouns.size === 1 ? [...nouns][0] : spec.noun;
  const count = params.managed.length;
  const [subject, object] =
    count === 1
      ? [`This ${name} is`, "it"]
      : [`${count} of these ${name}s are`, "them"];
  return refusal(
    `${subject} managed as code (label ${formatLabel(params.label)}), so only a service account can change ${object}.`,
  );
}

function formatLabel(label: IacManagedLabel): string {
  return `${label.key}:${label.value}`;
}

function refusal(message: string): ApiError {
  const error = new ApiError(409, message, IAC_MANAGED_LOCKED_CODE);
  // Every retry is refused the same way; tell SDK clients not to try.
  error.shouldRetry = false;
  return error;
}
