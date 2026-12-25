import type {
  ClientFilter,
  CursorQuery,
  InteractionSource,
} from "@archestra/shared";
import { serviceAccountIdFromUserId } from "@/auth/service-account-user-id";
import { userHasPermission } from "@/auth/utils";
import type { CursorPaginatedResult } from "@/database/utils/pagination";
import {
  InteractionModel,
  KnowledgeBaseConnectorModel,
  LlmProviderApiKeyModel,
  McpToolCallModel,
  VirtualApiKeyModel,
} from "@/models";
import { ApiError, type SessionSummary } from "@/types";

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

/**
 * The LLM proxy session list as the caller may see it.
 *
 * - `log:read` lists the caller's own sessions; with `log:admin`, every
 *   session in the organization.
 * - `log:read-metadata` alone lists the caller's own sessions with the
 *   previews and titles withheld: usage and outcomes, no content.
 *
 * A service account's own rows are the ones it ran under (`service_account_id`),
 * since it has no user row. Tool outcomes are counted when the request names a
 * session or a run; listing every session would read every one's tool calls.
 */
export async function listLlmProxyLogSessions(params: {
  userId: string;
  organizationId: string;
  cursorQuery: CursorQuery;
  filters: {
    profileId?: string;
    userId?: string;
    source?: InteractionSource;
    client?: ClientFilter;
    sessionId?: string;
    runId?: string;
    sessionOrRunId?: string;
    startDate?: Date;
    endDate?: Date;
  };
}): Promise<CursorPaginatedResult<SessionSummary>> {
  const { userId, organizationId, filters } = params;
  const [canReadContent, canSeeAll] = await Promise.all([
    userHasPermission(userId, organizationId, "log", "read"),
    canSeeAllLlmProxyLogs({ userId, organizationId }),
  ]);
  const metadataOnly = !canReadContent;
  const ownServiceAccountId = serviceAccountIdFromUserId(userId) ?? undefined;
  const own =
    canSeeAll && !metadataOnly
      ? undefined
      : ownServiceAccountId
        ? { serviceAccountId: ownServiceAccountId }
        : { userId };

  const result = await InteractionModel.getSessionsCursor(
    params.cursorQuery,
    undefined,
    undefined,
    {
      ...filters,
      organizationId,
      userId: own ? own.userId : filters.userId,
      serviceAccountId: own?.serviceAccountId,
    },
  );

  const countTools = Boolean(
    filters.sessionId || filters.runId || filters.sessionOrRunId,
  );
  const data = await Promise.all(
    result.data.map(async (session) => {
      const withheld = metadataOnly
        ? {
            lastUserMessagePreview: null,
            conversationTitle: null,
            claudeCodeTitle: null,
          }
        : {};
      const sessionKey = session.sessionId ?? session.interactionId;
      if (!countTools || !sessionKey) return { ...session, ...withheld };
      const scope = {
        organizationId,
        runId: filters.runId,
        ownUserId: own?.userId,
        ownServiceAccountId: own?.serviceAccountId,
      };
      const [outcomes, blocked] = await Promise.all([
        McpToolCallModel.countToolOutcomes({ ...scope, sessionId: sessionKey }),
        InteractionModel.countBlockedToolCalls({ ...scope, sessionKey }),
      ]);
      return {
        ...session,
        ...withheld,
        toolCalls: {
          total:
            outcomes.succeeded + outcomes.failed + outcomes.unknown + blocked,
          succeeded: outcomes.succeeded,
          failed: outcomes.failed,
          blocked,
        },
      };
    }),
  );
  return { ...result, data };
}
