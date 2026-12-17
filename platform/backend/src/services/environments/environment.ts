import {
  ENVIRONMENT_DEPLOY_ACTIONS,
  ENVIRONMENT_DEPLOY_KINDS,
  type EnvironmentDefaultableResource,
  type EnvironmentDeployKind,
  hasScopedPermission,
} from "@archestra/shared";
import {
  assertLabelsWritable,
  assertNotManaged,
} from "@/auth/iac-managed-lock";
import { codeSandboxManager } from "@/k8s/code-sandbox/manager";
import mcpServerRuntimeManager from "@/k8s/mcp-server-runtime/manager";
import logger from "@/logging";
import {
  EnvironmentLabelModel,
  EnvironmentModel,
  EnvironmentResourceDefaultModel,
  InternalMcpCatalogModel,
  LimitModel,
  OrganizationModel,
  PlaywrightRuntimeModel,
} from "@/models";
import OpenAppaEnvironmentCredentialBindingModel from "@/models/openappa-environment-credential-binding";
import { port } from "@/models/ports";
import { ResourcePermissions } from "@/services/resource-permissions";
import {
  SRE_ENVIRONMENT_ID,
  SRE_ENVIRONMENT_NAME,
} from "@/services/sre-agent/definition";
import {
  ApiError,
  type CreateEnvironment,
  type Environment,
  type EnvironmentList,
  type EnvironmentResourceDefaults,
  type InternalMcpCatalogServerType,
  type LocalConfig,
  type TrustedImageRegistries,
  type UpdateEnvironment,
  type UpdateEnvironmentResourceDefaults,
} from "@/types";
import { trackBackgroundWork } from "@/utils/background-work";
import { validateValuesAgainstRegex } from "@/utils/validate-values-against-regex";
import { evaluateRemoteServerUrlAgainstNetworkPolicy } from "./remote-server-network-policy";

/**
 * Apply (or update) the environment's code sandbox egress
 * NetworkPolicy in the background. Fire-and-forget: a k8s hiccup must not fail
 * environment CRUD, and the manager no-ops when code-runtime/k8s is off.
 */
function reconcileEnvironmentEngine(environment: Environment): void {
  trackBackgroundWork(
    codeSandboxManager
      .reconcileEnvironment(environment)
      .catch((err) =>
        logger.error(
          { err, environmentId: environment.id },
          "[CodeSandbox] background reconcile failed",
        ),
      ),
  );
}

/**
 * Bring the environments' folders in the Git sync policy repository in line
 * with this change, soon and in the background: the folder of an environment
 * created, renamed or deleted here follows it by pull request. Never fails
 * the change.
 */
