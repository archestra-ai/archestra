import {
  type ResourcePermissionGrant,
  ResourcePermissionGrantSchema,
} from "@archestra/shared";
import { z } from "zod";
import {
  assertLabelsWritable,
  assertNotManaged,
} from "@/auth/iac-managed-lock";
import { userHasPermission } from "@/auth/utils";
import {
  CredentialDefinitionLabelModel,
  RuntimeCredentialConnectionModel,
  RuntimeCredentialDefinitionModel,
} from "@/models";
import type { ResourceAccessFilter } from "@/models/resource-permission-subject";
import { openappaBatteriesService } from "@/openappa/batteries";
import {
  InvalidSshKeyError,
  parseSshPrivateKey,
} from "@/services/agent-runtime/ssh-key";
import { CredentialAccess } from "@/services/credential-access";
import { githubUserConnectionManager } from "@/services/github-user-connection";
import { ResourcePermissions } from "@/services/resource-permissions";
import type {
  InsertRuntimeCredentialDefinition,
  RuntimeCredentialConnection,
  RuntimeCredentialConnectionScope,
  RuntimeCredentialDefinitionView,
  UpdateRuntimeCredentialDefinition,
} from "@/types";
import { ApiError, InsertRuntimeCredentialDefinitionSchema } from "@/types";

export async function listRuntimeCredentialDefinitions(params: {
  organizationId: string;
  userId: string;
  /** The list's `access`, `sharedWith`, and `owner` filters. */
  access?: ResourceAccessFilter;
}): Promise<RuntimeCredentialDefinitionView[]> {
  const [all, configured] = await Promise.all([
    RuntimeCredentialDefinitionModel.list(params.organizationId, params.access),
    RuntimeCredentialConnectionModel.listConfigured(params),
  ]);
  const custom = await CredentialAccess.filterReadable({
    ...params,
    items: all,
  });
  const labels = await CredentialDefinitionLabelModel.getLabelsForMany(
    custom.map(({ id }) => id),
  );
  const personal = new Set(
    configured
      .filter(({ scope }) => scope === "personal")
      .map(({ credentialId }) => credentialId),
  );
  const organization = new Set(
    configured
      .filter(({ scope }) => scope === "organization")
      .map(({ credentialId }) => credentialId),
  );
  return [
    ...custom.map((definition) => ({
      id: definition.id,
      kind: definition.kind,
      githubUrl: definition.githubUrl,
      gitlabUrl: definition.gitlabUrl,
      allowedHosts: definition.allowedHosts,
      appId: definition.appId,
      installationId: definition.installationId,
      githubClientId: definition.githubClientId,
      githubAppCredentialKey: definition.githubAppCredentialKey,
      key: definition.key,
      name: definition.name,
      description: definition.description,
      icon: definition.icon,
      builtIn: false,
      allowPersonal: definition.allowPersonal,
      allowOrganization: definition.allowOrganization,
      labels: labels.get(definition.id) ?? [],
    })),
  ]
    .map((definition) => ({
      ...definition,
      personalConfigured: personal.has(definition.key),
      organizationConfigured: organization.has(definition.key),
    }))
    .sort(
      (left, right) =>
        Number(right.builtIn) - Number(left.builtIn) ||
        left.name.localeCompare(right.name),
    );
}

