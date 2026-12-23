import GuardrailsDeploymentModel from "@/models/guardrails-deployment";
import OpenAppaBatteryInstallModel from "@/models/openappa-battery-install";
import { deployedFromRow } from "./battery-target";
import { openappaDeclarations } from "./declarations";
import { personalConnection } from "./personal-credential";

/** Whether a battery checks this server's calls with each person's own key. */
export async function checkedWithPersonalKey(params: {
  organizationId: string;
  catalogId: string;
}): Promise<boolean> {
  return (await personalChecks(params)).length > 0;
}

/**
 * Whether a call may run on this connection. A battery that checks with a
 * person's own key speaks for that person's connection alone. On a team's
 * connection the same call can reach other data and other people: a new file
 * that the check calls private would land where the whole team reads. A person
 * without a connection of their own may use another one only where a shared key
 * checks their calls, and that check knows no account is theirs.
 */
export async function runsOnCheckedConnection(params: {
  organizationId: string;
  catalogId: string;
  mcpServerId: string;
  userId: string | undefined;
}): Promise<boolean> {
  const { catalogId, mcpServerId, userId } = params;
  // With Guardrails off, nothing checks the call.
  if (!(await GuardrailsDeploymentModel.isEnabled())) return true;
  const checks = await personalChecks(params);
  if (checks.length === 0) return true;
  if (!userId) return false;
  const own = await personalConnection({ catalogId, userId });
  return own
    ? own.id === mcpServerId
    : checks.every(({ servesEveryone }) => servesEveryone);
}

// === Internal ===

/** The batteries that check a server's calls with a person's own key. */
async function personalChecks(params: {
  organizationId: string;
  catalogId: string;
}): Promise<Array<{ servesEveryone: boolean }>> {
  const { organizationId, catalogId } = params;
  const installs = (
    await OpenAppaBatteryInstallModel.list(organizationId)
  ).filter((install) => install.enabled && install.catalogId === catalogId);
  const checks = await Promise.all(
    installs.map(async (install) => {
      const battery = await openappaDeclarations.resolveInstalled({
        organizationId,
        name: install.batteryName,
        packageHash: install.packageHash,
      });
      if (!battery) return [];
      const deployed = deployedFromRow(battery, install.target);
      if (deployed.principalCredentials.length === 0) return [];
      return [
        {
          servesEveryone: deployed.principalCredentials.every((variable) => {
            const shared = deployed.principalFallbacks[variable];
            return shared !== undefined && !!install.credentialBindings[shared];
          }),
        },
      ];
    }),
  );
  return checks.flat();
}