function environmentFoldersSoon(
  organizationId: string,
  change: "saved" | "deleted" = "saved",
): void {
  trackBackgroundWork(
    port("environmentFolders")
      .then((folders) =>
        change === "deleted"
          ? folders.environmentDeleted(organizationId)
          : folders.environmentFoldersSoon(organizationId),
      )
      .catch((err) =>
        logger.warn(
          { err, organizationId },
          "OpenAPPA could not bring the environments' folders in line",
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
 * Tear down the environment's code sandboxes and policy after the environment
 * is deleted, so nothing it ran stays behind.
 * Fire-and-forget for symmetry with reconcile: the row is already gone, a k8s
 * hiccup must not fail the deletion, and the manager no-ops when
 * code-runtime/k8s is off.
 */
function teardownEnvironmentEngine(environment: Environment): void {
  trackBackgroundWork(
    codeSandboxManager
      .teardownEnvironmentEngine(environment)
      .catch((err) =>
        logger.error(
          { err, environmentId: environment.id },
          "[CodeSandbox] background teardown failed",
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
    codeSandboxManager
      .reconcileAgentEngines(filter)
      .catch((err) =>
        logger.error(
          { err, ...filter },
          "[CodeSandbox] background agent engine reconcile failed",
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
      builtIn: isBuiltInEnvironment(environment.id),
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

export async function createEnvironment(params: {
  organizationId: string;
  /** The creator, who gets full access. Omitted for a system create. */
  userId?: string;
  data: CreateEnvironment;
}): Promise<Environment> {
  const { organizationId, userId, data } = params;
  await assertLabelsWritable({
    organizationId,
    kind: "environment",
    currentIds: [],
    nextLabels: data.labels,
  });
  const existing = await EnvironmentModel.listForOrganization(organizationId);
  if (existing.some((e) => e.name === data.name)) {
    throw new ApiError(409, "An environment with this name already exists.");
  }
  const created = await EnvironmentModel.create({
    organizationId,
    name: data.name,
    description: data.description ?? null,
    namespace: data.namespace ?? null,
    networkPolicy: data.networkPolicy ?? null,
    validationRegex: data.validationRegex ?? null,
    trustedImageRegistries: data.trustedImageRegistries ?? null,
    authorId: userId ?? null,
  });

  if (data.labels?.length) {
    await EnvironmentLabelModel.syncLabels(created.id, data.labels);
  }

  reconcileEnvironmentEngine(created);
  await reconcilePlaywrightRuntime(created);
  environmentFoldersSoon(organizationId);
  return created;
}

export async function updateEnvironment(params: {
  id: string;
  organizationId: string;
  data: UpdateEnvironment;
}): Promise<Environment> {
  const { id, organizationId, data } = params;
  await assertNotManaged({ organizationId, kind: "environment", ids: [id] });
  await assertLabelsWritable({
    organizationId,
    kind: "environment",
    currentIds: [id],
    nextLabels: data.labels,
  });

  if (data.name !== undefined) {
    const existing = await EnvironmentModel.listForOrganization(organizationId);
    if (existing.some((e) => e.id !== id && e.name === data.name)) {
      throw new ApiError(409, "An environment with this name already exists.");
    }
  }
  const updated = await EnvironmentModel.update({
    id,
    organizationId,
    name: data.name,
    description: data.description,
    namespace: data.namespace,
    networkPolicy: data.networkPolicy,
    validationRegex: data.validationRegex,
    trustedImageRegistries: data.trustedImageRegistries,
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
  if (data.name !== undefined) environmentFoldersSoon(organizationId);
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
      label: organization?.defaultEnvironmentName ?? "Default",
    };
  }

  const environment = await EnvironmentModel.findByIdForOrganization(
    environmentId,
    organizationId,
  );
  return {
    registries: environment?.trustedImageRegistries ?? null,
    label: environment?.name ?? "Default",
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

/**
 * Environments the platform seeds and runs itself. Today that is the SRE
 * agent's: it holds the agent's Kubernetes MCP server and the egress that
 * lets it reach the API server, so deleting it would move the server to the
 * Default environment and cut that access.
 */
function isBuiltInEnvironment(id: string): boolean {
  return id === SRE_ENVIRONMENT_ID;
}

/** Refuses deleting a built-in environment (see {@link isBuiltInEnvironment}). */
export function assertEnvironmentDeletable(id: string): void {
  if (isBuiltInEnvironment(id)) {
    throw new ApiError(
      409,
      `The ${SRE_ENVIRONMENT_NAME} environment runs the built-in SRE agent's Kubernetes MCP server, so it can't be deleted. To remove the SRE agent and its environment, turn the SRE agent off (ARCHESTRA_SRE_AGENT_ENABLED=false).`,
    );
  }
}

export async function deleteEnvironment(params: {
  id: string;
  organizationId: string;
  /** Only the SRE agent's own teardown removes its built-in environment. */
  allowBuiltIn?: boolean;
}): Promise<void> {
  const { id, organizationId } = params;
  if (!params.allowBuiltIn) assertEnvironmentDeletable(id);

  const environment = await EnvironmentModel.findByIdForOrganization(
    id,
    organizationId,
  );
  if (!environment) {
    throw new ApiError(404, "Environment not found");
  }
  await assertNotManaged({ organizationId, kind: "environment", ids: [id] });

  const assignedCount = await EnvironmentModel.countAssignedCatalogItems(id);
  if (assignedCount > 0) {
    throw new ApiError(
      409,
      `This environment still has ${assignedCount} catalog item${
        assignedCount === 1 ? "" : "s"
      } assigned. Reassign or remove them before deleting it.`,
    );
  }

  // Under Git sync, a moved server's rules are in this environment's folder
  // until the pull request that carries them merges, and the folder goes
  // with the environment.
  const leaving = await (
    await port("environmentFolders")
  ).environmentRulesLeaving({ organizationId, environmentId: id });
  if (leaving) throw new ApiError(409, leaving);

  const playwrightCatalog =
    await PlaywrightRuntimeModel.findCatalogForEnvironment(id);
  if (playwrightCatalog) {
    await InternalMcpCatalogModel.delete(playwrightCatalog.id);
  }

  const deleted = await EnvironmentModel.delete(id, organizationId);
  if (!deleted) {
    throw new ApiError(404, "Environment not found");
  }

  // Limits on the environment itself have no foreign key; drop them with it.
  await LimitModel.deleteForEntity({ entityType: "environment", entityId: id });
  // So do the credentials bound for its own Guardrails battery connections.
  await OpenAppaEnvironmentCredentialBindingModel.deleteForEnvironment({
    organizationId,
    environmentRef: id.toLowerCase(),
  });

  teardownEnvironmentEngine(environment);
  // Its agents are now unbound, so their own engines move to the
  // organization's default namespace.
  reconcileAgentEngines({ organizationId });
  environmentFoldersSoon(organizationId, "deleted");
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
      label: organization?.defaultEnvironmentName ?? "Default",
    };
  }

  const environment = await EnvironmentModel.findByIdForOrganization(
    environmentId,
    organizationId,
  );
  return {
    regex: environment?.validationRegex ?? null,
    label: environment?.name ?? "Default",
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