export async function createRuntimeCredentialDefinition(params: {
  organizationId: string;
  userId: string;
  definition: InsertRuntimeCredentialDefinition;
  /** Who else may reach it from the start; its creator always may. */
  initialGrants?: ResourcePermissionGrant[];
}) {
  const { labels, ...definition } = params.definition;
  if (definition.key === "claude-code") {
    throw new ApiError(
      400,
      "Claude Code accounts connect through native sign-in on the Agent.",
    );
  }
  assertProviderConfiguration(definition);
  await assertGitHubAppReference(params.organizationId, definition);
  assertExactlyOneScopeAllowed({
    allowPersonal: definition.allowPersonal ?? true,
    allowOrganization: definition.allowOrganization ?? false,
  });
  await assertLabelsWritable({
    organizationId: params.organizationId,
    kind: "credential",
    currentIds: [],
    nextLabels: labels,
  });
  if (
    await findRuntimeCredentialDefinition({
      organizationId: params.organizationId,
      key: definition.key,
    })
  ) {
    throw new ApiError(409, "A credential with this name already exists");
  }
  if (params.initialGrants?.length)
    await ResourcePermissions.validateInitialGrants({
      organizationId: params.organizationId,
      userId: params.userId,
      resource: "credential",
      grants: params.initialGrants,
      target: {
        id: crypto.randomUUID(),
        name: definition.name,
        authorId: params.userId,
      },
    });
  const created = await RuntimeCredentialDefinitionModel.create({
    organizationId: params.organizationId,
    createdBy: params.userId,
    definition,
    initialPermissionGrants:
      params.initialGrants ??
      (await ResourcePermissions.defaultCredentialGrants({
        ...params,
        allowOrganization: definition.allowOrganization ?? false,
      })),
    // With the row, so it never exists without its IaC lock label.
    onCreated: async (row, tx) => {
      if (labels?.length)
        await CredentialDefinitionLabelModel.syncLabels(row.id, labels, tx);
    },
  });
  return {
    ...created,
    labels: await CredentialDefinitionLabelModel.getLabelsFor(created.id),
  };
}

export async function getRuntimeCredentialUsage(params: {
  organizationId: string;
  key: string;
}) {
  await requireRuntimeCredentialDefinition({
    organizationId: params.organizationId,
    credentialId: params.key,
  });
  return {
    agents: await RuntimeCredentialDefinitionModel.listAgentsUsing(params),
    resources: [
      ...(await RuntimeCredentialDefinitionModel.listOtherUsage(params)),
      ...(await copilotUsage(params)),
    ],
  };
}

export async function updateRuntimeCredentialDefinition(params: {
  organizationId: string;
  key: string;
  definition: UpdateRuntimeCredentialDefinition;
}) {
  const { labels, ...fields } = params.definition;
  const current = await RuntimeCredentialDefinitionModel.find(params);
  if (!current) throw new ApiError(404, "Credential not found");
  await assertNotManaged({
    organizationId: params.organizationId,
    kind: "credential",
    ids: [current.id],
  });
  await assertLabelsWritable({
    organizationId: params.organizationId,
    kind: "credential",
    currentIds: [current.id],
    nextLabels: labels,
  });
  assertProviderConfiguration({ ...current, ...fields });
  await assertGitHubAppReference(params.organizationId, {
    ...current,
    ...fields,
  });
  const updated = await RuntimeCredentialDefinitionModel.update({
    organizationId: params.organizationId,
    key: params.key,
    definition: fields,
  });
  if (!updated) throw new ApiError(404, "Credential not found");
  if (labels !== undefined)
    await CredentialDefinitionLabelModel.syncLabels(updated.id, labels);
  // Which GitHub a definition answers for decides who the member roster knows.
  if (
    updated.githubUrl !== current.githubUrl ||
    updated.githubAppCredentialKey !== current.githubAppCredentialKey
  )
    await openappaBatteriesService.recompileOrganizations([
      params.organizationId,
    ]);
  return {
    ...updated,
    labels: await CredentialDefinitionLabelModel.getLabelsFor(updated.id),
  };
}

export async function deleteRuntimeCredentialDefinition(params: {
  organizationId: string;
  key: string;
}) {
  const current = await RuntimeCredentialDefinitionModel.find(params);
  if (current)
    await assertNotManaged({
      organizationId: params.organizationId,
      kind: "credential",
      ids: [current.id],
    });
  if (
    (await RuntimeCredentialDefinitionModel.hasGitHubUserDefinitions(params)) ||
    (await RuntimeCredentialDefinitionModel.isUsedByAgent(params)) ||
    (await RuntimeCredentialDefinitionModel.listOtherUsage(params)).length >
      0 ||
    (await copilotUsage(params)).length > 0
  ) {
    throw new ApiError(
      409,
      "Remove this credential from its resources before deleting it",
    );
  }
  const deleted = await RuntimeCredentialDefinitionModel.delete(params);
  if (!deleted) throw new ApiError(404, "Credential not found");
  await RuntimeCredentialConnectionModel.deleteForDefinition({
    organizationId: params.organizationId,
    credentialId: params.key,
  });
  // A battery install bound to this definition just lost its activation.
  await openappaBatteriesService.recompileOrganizations([
    params.organizationId,
  ]);
  return deleted;
}

