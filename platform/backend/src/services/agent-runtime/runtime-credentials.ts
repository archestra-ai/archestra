import {
  checkNameOnSave,
  deriveResourceIdentifier,
  RESOURCE_NAME_RULES,
  type ResourcePermissionGrant,
  ResourcePermissionGrantSchema,
  resourceNameSchema,
} from "@archestra/shared";
import { z } from "zod";
import { userHasPermission } from "@/auth/utils";
import {
  RuntimeCredentialConnectionModel,
  RuntimeCredentialDefinitionModel,
} from "@/models";
import {
  type NameClaim,
  nameClaimAfterCheck,
} from "@/models/_shared/name-claim";
import type { ResourceAccessFilter } from "@/models/resource-permission-subject";
import { openappaBatteriesService } from "@/openappa/batteries";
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
import { ApiError, CreateRuntimeCredentialDefinitionBodySchema } from "@/types";
import {
  isResourceNameClaimViolation,
  saveWithNameCheck,
  violatesAny,
} from "@/utils/name-conflict";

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

/**
 * A credential's name is what people pick it by, so a name a person types is
 * unique in the organization as it reads: case and spacing do not tell two
 * names apart. The storage key plays no part in this. A credential saved
 * before this rule keeps its name until it is renamed (`editingKey`).
 *
 * Setup flows that name a credential after an external app do not call this:
 * they may create the same app's credential again.
 */
async function assertRuntimeCredentialNameIsFree(params: {
  organizationId: string;
  name: string;
  /** The key of the credential being renamed. */
  editingKey?: string;
}): Promise<NameClaim> {
  const definitions = await RuntimeCredentialDefinitionModel.list(
    params.organizationId,
  );
  const check = checkNameOnSave({
    rows: definitions,
    name: params.name,
    editingId: definitions.find(({ key }) => key === params.editingKey)?.id,
  });
  if (check.conflict) throw credentialNameTaken(params.name.trim());
  return nameClaimAfterCheck(check);
}

/**
 * The storage key for a credential created without one. Resources refer to a
 * credential by this key, so it is ASCII and never changes; two names that
 * reduce to one key (`Deploy key` and `Deploy key!`) get different keys, and
 * a name without Latin letters or digits gets `credential-credential`.
 */
async function deriveRuntimeCredentialKey(params: {
  organizationId: string;
  name: string;
}): Promise<string> {
  return deriveResourceIdentifier({
    name: params.name,
    separator: "-",
    fallback: "credential",
    prefix: "credential-",
    maxLength: CREDENTIAL_KEY_MAX_LENGTH,
    isTaken: async (key) =>
      (await RuntimeCredentialDefinitionModel.find({
        organizationId: params.organizationId,
        key,
      })) !== null,
  });
}

const CREDENTIAL_KEY_MAX_LENGTH = 128;
const MAX_CREDENTIAL_CREATE_ATTEMPTS = 16;

