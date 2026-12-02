import {
  findModelProviderNameClashes,
  type ModelProviderOverrides,
  modelProviderNameClashMessage,
} from "@archestra/shared";
import type { z } from "zod";
import { OrganizationModel } from "@/models";
import AgentRuntimeTemplateModel from "@/models/agent-runtime-template";
import type { UpdateIntegrationSettingsSchema } from "@/types";
import { ApiError, type Organization } from "@/types";

/**
 * The integration settings group of the organization, for the organization
 * route and the built-in tool alike. It sits with the agents because hiding a
 * messaging channel restarts the chat channel bots.
 */
/**
 * Two providers shown under one name cannot be told apart in a picker. A name
 * the organization already stores is left alone, so a clash saved before this
 * rule does not stop an unrelated change to the provider settings.
 */
function assertModelProviderNamesAreDistinct(params: {
  overrides: ModelProviderOverrides;
  /** The organization as stored when the check runs. */
  stored: Organization | null;
}): void {
  const [clash] = findModelProviderNameClashes(
    params.overrides,
    params.stored?.modelProviderOverrides ?? null,
  );
  if (clash) throw new ApiError(400, modelProviderNameClashMessage(clash));
}

/** Hide or relabel built-in integrations; hidden messaging channels stop. */
export async function updateIntegrationSettings(params: {
  organizationId: string;
  body: z.infer<typeof UpdateIntegrationSettingsSchema>;
}) {
  const { organizationId, body } = params;
  // Provider names live in one settings document, so no index can keep
  // them distinct. They are checked here, and once more against the
  // stored document while its row is locked: a name counts as "already
  // stored" only if it still is when this save writes.
  const { modelProviderOverrides } = body;
  const validate = modelProviderOverrides
    ? (stored: Organization | null) =>
        assertModelProviderNamesAreDistinct({
          overrides: modelProviderOverrides,
          stored,
        })
    : undefined;
  validate?.(await OrganizationModel.getById(organizationId));
  const organization =
    body.popularAgentOverrides !== undefined
      ? await AgentRuntimeTemplateModel.updateIntegrationSettings({
          organizationId,
          data: body,
          validate,
        })
      : validate
        ? await OrganizationModel.patchAfterLockedCheck({
            id: organizationId,
            data: body,
            validate,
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
