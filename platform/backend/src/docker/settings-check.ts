import {
  EnvironmentModel,
  OrganizationModel,
  RuntimeCredentialDefinitionModel,
} from "@/models";
import { hostCredentialBinding } from "@/services/agent-runtime/credential-hosts";
import type { InternalMcpCatalog, NetworkPolicy } from "@/types";
import { findUnsupportedDockerSettings } from "./unsupported-settings";

/** Throws one message naming every setting that needs Kubernetes. */
export async function assertRunsOnDocker(
  catalogItem: InternalMcpCatalog,
  networkPolicy: { policy: NetworkPolicy | null } | null,
): Promise<void> {
  const [environment, organization] = await Promise.all([
    catalogItem.environmentId
      ? EnvironmentModel.findById(catalogItem.environmentId)
      : null,
    catalogItem.organizationId
      ? OrganizationModel.getById(catalogItem.organizationId)
      : OrganizationModel.getFirst(),
  ]);
  const found = findUnsupportedDockerSettings({
    catalogItem,
    placement: {
      namespace: catalogItem.environmentId
        ? environment?.namespace
        : organization?.defaultEnvironmentNamespace,
      nodePool: environment?.placement ?? organization?.mcpServerPlacement,
    },
    networkPolicy: networkPolicy?.policy,
    hasHostBoundCredentials: organization
      ? await hasHostBoundCredentials(catalogItem, organization.id)
      : false,
  });
  if (found.length > 0) throw new Error(found.join(" "));
}

// =============================================================================
// Internal helpers
// =============================================================================

/** Judged by the definition, so a credential nobody connected yet counts. */
async function hasHostBoundCredentials(
  catalogItem: InternalMcpCatalog,
  organizationId: string,
): Promise<boolean> {
  const keys = (catalogItem.localConfig?.environment ?? []).flatMap(
    ({ credentialId }) => (credentialId ? [credentialId] : []),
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