export async function createRuntimeCredentialDefinition(params: {
  organizationId: string;
  userId: string;
  definition: InsertRuntimeCredentialDefinition;
  /** Who else may reach it from the start; its creator always may. */
  initialGrants?: ResourcePermissionGrant[];
  /**
   * What {@link assertRuntimeCredentialNameIsFree} returned, for a name a
   * person typed: the credential then holds its name against another save
   * made at the same moment. Setup flows pass none and may repeat a name.
   */
  nameClaim?: NameClaim;
  /**
   * Set when `definition.key` was derived from the name
   * ({@link deriveRuntimeCredentialKey}) and not typed. Two saves made at the
   * same moment derive the same key. The one that finds it taken is then
   * answered for its name: refused when the name is held, saved under the
   * next free key when only the key was.
   */
  deriveKey?: () => Promise<string>;
}) {
  if (params.definition.key === "claude-code") {
    throw new ApiError(
      400,
      "Claude Code accounts connect through native sign-in on the Agent.",
    );
  }
  assertProviderConfiguration(params.definition);
  await assertGitHubAppReference(params.organizationId, params.definition);
  assertExactlyOneScopeAllowed({
    allowPersonal: params.definition.allowPersonal ?? true,
    allowOrganization: params.definition.allowOrganization ?? false,
  });
  if (params.initialGrants?.length)
    await ResourcePermissions.validateInitialGrants({
      organizationId: params.organizationId,
      userId: params.userId,
      resource: "credential",
      grants: params.initialGrants,
      target: {
        id: crypto.randomUUID(),
        name: params.definition.name,
        authorId: params.userId,
      },
    });
  const initialPermissionGrants =
    params.initialGrants ??
    (await ResourcePermissions.defaultCredentialGrants(params));
  const baseDefinition = params.definition;
  let { key } = baseDefinition;
  const { deriveKey } = params;
  const create = async (nameClaim: NameClaim | undefined) => {
    const currentKey = key;
    if (
      await findRuntimeCredentialDefinition({
        organizationId: params.organizationId,
        key: currentKey,
      })
    ) {
      throw new CredentialKeyTakenError(currentKey);
    }
    return RuntimeCredentialDefinitionModel.create({
      organizationId: params.organizationId,
      createdBy: params.userId,
      definition:
        currentKey === baseDefinition.key
          ? baseDefinition
          : { ...baseDefinition, key: currentKey },
      initialPermissionGrants,
      nameClaim,
    }).catch((error) => {
      // Another save stored the key after the lookup above.
      if (isCredentialKeyViolation(error)) {
        throw new CredentialKeyTakenError(currentKey);
      }
      throw error;
    });
  };
  if (!params.nameClaim) return create(undefined);
  let claim = params.nameClaim;
  for (let attempt = 1; ; attempt++) {
    try {
      return await create(claim);
    } catch (error) {
      if (
        !isCredentialNameViolation(error) &&
        !(error instanceof CredentialKeyTakenError && deriveKey)
      )
        throw error;
      claim = await assertRuntimeCredentialNameIsFree({
        organizationId: params.organizationId,
        name: baseDefinition.name,
      });
      if (attempt === MAX_CREDENTIAL_CREATE_ATTEMPTS)
        throw new ApiError(
          409,
          "Several credentials were saved at the same time. Try saving this credential again.",
        );
      if (deriveKey) key = await deriveKey();
    }
  }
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
  const current = await RuntimeCredentialDefinitionModel.find(params);
  if (!current) throw new ApiError(404, "Credential not found");
  // The name rules apply to a name that changes. One stored before them (a
  // duplicate, or longer than the limit) is saved back as it is.
  let checkName: (() => Promise<NameClaim>) | undefined;
  if (
    params.definition.name !== undefined &&
    params.definition.name !== current.name
  ) {
    const name = resourceNameSchema(RESOURCE_NAME_RULES.credential).safeParse(
      params.definition.name,
    );
    if (!name.success) {
      throw new ApiError(
        400,
        name.error.issues[0]?.message ?? "Name is not valid",
      );
    }
    checkName = () =>
      assertRuntimeCredentialNameIsFree({
        organizationId: params.organizationId,
        name: name.data,
        editingKey: params.key,
      });
    params = {
      ...params,
      definition: { ...params.definition, name: name.data },
    };
  }
  if (params.definition.name === current.name) {
    params = {
      ...params,
      definition: { ...params.definition, name: undefined },
    };
  }
  const nameClaim = await checkName?.();
  assertProviderConfiguration({ ...current, ...params.definition });
  await assertGitHubAppReference(params.organizationId, {
    ...current,
    ...params.definition,
  });
  const updated = await saveWithNameCheck({
    checked: nameClaim,
    recheck: async () => checkName?.(),
    write: (nameClaim) =>
      RuntimeCredentialDefinitionModel.update({ ...params, nameClaim }),
    isNameViolation: isCredentialNameViolation,
    taken: () => credentialNameTaken(params.definition.name ?? current.name),
  });
  if (!updated) throw new ApiError(404, "Credential not found");
  // Which GitHub a definition answers for decides who the member roster knows.
  if (
    updated.githubUrl !== current.githubUrl ||
    updated.githubAppCredentialKey !== current.githubAppCredentialKey
  )
    await openappaBatteriesService.recompileOrganizations([
      params.organizationId,
    ]);
  return updated;
}

export async function deleteRuntimeCredentialDefinition(params: {
  organizationId: string;
  key: string;
}) {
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
}): void {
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

/** The answer of the name check, also given when a save loses a race for a name. */
function credentialNameTaken(name: string): ApiError {
  return new ApiError(409, `A credential named "${name}" already exists`);
}

/** A save that lost a race for a credential name at the database. */
const isCredentialNameViolation = isResourceNameClaimViolation;

/** A create whose storage key another credential of the organization has. */
class CredentialKeyTakenError extends ApiError {
  constructor(key: string) {
    super(409, `A credential with the key "${key}" already exists`);
  }
}

const isCredentialKeyViolation = violatesAny(
  "credential_definitions_org_key_uidx",
);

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
  CreateRuntimeCredentialDefinitionBodySchema.extend({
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
  const nameClaim = await assertRuntimeCredentialNameIsFree({
    organizationId,
    name: definitionInput.name,
  });
  const deriveKey = () =>
    deriveRuntimeCredentialKey({ organizationId, name: definitionInput.name });
  return createRuntimeCredentialDefinition({
    organizationId,
    userId,
    definition: {
      ...definitionInput,
      key: definitionInput.key ?? (await deriveKey()),
    },
    initialGrants: canCreateShared ? initialGrants : [],
    nameClaim,
    deriveKey: definitionInput.key === undefined ? deriveKey : undefined,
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