export async function setRuntimeCredentialConnection(params: {
  organizationId: string;
  userId: string;
  credentialId: string;
  scope: RuntimeCredentialConnectionScope;
  value: string;
}): Promise<RuntimeCredentialConnection> {
  const definition = await requireRuntimeCredentialDefinition(params);
  assertScopeAllowed({ definition, scope: params.scope });
  if (definition.kind === "github_app_user")
    throw new ApiError(400, "Use Connect GitHub to authorize your account");
  if (definition.kind === "ssh_key") assertSshPrivateKey(params.value);
  const connection = await RuntimeCredentialConnectionModel.upsert({
    organizationId: params.organizationId,
    userId: params.scope === "personal" ? params.userId : null,
    credentialId: params.credentialId,
    scope: params.scope,
    value: params.value,
  });
  // A battery install bound to this credential activates on its organization value.
  if (params.scope === "organization")
    await openappaBatteriesService.recompileOrganizations([
      params.organizationId,
    ]);
  return connection;
}

export async function deleteRuntimeCredentialConnection(params: {
  organizationId: string;
  userId: string;
  credentialId: string;
  scope: RuntimeCredentialConnectionScope;
}): Promise<boolean> {
  const definition = await requireRuntimeCredentialDefinition(params);
  if (definition.kind === "github_app_user") {
    assertScopeAllowed({ definition, scope: params.scope });
    const disconnected = await githubUserConnectionManager.disconnect(params);
    // The account left the organization's member roster.
    if (disconnected)
      await openappaBatteriesService.recompileOrganizations([
        params.organizationId,
      ]);
    return disconnected;
  }
  const deleted = await RuntimeCredentialConnectionModel.delete({
    organizationId: params.organizationId,
    userId: params.scope === "personal" ? params.userId : null,
    credentialId: params.credentialId,
    scope: params.scope,
  });
  if (deleted && params.scope === "organization")
    await openappaBatteriesService.recompileOrganizations([
      params.organizationId,
    ]);
  return deleted;
}

export async function getRuntimeCredentialConnectionAuditSnapshot(params: {
  organizationId: string;
  credentialId: string;
  scope: RuntimeCredentialConnectionScope;
  userId?: string;
}): Promise<Record<string, unknown> | null> {
  return RuntimeCredentialConnectionModel.findForAudit({
    ...params,
    userId: params.userId ?? null,
  });
}

/** Refuse a value an SSH key credential cannot use, saying why. */
export function assertSshPrivateKey(value: string): void {
  try {
    parseSshPrivateKey(value);
  } catch (error) {
    if (error instanceof InvalidSshKeyError)
      throw new ApiError(400, error.message);
    throw error;
  }
}

async function requireRuntimeCredentialDefinition(params: {
  organizationId: string;
  credentialId: string;
}): Promise<Definition> {
  const definition = await findRuntimeCredentialDefinition({
    organizationId: params.organizationId,
    key: params.credentialId,
  });
  if (!definition) {
    throw new ApiError(
      400,
      `Credential connection “${params.credentialId}” is not available`,
    );
  }
  return definition;
}

// ===================== Internals =====================

type Definition = {
  kind: string;
  key: string;
  name: string;
  description: string;
  icon: string | null;
  builtIn: boolean;
  allowPersonal: boolean;
  allowOrganization: boolean;
};

async function findRuntimeCredentialDefinition(params: {
  organizationId: string;
  key: string;
}): Promise<Definition | null> {
  const custom = await RuntimeCredentialDefinitionModel.find(params);
  return custom ? { ...custom, builtIn: false } : null;
}

function assertExactlyOneScopeAllowed(definition: {
  allowPersonal: boolean;
  allowOrganization: boolean;
}): void {
  if (definition.allowPersonal === definition.allowOrganization) {
    throw new ApiError(
      400,
      "Choose either personal connections or organization connections",
    );
  }
}

