import type { z } from "zod";
import { OrganizationModel } from "@/models";
import AgentRuntimeTemplateModel from "@/models/agent-runtime-template";
import type { UpdateIntegrationSettingsSchema } from "@/types";
import { ApiError } from "@/types";

/**
 * The integration settings group of the organization, for the organization
 * route and the built-in tool alike. It sits with the agents because hiding a
 * messaging channel restarts the chat channel bots.
 */

/** Hide or relabel built-in integrations; hidden messaging channels stop. */
export async function updateIntegrationSettings(params: {
  organizationId: string;
  body: z.infer<typeof UpdateIntegrationSettingsSchema>;
}) {
  const { organizationId, body } = params;
  const organization =
    body.popularAgentOverrides !== undefined
      ? await AgentRuntimeTemplateModel.updateIntegrationSettings({
          organizationId,
          data: body,
        })
      : await OrganizationModel.patch(organizationId, body);

  if (!organization) {
    throw new ApiError(404, "Organization not found");
  }

  // Hiding a messaging channel has to actually stop it: a Slack or Teams
  // bot left listening would keep answering after the admin switched the
  // channel off. The manager re-reads the overrides on initialize.
  if (body.messagingChannelOverrides !== undefined) {
    // Loaded here: the chat channel manager builds an A2A manager when it
    // loads, and a top-level import puts it in a cycle with the A2A manager
    // through the built-in tools.
    const { chatOpsManager } = await import("@/agents/chatops/chatops-manager");
    await chatOpsManager.reinitialize();
  }

  return organization;
}
