import { z } from "zod";
import ConversationModel from "@/models/conversation";
import GuardrailsDeploymentModel from "@/models/guardrails-deployment";
import OpenAppaBatteryInstallModel from "@/models/openappa-battery-install";
import { deployedFromRow } from "./battery-target";
import { openappaDeclarations } from "./declarations";
import { personalConnections } from "./personal-credential";

/** Whether a battery checks this server's calls with each person's own key. */
export async function checkedWithPersonalKey(params: {
  organizationId: string;
  catalogId: string;
}): Promise<boolean> {
  return (await personalChecks(params)).length > 0;
}

export type ConnectionRefusal = "other-connection" | "shared-chat";

/**
 * Why a call may not run on this connection, or null. A battery that checks with a
 * person's own key speaks for that person's connection alone. On a team's
 * connection the same call can reach other data and other people: a new file
 * that the check calls private would land where the whole team reads. A person
 * without a connection of their own may use another one only where a shared key
 * checks their calls, and that check knows no account is theirs. The check
 * also calls a result private to that person, so it must not land in a chat
 * that other people read.
 */
export async function connectionRefusal(params: {
  organizationId: string | null | undefined;
  catalogId: string;
  mcpServerId: string;
  userId: string | undefined;
  /** The chat that shows the result, for a call from the product's own chat. */
  chatId?: string;
}): Promise<ConnectionRefusal | null> {
  const { organizationId, catalogId, mcpServerId, userId, chatId } = params;
  // With Guardrails off, nothing checks the call.
  if (!(await GuardrailsDeploymentModel.isEnabled())) return null;
  // Batteries belong to an organization.
  if (!organizationId) return null;
  const checks = await personalChecks({ organizationId, catalogId });
  if (checks.length === 0) return null;
  if (!userId) return "other-connection";
  const connections = await personalConnections({ catalogId, userId });
  const own = connections.length === 1 ? connections[0] : null;
  const checked = own
    ? own.id === mcpServerId
    : checks.every(({ servesEveryone }) => servesEveryone);
  if (!checked) return "other-connection";
  if (chatId && !(await isPrivateChat({ chatId, userId, organizationId })))
    return "shared-chat";
  return null;
}

// === Internal ===

/** Whether only this person reads the chat. */
async function isPrivateChat(params: {
  chatId: string;
  userId: string;
  organizationId: string;
}): Promise<boolean> {
  const { chatId, userId, organizationId } = params;
  if (!z.uuid().safeParse(chatId).success) return false;
  const chat = await ConversationModel.getOwnedMeta({
    id: chatId,
    userId,
    organizationId,
  });
  return (
    !!chat && chat.origin === "user" && !chat.projectId && !chat.shareVisibility
  );
}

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