function assertScopeAllowed(params: {
  definition: Definition;
  scope: RuntimeCredentialConnectionScope;
}): void {
  const allowed =
    params.scope === "personal"
      ? params.definition.allowPersonal
      : params.definition.allowOrganization;
  if (!allowed) {
    throw new ApiError(
      400,
      `${params.definition.name} does not allow ${params.scope} connections`,
    );
  }
}

function assertProviderConfiguration(definition: {
  kind?: string;
  allowPersonal?: boolean;
  allowOrganization?: boolean;
  githubUrl?: string | null;
  appId?: string | null;
  installationId?: string | null;
  githubAppCredentialKey?: string | null;
  allowedHosts?: string[];
}): void {
  if (definition.kind === "ssh_key") {
    if (definition.allowedHosts?.length)
      throw new ApiError(
        400,
        "SSH keys take no allowed hosts: they only sign in to SSH servers, and never leave the sidecar",
      );
    return;
  }
  if (definition.kind === "github_app_user") {
    if (
      !definition.allowPersonal ||
      definition.allowOrganization ||
      !definition.githubAppCredentialKey
    )
      throw new ApiError(
        400,
        "GitHub user credentials require personal ownership and an organization GitHub App",
      );
    return;
  }
  if (definition.kind !== "github_app") return;
  if (definition.allowPersonal || !definition.allowOrganization)
    throw new ApiError(400, "GitHub Apps must be provided by the organization");
  if (!definition.appId?.trim() || !definition.installationId?.trim())
    throw new ApiError(
      400,
      "GitHub App credentials require an app ID and installation ID",
    );
  try {
    const url = new URL(definition.githubUrl ?? "");
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password
    )
      throw new Error();
  } catch {
    throw new ApiError(
      400,
      "GitHub API URL must use HTTP or HTTPS without embedded credentials",
    );
  }
}

async function assertGitHubAppReference(
  organizationId: string,
  definition: { kind?: string; githubAppCredentialKey?: string | null },
) {
  if (definition.kind !== "github_app_user") return;
  const app = await RuntimeCredentialDefinitionModel.find({
    organizationId,
    key: definition.githubAppCredentialKey ?? "",
  });
  if (
    app?.kind !== "github_app" ||
    !app.allowOrganization ||
    !app.githubClientId
  )
    throw new ApiError(
      400,
      "Select an organization GitHub App with an OAuth client ID",
    );
}

/**
 * GitHub Copilot enterprise plans that reference this GitHub App credential.
 * They stop working without it, so they block deleting it like other uses.
 */
async function copilotUsage(params: { organizationId: string; key: string }) {
  const definition = await RuntimeCredentialDefinitionModel.find(params);
  if (definition?.kind !== "github_app") return [];
  // Loaded lazily: the Copilot setup itself saves credentials through here.
  const { copilotKeysUsingCredential } =
    await import("@/services/github-copilot-app-setup");
  return (
    await copilotKeysUsingCredential({
      organizationId: params.organizationId,
      credentialId: definition.id,
    })
  ).map((key) => ({ ...key, kind: "copilot" as const }));
}

// === Credentials as a caller adds and reads them ===

export const CreateRuntimeCredentialBodySchema =
  InsertRuntimeCredentialDefinitionSchema.extend({
    initialGrants: z.array(ResourcePermissionGrantSchema).max(200).optional(),
  });

/**
 * A credential definition the caller adds. One just for them is
 * self-service; organization and shared ones need credential:create.
 */
