import { userHasPermission } from "@/auth/utils";
import {
  InteractionModel,
  KnowledgeBaseConnectorModel,
  LlmProviderApiKeyModel,
  VirtualApiKeyModel,
} from "@/models";
import { ApiError } from "@/types";

/**
 * Whether the caller sees every member's LLM proxy logs (log:admin) or only
 * the ones attributed to them.
 */
export const canSeeAllLlmProxyLogs = (params: {
  userId: string;
  organizationId: string;
}): Promise<boolean> =>
  userHasPermission(params.userId, params.organizationId, "log", "admin");

/** One LLM proxy log the caller may see, with the names it refers to. */
export async function getLlmProxyLog(params: {
  id: string;
  userId: string;
  organizationId: string;
}) {
  const { id, userId, organizationId } = params;
  const interaction = await InteractionModel.findById({ id, organizationId });

  if (!interaction) {
    throw new ApiError(404, "Interaction not found");
  }

  // Own-logs view: a row attributed to someone else (or to nobody — no
  // X-Archestra-User-Id) does not exist for this caller. 404, not 403,
  // so existence is not disclosed.
  if (
    !(await canSeeAllLlmProxyLogs({ userId, organizationId })) &&
    interaction.userId !== userId
  ) {
    throw new ApiError(404, "Interaction not found");
  }

  // Enrich knowledge-base interactions with their connector metadata.
  const connector = interaction.connectorId
    ? await KnowledgeBaseConnectorModel.findById(interaction.connectorId)
    : null;

  // Name the virtual key(s) this request authenticated with. `auth_method`
  // alone says only that *a* virtual key was used, which is the least
  // useful half of the answer when per-user attribution is the reason the
  // key exists. Scoped to the caller's organization so a stale id can
  // never surface a name across a tenant boundary.
  const virtualKeys = await VirtualApiKeyModel.findSummariesByIds({
    ids: [interaction.virtualKeyId, interaction.passthroughVirtualKeyId].filter(
      (keyId): keyId is string => keyId !== null,
    ),
    organizationId,
  });

  const copilotCredentialSource =
    interaction.providerApiKeyId &&
    interaction.type.startsWith("github-copilot:")
      ? ((
          await LlmProviderApiKeyModel.findCopilotCredentialSources([
            interaction.providerApiKeyId,
          ])
        ).get(interaction.providerApiKeyId) ?? null)
      : null;

  return {
    ...interaction,
    copilotCredentialSource,
    connectorName: connector?.name ?? null,
    virtualKey: interaction.virtualKeyId
      ? (virtualKeys.get(interaction.virtualKeyId) ?? null)
      : null,
    passthroughVirtualKey: interaction.passthroughVirtualKeyId
      ? (virtualKeys.get(interaction.passthroughVirtualKeyId) ?? null)
      : null,
  };
}
