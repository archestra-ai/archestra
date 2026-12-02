import {
  checkNameOnSave,
  ENVIRONMENT_DEPLOY_ACTIONS,
  ENVIRONMENT_DEPLOY_KINDS,
  type EnvironmentDefaultableResource,
  type EnvironmentDeployKind,
  hasScopedPermission,
} from "@archestra/shared";
import { type Transaction, withDbTransaction } from "@/database";
import { daggerEnvironmentRuntimeManager } from "@/k8s/dagger-environment-runtime/manager";
import mcpServerRuntimeManager from "@/k8s/mcp-server-runtime/manager";
import logger from "@/logging";
import {
  EnvironmentLabelModel,
  EnvironmentModel,
  EnvironmentResourceDefaultModel,
  InternalMcpCatalogModel,
  OrganizationModel,
  PlaywrightRuntimeModel,
} from "@/models";
import {
  type NameClaim,
  nameClaimAfterCheck,
} from "@/models/_shared/name-claim";
import { ResourcePermissions } from "@/services/resource-permissions";
import {
  ApiError,
  type CreateEnvironment,
  type Environment,
  type EnvironmentList,
  type EnvironmentResourceDefaults,
  type InternalMcpCatalogServerType,
  type LocalConfig,
  type Organization,
  type TrustedImageRegistries,
  type UpdateEnvironment,
  type UpdateEnvironmentResourceDefaults,
} from "@/types";
import { trackBackgroundWork } from "@/utils/background-work";
import {
  RESOURCE_NAME_CLAIMS_UNIQUE_INDEX,
  saveWithNameCheck,
  violatesAny,
} from "@/utils/name-conflict";
import { validateValuesAgainstRegex } from "@/utils/validate-values-against-regex";
import { evaluateRemoteServerUrlAgainstNetworkPolicy } from "./remote-server-network-policy";

/**
 * Provision (or update) the environment's per-env Dagger engine + egress
 * NetworkPolicy in the background. Fire-and-forget: a k8s hiccup must not fail
 * environment CRUD, and the manager no-ops when code-runtime/k8s is off.
 */
function reconcileEnvironmentEngine(environment: Environment): void {
  trackBackgroundWork(
    daggerEnvironmentRuntimeManager
      .reconcileEnvironment(environment)
      .catch((err) =>
        logger.error(
          { err, environmentId: environment.id },
          "[DaggerEnvRuntime] background reconcile failed",
        ),
      ),
  );
}

/** Persist the Environment-bound browser runtime, then provision its pod in the background. */
async function reconcilePlaywrightRuntime(
  environment: Environment,
): Promise<void> {
  const server = await PlaywrightRuntimeModel.ensureForEnvironment({
    environmentId: environment.id,
    organizationId: environment.organizationId,
  });
  if (server && mcpServerRuntimeManager.isEnabled) {
    void mcpServerRuntimeManager
      .startServer(server)
      .catch((err) =>
        logger.error(
          { err, environmentId: environment.id },
          "[PlaywrightRuntime] background reconcile failed",
        ),
      );
  }
}

/**
 * Tear down the environment's Dagger engine after the environment is deleted,
 * so it does not leave a privileged pod and retained cache PVC behind.
 * Fire-and-forget for symmetry with reconcile: the row is already gone, a k8s
 * hiccup must not fail the deletion, and the manager no-ops when
 * code-runtime/k8s is off.
 */
function teardownEnvironmentEngine(environment: Environment): void {
  trackBackgroundWork(
    daggerEnvironmentRuntimeManager
      .teardownEnvironmentEngine(environment)
      .catch((err) =>
        logger.error(
          { err, environmentId: environment.id },
          "[DaggerEnvRuntime] background teardown failed",
        ),
      ),
  );
}

/**
 * Move or provision the engines of agents with their own network policy after
 * the namespace they live in changed. Fire-and-forget like the environment's
 * own engine.
 */
