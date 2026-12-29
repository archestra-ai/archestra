import config from "@/config";
import {
  EnvironmentModel,
  OrganizationModel,
  RuntimeCredentialDefinitionModel,
} from "@/models";
import { hostCredentialBinding } from "@/services/agent-runtime/credential-hosts";
import { ApiError, type InternalMcpCatalog, type NetworkPolicy } from "@/types";
import {
  findUnsupportedEnvironmentSettings,
  findUnsupportedServerSettings,
} from "./unsupported-settings";

type ServerSettings = Pick<
  InternalMcpCatalog,
  | "serverType"
  | "localConfig"
  | "deploymentSpecYaml"
  | "environmentId"
  | "organizationId"
>;
type EnvironmentSettings = Parameters<
  typeof findUnsupportedEnvironmentSettings
>[0];

/** Throws one message naming every setting that needs Kubernetes. */
export async function assertRunsOnDocker(
  server: ServerSettings,
  /** The one the container is about to run under. */
  effective: { policy: NetworkPolicy | null } | null,
): Promise<void> {
  const found = await findUnsupported(server, effective?.policy ?? null);
  if (found.length > 0) throw new Error(found.join(" "));
}

/**
 * Refuses to store a server whose settings the configured orchestrator lacks.
 * What was stored before stays editable: it blocks the start, not the edit
 * that removes it.
 */
export async function assertOrchestratorSupportsServer(params: {
  next: ServerSettings;
  previous?: ServerSettings;
}): Promise<void> {
  if (!savesForDocker()) return;
  refuseAdded(
    await findUnsupported(params.next),
    params.previous ? await findUnsupported(params.previous) : [],
  );
}

/** The same for an environment, or for the organization's defaults. */
export function assertOrchestratorSupportsEnvironment(params: {
  next: EnvironmentSettings;
  previous?: EnvironmentSettings;
}): void {
  if (!savesForDocker()) return;
  refuseAdded(
    findUnsupportedEnvironmentSettings(params.next),
    findUnsupportedEnvironmentSettings(params.previous ?? {}),
  );
}

/** Docker has no way to scale a server to zero and wake it. */
export function assertOrchestratorHibernates(): void {
  if (savesForDocker()) {
    throw new ApiError(400, "Idle hibernation needs Kubernetes.");
  }
}

// =============================================================================
// Internal helpers
// =============================================================================

/** Also in a process that runs no servers itself but shares the database. */
function savesForDocker(): boolean {
  return config.orchestrator.backend === "docker";
}

function refuseAdded(next: string[], previous: string[]): void {
  const added = next.filter((message) => !previous.includes(message));
  if (added.length > 0) throw new ApiError(400, added.join(" "));
}

async function findUnsupported(
  server: ServerSettings,
  networkPolicy?: NetworkPolicy | null,
): Promise<string[]> {
  if (server.serverType !== "local") return [];
  const [environment, organization] = await Promise.all([
    server.environmentId
      ? EnvironmentModel.findById(server.environmentId)
      : null,
    server.organizationId
      ? OrganizationModel.getById(server.organizationId)
      : OrganizationModel.getFirst(),
  ]);
  return [
    ...findUnsupportedServerSettings({
      ...server,
      hasHostBoundCredentials: organization
        ? await hasHostBoundCredentials(server, organization.id)
        : false,
    }),
    ...findUnsupportedEnvironmentSettings({
      namespace: server.environmentId
        ? environment?.namespace
        : organization?.defaultEnvironmentNamespace,
      nodePool: environment?.placement ?? organization?.mcpServerPlacement,
      networkPolicy:
        networkPolicy === undefined
          ? (environment?.networkPolicy ?? organization?.defaultNetworkPolicy)
          : networkPolicy,
    }),
  ];
}

/** Judged by the definition, so a credential nobody connected yet counts. */
async function hasHostBoundCredentials(
  { localConfig }: ServerSettings,
  organizationId: string,
): Promise<boolean> {
  const keys = (localConfig?.environment ?? []).flatMap(({ credentialId }) =>
    credentialId ? [credentialId] : [],
  );
  if (keys.length === 0) return false;
  const definitions = await RuntimeCredentialDefinitionModel.findByKeys({
    organizationId,
    keys,
  });
  return [...definitions.values()].some(
    (definition) =>
      definition.kind === "ssh_key" || hostCredentialBinding(definition),
  );
}
