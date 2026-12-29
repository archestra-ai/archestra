import { and, eq, isNull } from "drizzle-orm";
import config, {
  LEGACY_AGENT_RUNTIME_PLACEMENT,
  LEGACY_AGENT_RUNTIME_PRIVILEGED_PLACEMENT,
} from "@/config";
import { schema } from "@/database";
import logger from "@/logging";
import { OrganizationModel } from "@/models";
import StartupMigrationModel from "@/models/startup-migration";

/**
 * Moves a deployment off the deprecated Agent Runtime scheduling variables
 * (ARCHESTRA_AGENT_RUNTIME_K8S_NAMESPACE, _NODE_SELECTOR,
 * _PRIVILEGED_NODE_SELECTOR and _RUNTIME_CLASS_NAME). At startup, a
 * deployment that sets any of them gets them copied, once per organization,
 * into the organization's defaults for agent runs: the namespace as it is,
 * and the selectors and RuntimeClass as the node pools config.ts makes from
 * them. A default an administrator already chose is kept, and a later change
 * to a variable is not copied again: the settings decide from then on.
 * Removed in 1.7.0 together with the variables.
 */
export async function migrateAgentRuntimePlacementEnv(): Promise<void> {
  const legacy = legacyDefaults();
  if (!legacy) return;

  for (const organizationId of await OrganizationModel.findAllIds()) {
    const id = `agent-runtime-placement-env-to-settings-v1:${organizationId}`;
    if (await StartupMigrationModel.isCompleted(id)) continue;
    const copied = await StartupMigrationModel.tryRun({
      id,
      migrate: async (tx) => {
        for (const [column, value] of Object.entries(legacy) as [
          keyof typeof legacy,
          string | undefined,
        ][]) {
          if (!value) continue;
          await tx
            .update(schema.organizationsTable)
            .set({ [column]: value })
            .where(
              and(
                eq(schema.organizationsTable.id, organizationId),
                isNull(schema.organizationsTable[column]),
              ),
            );
        }
      },
    });
    if (!copied) continue;
    await OrganizationModel.invalidateSettingsCaches(organizationId);
    logger.info(
      { organizationId, ...legacy },
      "Agent Runtime scheduling variables: copied into the organization's defaults for agent runs",
    );
  }

  logger.warn(
    `ARCHESTRA_AGENT_RUNTIME_K8S_NAMESPACE, ARCHESTRA_AGENT_RUNTIME_NODE_SELECTOR, ARCHESTRA_AGENT_RUNTIME_PRIVILEGED_NODE_SELECTOR and ARCHESTRA_AGENT_RUNTIME_RUNTIME_CLASS_NAME are deprecated and will be removed in 1.7.0. Their values were copied into the environment settings, which decide where agent runs go from now on; changing a variable no longer changes that. Before 1.7.0, list the namespace in orchestrator.kubernetes.rbac.environmentNamespaces, declare the node pools "${LEGACY_AGENT_RUNTIME_PLACEMENT}" and "${LEGACY_AGENT_RUNTIME_PRIVILEGED_PLACEMENT}" (or others, and choose them in the settings) in orchestrator.kubernetes.nodePlacements, and remove the variables.`,
  );
}

// === internal ===

/** What the variables say, by the organization column each goes to. */
function legacyDefaults() {
  const names = config.orchestrator.kubernetes.legacyNodePlacementNames;
  const defaults = {
    agentRuntimeNamespace: config.agentRuntime.namespace,
    agentRuntimePlacement: names.find(
      (name) => name === LEGACY_AGENT_RUNTIME_PLACEMENT,
    ),
    agentRuntimePrivilegedPlacement: names.find(
      (name) => name === LEGACY_AGENT_RUNTIME_PRIVILEGED_PLACEMENT,
    ),
  };
  return Object.values(defaults).some(Boolean) ? defaults : null;
}