function reconcileAgentEngines(filter: {
  organizationId: string;
  environmentId?: string;
}): void {
  trackBackgroundWork(
    daggerEnvironmentRuntimeManager
      .reconcileAgentEngines(filter)
      .catch((err) =>
        logger.error(
          { err, ...filter },
          "[DaggerEnvRuntime] background agent engine reconcile failed",
        ),
      ),
  );
}

// === Public API ===

export async function listEnvironments(params: {
  organizationId: string;
  userId: string;
  labels?: Record<string, string[]>;
}): Promise<EnvironmentList> {
  const { organizationId, userId, labels } = params;
  const [rows, defaultAssignedCatalogCount, resourceDefaults] =
    await Promise.all([
      EnvironmentModel.listForOrganization(organizationId, labels),
      EnvironmentModel.countDefaultAssigned(organizationId),
      EnvironmentResourceDefaultModel.getForOrganization(organizationId),
    ]);
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  // The rows already establish organization ownership. Resolve the caller's
  // deployment grants once rather than repeating authorization for every row.
  const deployKinds = await ResourcePermissions.getEnvironmentDeployKinds({
    organizationId,
    userId,
    environmentIds: rows.map((environment) => environment.id),
  });
  const environments = rows.map((environment) => {
    const kinds = deployKinds.get(environment.id) ?? [];
    return {
      ...environment,
      canDeploy: kinds.length === ENVIRONMENT_DEPLOY_KINDS.length,
      deployKinds: kinds,
    };
  });
  // SPDX-SnippetEnd
  return { environments, defaultAssignedCatalogCount, resourceDefaults };
}

/**
 * Point one or more resource kinds at the environment their new items should
 * land in. Omitted kinds are untouched; an explicit null resets that kind to
 * the org Default environment. Each named environment must belong to the
 * organization, so a default can never point across tenants.
 */
export async function updateEnvironmentResourceDefaults(params: {
  organizationId: string;
  data: UpdateEnvironmentResourceDefaults;
}): Promise<EnvironmentResourceDefaults> {
  const { organizationId, data } = params;
  const changes = entriesOf(data);

  // Validate every named environment before writing any of them, so a payload
  // with one bad id is rejected whole rather than applied halfway.
  for (const [, environmentId] of changes) {
    if (environmentId === null) continue;
    const environment = await EnvironmentModel.findByIdForOrganization(
      environmentId,
      organizationId,
    );
    if (!environment) {
      throw new ApiError(404, "Environment not found");
    }
  }

  for (const [resource, environmentId] of changes) {
    await EnvironmentResourceDefaultModel.setForResource({
      organizationId,
      resource,
      environmentId,
    });
  }

  return EnvironmentResourceDefaultModel.getForOrganization(organizationId);
}

/**
 * The environment a newly created resource of this kind should be bound to when
 * its creator did not choose one. Returns null — the org Default environment,
 * i.e. the historical behavior — when no default is configured, or when the
 * caller may not deploy into the configured one. Falling
 * back rather than throwing keeps an admin's convenience setting from blocking
 * a create the caller is otherwise allowed to perform; explicitly *choosing*
 * that environment is still refused by `assertCanAssignEnvironment`.
 */
export async function resolveDefaultEnvironmentForNewResource(params: {
  organizationId: string;
  resource: EnvironmentDefaultableResource;
  userId: string;
}): Promise<string | null> {
  const { organizationId, resource, userId } = params;

  const environmentId = await EnvironmentResourceDefaultModel.findForResource({
    organizationId,
    resource,
  });
  if (!environmentId) return null;

  const environment = await EnvironmentModel.findByIdForOrganization(
    environmentId,
    organizationId,
  );
  if (!environment) return null;
  if (
    !(await canDeployToEnvironment({
      organizationId,
      userId,
      scope: environment.id,
      kind: resource,
    }))
  )
    return null;

  return environment.id;
}

/** The name the built-in Default environment shows under until it is renamed. */
export const DEFAULT_ENVIRONMENT_LABEL = "Default";

