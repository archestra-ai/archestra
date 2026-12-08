import {
  hasIacManagedLabel,
  type IacManagedLabel,
  type ScopedResource,
} from "@archestra/shared";
import { and, eq, inArray } from "drizzle-orm";
import type { AnyPgColumn, PgTable } from "drizzle-orm/pg-core";
import { mutationCaller } from "@/auth/mutation-caller";
import db, { schema } from "@/database";
import OrganizationModel from "@/models/organization";
import { ApiError } from "@/types";

/**
 * The IaC lock: when an organization names a label (Settings →
 * Auth), objects carrying it can only be changed by service accounts, the
 * identity infrastructure as code (Terraform, Crossplane) signs in with.
 * Everyone else — browser sessions, personal API keys, models calling
 * built-in tools — is refused, so nobody edits by hand what the code owns.
 *
 * Every check passes when the caller is a service account or there is no
 * caller (internal work, see `auth/mutation-caller.ts`), and when the
 * organization has no label set. Only then is anything read.
 */

/**
 * A labelled entity the lock covers: its label junction table, and the owning
 * table the junction joins to for the organization and the message's noun.
 */
interface LockableEntity {
  table: PgTable;
  ownerId: AnyPgColumn;
  keyId: AnyPgColumn;
  valueId: AnyPgColumn;
  owner: PgTable;
  ownerPk: AnyPgColumn;
  ownerOrganizationId: AnyPgColumn;
  /** Distinguishes the owner's kinds in messages: an agent's `agentType`. */
  ownerType: AnyPgColumn;
  /** Singular, lower case, for messages: "agent", "MCP gateway". */
  noun: (type: unknown) => string;
}

const LOCKABLE_ENTITIES = {
  agent: {
    table: schema.agentLabelsTable,
    ownerId: schema.agentLabelsTable.agentId,
    keyId: schema.agentLabelsTable.keyId,
    valueId: schema.agentLabelsTable.valueId,
    owner: schema.agentsTable,
    ownerPk: schema.agentsTable.id,
    ownerOrganizationId: schema.agentsTable.organizationId,
    ownerType: schema.agentsTable.agentType,
    noun: (type) => (type === "mcp_gateway" ? "MCP gateway" : "agent"),
  },
} satisfies Record<string, LockableEntity>;

export type LockableKind = keyof typeof LOCKABLE_ENTITIES;

/** Which lockable entity a resource-permission policy's object is. */
const LOCKABLE_PERMISSION_RESOURCES: Partial<
  Record<ScopedResource, LockableKind>
> = {
  agent: "agent",
  mcpGateway: "agent",
};

const IAC_MANAGED_LOCKED_CODE = "iac_managed_locked";

/**
 * Refuse an interactive caller changing any of `ids` that carries the label:
 * an update, delete, restore, or a change to something the object owns
 * (its tools, subagents, skills, grants...).
 */
export async function assertNotManaged(params: {
  organizationId: string;
  kind: LockableKind;
  ids: readonly string[];
}): Promise<void> {
  if (params.ids.length === 0) return;
  const label = await labelForInteractiveCaller(params.organizationId);
  if (!label) return;
  const managed = await findManaged({ ...params, label });
  if (managed.length > 0) {
    throw lockedError({ kind: params.kind, label, managed });
  }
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
    throw lockedError({ kind: params.kind, label, managed });
  }
  if (hasIacManagedLabel(params.nextLabels, label)) {
    throw refusal(
      `Only a service account can add the label ${label.key}=${label.value}: it marks what is managed as code.`,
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
}): Promise<Array<{ id: string; type: unknown }>> {
  const entity: LockableEntity = LOCKABLE_ENTITIES[params.kind];
  return db
    .select({ id: entity.ownerPk, type: entity.ownerType })
    .from(entity.table)
    .innerJoin(entity.owner, eq(entity.ownerPk, entity.ownerId))
    .innerJoin(
      schema.labelKeysTable,
      eq(schema.labelKeysTable.id, entity.keyId),
    )
    .innerJoin(
      schema.labelValuesTable,
      eq(schema.labelValuesTable.id, entity.valueId),
    )
    .where(
      and(
        inArray(entity.ownerId, [...params.ids]),
        eq(entity.ownerOrganizationId, params.organizationId),
        eq(schema.labelKeysTable.key, params.label.key),
        eq(schema.labelValuesTable.value, params.label.value),
      ),
    ) as Promise<Array<{ id: string; type: unknown }>>;
}

function lockedError(params: {
  kind: LockableKind;
  label: IacManagedLabel;
  managed: ReadonlyArray<{ type: unknown }>;
}): ApiError {
  const { noun } = LOCKABLE_ENTITIES[params.kind];
  const nouns = new Set(params.managed.map((row) => noun(row.type)));
  const name = nouns.size === 1 ? [...nouns][0] : noun(undefined);
  const count = params.managed.length;
  const [subject, object] =
    count === 1
      ? [`This ${name} is`, "it"]
      : [`${count} of these ${name}s are`, "them"];
  return refusal(
    `${subject} managed as code (label ${params.label.key}=${params.label.value}), so only a service account can change ${object}.`,
  );
}

function refusal(message: string): ApiError {
  const error = new ApiError(409, message, IAC_MANAGED_LOCKED_CODE);
  // Every retry is refused the same way; tell SDK clients not to try.
  error.shouldRetry = false;
  return error;
}