export async function createRuntimeCredentialForCaller(params: {
  organizationId: string;
  userId: string;
  body: z.infer<typeof CreateRuntimeCredentialBodySchema>;
}) {
  const { organizationId, userId } = params;
  const { initialGrants, ...definitionInput } = params.body;
  // A credential just for you is self-service: each person connects
  // their own value, and only its author can reach it. Organization
  // credentials and shared ones need the create permission.
  const canCreateShared = await userHasPermission(
    userId,
    organizationId,
    "credential",
    "create",
  );
  if (!canCreateShared) {
    // Both flags must be sent, so a schema default never decides who
    // can reach the credential.
    const personalOnly =
      definitionInput.allowPersonal === true &&
      definitionInput.allowOrganization === false &&
      !initialGrants?.length;
    if (!personalOnly)
      throw new ApiError(
        403,
        "Adding organization or shared credentials needs the credential:create permission.",
      );
  }
  return createRuntimeCredentialDefinition({
    organizationId,
    userId,
    definition: definitionInput,
    initialGrants: canCreateShared ? initialGrants : [],
  });
}

/** One credential definition the caller may read, with what uses it. */
export async function getRuntimeCredential(params: {
  organizationId: string;
  userId: string;
  key: string;
}) {
  await CredentialAccess.requireByKey({ ...params, action: "read" });
  const definition = (
    await listRuntimeCredentialDefinitions({
      organizationId: params.organizationId,
      userId: params.userId,
    })
  ).find((item) => item.key === params.key);
  if (!definition) throw new ApiError(404, "Credential not found");
  return {
    definition,
    usage: await getRuntimeCredentialUsage({
      organizationId: params.organizationId,
      key: params.key,
    }),
  };
}

// === Secrets a person enters in chat ===

/**
 * The personal secret credential a chat secret request stores its value
 * under: the caller's existing one at `key`, or a new one just for them,
 * created as `create_runtime_credential` would for a personal credential.
 * A key that names another kind of credential, or one that takes an
 * organization value (set only in Settings), is refused.
 */
export async function declarePersonalSecretCredential(params: {
  organizationId: string;
  userId: string;
  key: string;
  name: string;
  description: string;
  allowedHosts?: string[];
}): Promise<{ key: string; name: string; created: boolean }> {
  const { organizationId, userId, key } = params;
  const existing = await findRuntimeCredentialDefinition({
    organizationId,
    key,
  });
  if (existing) {
    if (existing.kind !== "secret")
      throw new ApiError(
        400,
        `The credential “${key}” is not a secret credential. Choose another key.`,
      );
    if (!existing.allowPersonal)
      throw new ApiError(
        400,
        `The credential “${key}” takes an organization value, which is set in Settings → Credentials. Choose another key.`,
      );
    await CredentialAccess.requirePersonalConnect({
      organizationId,
      userId,
      key,
    });
    return { key: existing.key, name: existing.name, created: false };
  }
  const created = await createRuntimeCredentialForCaller({
    organizationId,
    userId,
    body: CreateRuntimeCredentialBodySchema.parse({
      key,
      name: params.name,
      kind: "secret",
      description: params.description,
      allowPersonal: true,
      allowOrganization: false,
      ...(params.allowedHosts?.length
        ? { allowedHosts: params.allowedHosts }
        : {}),
    }),
  });
  return { key: created.key, name: created.name, created: true };
}

/**
 * Removes the credential a chat secret request declared when the dialog ended
 * without a value, so a cancelled or unanswered request leaves nothing behind.
 * Keeps it once the caller has a value stored at `key`, or when it can no
 * longer be deleted (managed, or already in use): those are not empty
 * leftovers. Returns whether it was removed.
 */
export async function discardUnusedPersonalSecretCredential(params: {
  organizationId: string;
  userId: string;
  key: string;
}): Promise<boolean> {
  if (await hasPersonalRuntimeCredentialConnection(params)) return false;
  try {
    await deleteRuntimeCredentialDefinition({
      organizationId: params.organizationId,
      key: params.key,
    });
    return true;
  } catch (error) {
    if (error instanceof ApiError) return false;
    throw error;
  }
}

/** Whether the caller has their own value stored for the credential at `key`. */
export async function hasPersonalRuntimeCredentialConnection(params: {
  organizationId: string;
  userId: string;
  key: string;
}): Promise<boolean> {
  const configured = await RuntimeCredentialConnectionModel.listConfigured({
    organizationId: params.organizationId,
    userId: params.userId,
  });
  return configured.some(
    ({ credentialId, scope }) =>
      scope === "personal" && credentialId === params.key,
  );
}