/**
 * Environment names are unique as a person reads them, case and spacing
 * aside, and the built-in Default environment counts as one of them: it sits
 * in the same table and the same pickers. `editing` is the environment being
 * renamed, or `"default"` for the built-in one. An environment saved before
 * this rule keeps its name until it is renamed.
 *
 * The built-in environment's name is a column of the organization, so no
 * index can hold it apart from the others. Writers instead run this check a
 * second time inside {@link withEnvironmentNamesLocked}.
 */
export async function assertEnvironmentNameIsFree(params: {
  organizationId: string;
  name: string;
  editing?: string | "default";
  /** Read inside the transaction that holds the organization's row lock. */
  tx?: Transaction;
}): Promise<NameClaim> {
  // One after the other: a transaction has a single connection.
  const environments = await EnvironmentModel.listNames(
    params.organizationId,
    params.tx,
  );
  const organization = await OrganizationModel.getById(
    params.organizationId,
    params.tx,
  );
  const check = checkNameOnSave({
    rows: [
      {
        id: BUILT_IN_ENVIRONMENT_ROW_ID,
        name: organization?.defaultEnvironmentName ?? DEFAULT_ENVIRONMENT_LABEL,
      },
      ...environments,
    ],
    name: params.name,
    editingId:
      params.editing === "default"
        ? BUILT_IN_ENVIRONMENT_ROW_ID
        : params.editing,
  });
  if (check.conflict) throw environmentNameTaken();
  return nameClaimAfterCheck(check);
}

/**
 * Rename the built-in Default environment (and save its other settings in
 * `data`) with the name checked under the same lock environment saves take.
 */
export async function saveDefaultEnvironmentWithName(params: {
  organizationId: string;
  /** The name the built-in environment will show under. */
  name: string;
  data: Partial<Organization>;
}): Promise<Organization | null> {
  const { organizationId, name } = params;
  return OrganizationModel.patchAfterLockedCheck({
    id: organizationId,
    data: params.data,
    validate: async (_stored, tx) => {
      await assertEnvironmentNameIsFree({
        organizationId,
        name,
        editing: "default",
        tx,
      });
    },
  });
}

export async function createEnvironment(params: {
  organizationId: string;
  /** The creator, who gets full access. Omitted for a system create. */
  userId?: string;
  data: CreateEnvironment;
}): Promise<Environment> {
  const { organizationId, userId, data } = params;
  const checkName = () =>
    assertEnvironmentNameIsFree({ organizationId, name: data.name });
  const created = await saveWithNameCheck({
    checked: await checkName(),
    recheck: checkName,
    write: () =>
      withEnvironmentNamesLocked(organizationId, async (tx) => {
        const nameClaim = await assertEnvironmentNameIsFree({
          organizationId,
          name: data.name,
          tx,
        });
        return EnvironmentModel.create({
          organizationId,
          name: data.name,
          description: data.description ?? null,
          namespace: data.namespace ?? null,
          networkPolicy: data.networkPolicy ?? null,
          validationRegex: data.validationRegex ?? null,
          trustedImageRegistries: data.trustedImageRegistries ?? null,
          authorId: userId ?? null,
          nameClaim,
          tx,
        });
      }),
    isNameViolation: isEnvironmentNameViolation,
    taken: environmentNameTaken,
  });

  if (data.labels?.length) {
    await EnvironmentLabelModel.syncLabels(created.id, data.labels);
  }

  reconcileEnvironmentEngine(created);
  await reconcilePlaywrightRuntime(created);
  return created;
}

