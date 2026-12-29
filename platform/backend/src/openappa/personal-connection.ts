import { z } from "zod";
import ConversationModel from "@/models/conversation";
import GuardrailsDeploymentModel from "@/models/guardrails-deployment";
import OpenAppaBatteryInstallModel from "@/models/openappa-battery-install";
import OpenAppaEffectivePolicyModel from "@/models/openappa-effective-policy";
import { deployedFromRow } from "./battery-target";
import { enforcedOn } from "./composition-view";
import { openappaDeclarations } from "./declarations";
import { personalConnections } from "./personal-credential";

/** Whether a battery checks this server's calls with each person's own key. */
export async function checkedWithPersonalKey(params: {
  organizationId: string;
  catalogId: string;
}): Promise<boolean> {
  return (await personalChecks(params)).length > 0;
}

export type ConnectionRefusal =
  | "other-connection"
  | "several-connections"
  | "shared-chat"
  | "unreadable-battery";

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
  /**
   * The chat that shows the result. Null for a caller outside the product, which
   * has none. Undefined where nobody can say who reads the result, so the call
   * is refused.
   */
  chatId: string | null | undefined;
}): Promise<ConnectionRefusal | null> {
  const { organizationId, catalogId, mcpServerId, userId, chatId } = params;
  // With Guardrails off, nothing checks the call.
  if (!(await GuardrailsDeploymentModel.isEnabled())) return null;
  // Batteries belong to an organization.
  if (!organizationId) return null;
  const checks = await personalChecks({ organizationId, catalogId });
  if (checks.length === 0) return null;
  if (checks.includes("unreadable")) return "unreadable-battery";
  if (!userId) return "other-connection";
  const [own, ...others] = await personalConnections({ catalogId, userId });
  // Nothing says which of them the check speaks for.
  if (others.length > 0) return "several-connections";
  const checked = own
    ? own.id === mcpServerId
    : checks.every((check) => check === "each-or-shared-key");
  if (!checked) return "other-connection";
  if (chatId === null) return null;
  return chatId && (await isPrivateChat({ chatId, userId, organizationId }))
    ? null
    : "shared-chat";
}

/** What the agent is told about a call that may not run, and what the user can do. */
export function connectionRefusalText(
  refusal: ConnectionRefusal,
  server: string,
): string {
  switch (refusal) {
    case "other-connection":
      return `Nothing ran. Guardrails checks ${server} calls with the user's own account, and this call would use a different one. Tell the user to connect their own account to ${server} in MCP Registry, then ask again.`;
    case "several-connections":
      return `Nothing ran. The user has more than one connection of their own to ${server}, so Guardrails cannot tell which account to check. Tell the user to keep one and remove the others in MCP Registry, then ask again.`;
    case "shared-chat":
      return `Nothing ran. ${server} results are for the user alone, and this is not a private chat. Tell the user to ask again in a chat that is not shared and not in a project.`;
    case "unreadable-battery":
      return `Nothing ran. Guardrails could not load the battery that checks ${server} calls. Tell the user to ask an administrator to open Guardrails and fix the battery for ${server}.`;
  }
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

/**
 * Whose key each battery that governs a server checks its calls with, for those
 * that ask for each person's own. A battery the enforced policy holds, but whose
 * package cannot be read, may be one of them.
 */
async function personalChecks(params: {
  organizationId: string;
  catalogId: string;
}): Promise<Array<"each" | "each-or-shared-key" | "unreadable">> {
  const { organizationId, catalogId } = params;
  const [stored, installs] = await Promise.all([
    OpenAppaEffectivePolicyModel.findServed(organizationId),
    OpenAppaBatteryInstallModel.list(organizationId),
  ]);
  const checks = await Promise.all(
    enforcedOn({ stored, installs, catalogId }).map(async (install) => {
      // Its rules are not in the policy, so there is no check to speak of.
      if (install.status === "unavailable") return [];
      const battery = await openappaDeclarations.resolveInstalled({
        organizationId,
        name: install.name,
        packageHash: install.packageHash,
      });
      if (!battery) return ["unreadable" as const];
      const deployed = deployedFromRow(battery, install.target);
      if (deployed.principalCredentials.length === 0) return [];
      const servesEveryone = deployed.principalCredentials.every((variable) => {
        const shared = deployed.principalFallbacks[variable];
        return shared !== undefined && !!install.credentialBindings[shared];
      });
      return [
        servesEveryone ? ("each-or-shared-key" as const) : ("each" as const),
      ];
    }),
  );
  return checks.flat();
}