export async function updateEnvironment(params: {
  id: string;
  organizationId: string;
  data: UpdateEnvironment;
}): Promise<Environment> {
  const { id, organizationId, data } = params;

  const { name } = data;
  const checkName = async () => {
    if (name !== undefined) {
      await assertEnvironmentNameIsFree({ organizationId, name, editing: id });
    }
  };
  const updated = await saveWithNameCheck({
    checked: await checkName(),
    recheck: checkName,
    write: () => {
      const update = (claimed?: { nameClaim: NameClaim; tx: Transaction }) =>
        EnvironmentModel.update({
          id,
          organizationId,
          name,
          description: data.description,
          namespace: data.namespace,
          networkPolicy: data.networkPolicy,
          validationRegex: data.validationRegex,
          trustedImageRegistries: data.trustedImageRegistries,
          ...claimed,
        });
      // Only a save that sends a name can clash with one.
      if (name === undefined) return update();
      return withEnvironmentNamesLocked(organizationId, async (tx) => {
        const nameClaim = await assertEnvironmentNameIsFree({
          organizationId,
          name,
          editing: id,
          tx,
        });
        return update({ nameClaim, tx });
      });
    },
    isNameViolation: isEnvironmentNameViolation,
    taken: environmentNameTaken,
  });
  if (!updated) {
    throw new ApiError(404, "Environment not found");
  }

  // Only touch labels when the caller sent them, so an update that omits the
  // field leaves existing labels alone.
  if (data.labels !== undefined) {
    await EnvironmentLabelModel.syncLabels(id, data.labels);
  }

  reconcileEnvironmentEngine(updated);
  // Agents with their own policy run their engine in their environment's
  // namespace, so a namespace change moves those engines too.
  if (data.namespace !== undefined) {
    reconcileAgentEngines({ organizationId, environmentId: id });
  }
  return updated;
}

/**
 * Gate assigning an object to an environment: it takes a grant on that
 * environment that deploys this kind of object. `use` deploys every kind; a
 * grant limited to some kinds deploys only those, so one person can be let
 * to put agents into an environment and not MCP servers.
 *
 * The organization's Default environment has no row to grant on, and is open
 * to anyone who can create the resource being deployed.
 */
export async function assertCanAssignEnvironment(params: {
  environmentId: string | null | undefined;
  organizationId: string;
  userId: string;
  /** The kind of object being deployed into the environment. */
  resource: EnvironmentDeployKind;
}): Promise<void> {
  const { environmentId, organizationId, userId, resource } = params;

  if (!environmentId) return;

  const environment = await EnvironmentModel.findByIdForOrganization(
    environmentId,
    organizationId,
  );
  if (!environment) {
    throw new ApiError(404, "Environment not found");
  }
  if (
    !(await canDeployToEnvironment({
      organizationId,
      userId,
      scope: environment.id,
      kind: resource,
    }))
  ) {
    throw new ApiError(
      403,
      "You do not have permission to assign catalog items to this environment.",
    );
  }
}

/**
 * Enforce a catalog item's governing environment regex against one or more sets
 * of user-supplied config values. No-op when the resolved regex is null. Throws
 * `ApiError(400)` (without echoing the pattern) on the first mismatch.
 */
export async function assertValuesMatchEnvironmentRegex(params: {
  environmentId: string | null | undefined;
  organizationId: string;
  valueSets: Array<Record<string, unknown> | null | undefined>;
}): Promise<void> {
  const { environmentId, organizationId, valueSets } = params;

  const { regex, label } = await resolveEnvironmentValidationRegex({
    environmentId,
    organizationId,
  });
  if (!regex) return;

  try {
    for (const values of valueSets) {
      validateValuesAgainstRegex(values, regex, label);
    }
  } catch (e) {
    throw new ApiError(400, (e as Error).message);
  }
}

/**
 * Resolve the trusted image registries governing a catalog item, plus a
 * human-readable label for messages. A set `environmentId` resolves to that
 * environment's list; a null/undefined one falls back to the org's default
 * environment (`defaultEnvironmentTrustedImageRegistries`), mirroring
 * `resolveEnvironmentValidationRegex`. A NULL or empty list means "no
 * restriction" (any image allowed).
 */
export async function resolveTrustedImageRegistries(params: {
  environmentId: string | null | undefined;
  organizationId: string;
}): Promise<{ registries: TrustedImageRegistries | null; label: string }> {
  const { environmentId, organizationId } = params;

  if (!environmentId) {
    const organization = await OrganizationModel.getById(organizationId);
    return {
      registries:
        organization?.defaultEnvironmentTrustedImageRegistries ?? null,
      label: organization?.defaultEnvironmentName ?? DEFAULT_ENVIRONMENT_LABEL,
    };
  }

  const environment = await EnvironmentModel.findByIdForOrganization(
    environmentId,
    organizationId,
  );
  return {
    registries: environment?.trustedImageRegistries ?? null,
    label: environment?.name ?? DEFAULT_ENVIRONMENT_LABEL,
  };
}

/**
 * Enforce that a remote MCP server's URL is reachable under its governing
 * environment's network egress policy. No-op for self-hosted servers (their
 * egress is enforced by the real k8s NetworkPolicy on the pod) and for
 * unrestricted / built-in policies. Throws `ApiError(400)` when the policy
 * would block the backend's outbound connection to the server URL.
 *
 * This is the create/edit-time guard, for early feedback in the form. The
 * runtime connection guard in the MCP client enforces the same policy on actual
 * calls, so a grandfathered server is still blocked at call time.
 */
export async function assertRemoteServerUrlAllowedByNetworkPolicy(params: {
  serverType: InternalMcpCatalogServerType;
  serverUrl: string | null | undefined;
  environmentId: string | null | undefined;
  organizationId: string;
}): Promise<void> {
  const verdict = await evaluateRemoteServerUrlAgainstNetworkPolicy(params);
  if (!verdict.allowed) {
    // internal_code lets the frontend attach this to the Server URL field
    // inline instead of a generic toast. Keep in sync with the frontend
    // constant of the same value.
    throw new ApiError(400, verdict.message, "remote_server_url_not_allowed");
  }
}

export async function deleteEnvironment(params: {
  id: string;
  organizationId: string;
}): Promise<void> {
  const { id, organizationId } = params;

  const environment = await EnvironmentModel.findByIdForOrganization(
    id,
    organizationId,
  );
  if (!environment) {
    throw new ApiError(404, "Environment not found");
  }

  const assignedCount = await EnvironmentModel.countAssignedCatalogItems(id);
  if (assignedCount > 0) {
    throw new ApiError(
      409,
      `This environment still has ${assignedCount} catalog item${
        assignedCount === 1 ? "" : "s"
      } assigned. Reassign or remove them before deleting it.`,
    );
  }

  const playwrightCatalog =
    await PlaywrightRuntimeModel.findCatalogForEnvironment(id);
  if (playwrightCatalog) {
    await InternalMcpCatalogModel.delete(playwrightCatalog.id);
  }

  const deleted = await EnvironmentModel.delete(id, organizationId);
  if (!deleted) {
    throw new ApiError(404, "Environment not found");
  }

  teardownEnvironmentEngine(environment);
  // Its agents are now unbound, so their own engines move to the
  // organization's default namespace.
  reconcileAgentEngines({ organizationId });
}

// === Internal helpers ===

/**
 * The resource kinds a partial defaults payload actually names, with their
 * keys typed (`Object.entries` widens them to `string`). A kind that is absent
 * — or present but undefined — is dropped, so only an explicit null clears a
 * kind and everything else is left unchanged.
 */
function entriesOf(
  data: UpdateEnvironmentResourceDefaults,
): Array<[EnvironmentDefaultableResource, string | null]> {
  return Object.entries(data).filter(
    (entry): entry is [EnvironmentDefaultableResource, string | null] =>
      entry[1] !== undefined,
  );
}

/**
 * Resolve the allowlist validation regex governing a catalog item, plus the
 * human-readable label to name in errors. A set `environmentId` resolves to
 * that environment's rule; a null/undefined one falls back to the org's default
 * environment (`defaultEnvironmentValidationRegex`), mirroring how
 * `assertCanAssignEnvironment` treats the implicit default.
 */
async function resolveEnvironmentValidationRegex(params: {
  environmentId: string | null | undefined;
  organizationId: string;
}): Promise<{ regex: string | null; label: string }> {
  const { environmentId, organizationId } = params;

  if (!environmentId) {
    const organization = await OrganizationModel.getById(organizationId);
    return {
      regex: organization?.defaultEnvironmentValidationRegex ?? null,
      label: organization?.defaultEnvironmentName ?? DEFAULT_ENVIRONMENT_LABEL,
    };
  }

  const environment = await EnvironmentModel.findByIdForOrganization(
    environmentId,
    organizationId,
  );
  return {
    regex: environment?.validationRegex ?? null,
    label: environment?.name ?? DEFAULT_ENVIRONMENT_LABEL,
  };
}

/**
 * Whether the caller may deploy one kind of object into one environment.
 *
 * Deploying is `use` on the environment, or the deploy action of that kind,
 * and only a stored grant confers either. A `use` grant resolves to every
 * per-kind action, so checking the kind's own action answers for both.
 * No role action stands in for it: `environment:read` is held by every custom
 * role, and reading it as `use` would open every restricted environment.
 */
async function canDeployToEnvironment(params: {
  organizationId: string;
  userId: string;
  scope: string;
  kind: EnvironmentDeployKind;
}): Promise<boolean> {
  const required = {
    organizationId: params.organizationId,
    resource: "environment" as const,
    scope: params.scope,
    action: ENVIRONMENT_DEPLOY_ACTIONS[params.kind],
  };
  const { grants } = await ResourcePermissions.getEffective({
    ...required,
    userId: params.userId,
  });
  return hasScopedPermission({ grants, required });
}

/** Stands for the built-in environment among the real ones' UUIDs. */
const BUILT_IN_ENVIRONMENT_ROW_ID = "default";

/**
 * Run a name check and the write that depends on it as one step per
 * organization. The lock is the organization's row, which a rename of the
 * built-in Default environment updates, so whoever comes second sees the
 * other's committed name. Kubernetes work stays outside: it runs after commit.
 */
function withEnvironmentNamesLocked<T>(
  organizationId: string,
  write: (tx: Transaction) => Promise<T>,
): Promise<T> {
  return withDbTransaction(async (tx) => {
    await OrganizationModel.lockRowForUpdate(organizationId, tx);
    return write(tx);
  });
}

/** The answer of the name check, also given when a save loses a race for a name. */
function environmentNameTaken(): ApiError {
  return new ApiError(409, "An environment with this name already exists.");
}

/** A save that lost a race for an environment name at the database. */
const isEnvironmentNameViolation = violatesAny(
  "environments_org_name_unique",
  RESOURCE_NAME_CLAIMS_UNIQUE_INDEX,
);

/**
 * Collect the admin-set static config values an environment's validation regex
 * governs: plain-text, non-prompted env vars with a stored value. Secret,
 * prompted, boolean, and number entries are excluded — secrets aren't policy
 * targets, prompted values are validated at install, and the rule is meant for
 * free-text values.
 */
export function collectStaticEnvValues(
  environment: LocalConfig["environment"],
): Record<string, string> {
  const values: Record<string, string> = {};
  for (const envVar of environment ?? []) {
    if (
      envVar.type === "plain_text" &&
      !envVar.promptOnInstallation &&
      typeof envVar.value === "string"
    ) {
      values[envVar.key] = envVar.value;
    }
  }
  return values;
}

/**
 * Collect the non-secret, free-text userConfig default values an environment's
 * allowlist regex governs — the value a static header persists and the
 * suggested value a prompted field carries (both stored in `default`). Secret
 * and number/boolean fields are excluded; the rule targets free-text values.
 */
export function collectStaticUserConfigValues(
  userConfig:
    | Record<string, { type?: string; sensitive?: boolean; default?: unknown }>
    | null
    | undefined,
): Record<string, string> {
  const values: Record<string, string> = {};
  for (const [key, def] of Object.entries(userConfig ?? {})) {
    if (def.sensitive || def.type === "number" || def.type === "boolean") {
      continue;
    }
    if (typeof def.default === "string" && def.default !== "") {
      values[key] = def.default;
    }
  }
  return values;
}
