import {
  type ChatMessage,
  ChatMessageMetadataSchema,
  type SupportedProvider,
} from "@archestra/shared";
import { getMcpCatalogPermissionChecker } from "@/auth/mcp-catalog-permissions";
import { getSkillPermissionChecker } from "@/auth/skill-permissions";
import { selectMCPGatewayToken } from "@/clients/chat-mcp-client";
import logger from "@/logging";
import {
  AgentModel,
  ExternalMcpSkillUsageEventModel,
  PluginSkillUsageEventModel,
} from "@/models";
import { reportSkillActivation } from "@/observability/metrics/skill";
import { getPluginSkill } from "@/plugins/plugin-skills";
import { agentActivationSkillPolicyService } from "@/services/agent-activation-skill-policy";
import { keepSkillsWithRequiredTools } from "@/services/agent-skill-required-tools";
import { activateExternalMcpSkill } from "@/services/external-mcp-skills";
import { activateSkillForUser } from "@/services/skill-user-activation";
import { formatExternalSkillActivation } from "@/skills/external-skill-activation";
import { formatPluginSkillActivation } from "@/skills/plugin-skill-activation";
import {} from "@/skills/skill-activation";
import { measureSkillContextTokens } from "@/skills/skill-context-tokens";
import { agentOwner } from "@/types";
import { spliceText } from "./augment-last-user-message";

type SkillInjectionParams = Parameters<
  typeof injectSkillActivationForLastMessage
>[0];

// A queue interruption may submit several consecutive user messages in one
// request. Activate each explicit skill with its own metadata and access checks.
export function injectSkillActivation(
  params: SkillInjectionParams,
): Promise<ChatMessage[]> {
  return injectPendingUserMessages(params, injectSkillActivationForLastMessage);
}

export function injectExternalMcpSkillActivation(
  params: SkillInjectionParams,
): Promise<ChatMessage[]> {
  return injectPendingUserMessages(
    params,
    injectExternalMcpSkillActivationForLastMessage,
  );
}

export function injectPluginSkillActivation(
  params: SkillInjectionParams,
): Promise<ChatMessage[]> {
  return injectPendingUserMessages(
    params,
    injectPluginSkillActivationForLastMessage,
  );
}

async function injectPendingUserMessages(
  params: SkillInjectionParams,
  inject: (
    params: SkillInjectionParams & { agentId: string | undefined },
  ) => Promise<ChatMessage[]>,
): Promise<ChatMessage[]> {
  if (params.messages.at(-1)?.role !== "user")
    return inject({ ...params, agentId: params.agentId });
  const start =
    params.messages.findLastIndex((message) => message.role !== "user") + 1;
  let messages = params.messages;
  // oxlint-disable-next-line oxc/no-accumulating-spread -- the loop copies the list only when an entry changes, so the caller's array is never mutated
  for (let index = start; index < messages.length; index++) {
    const activated = await inject({
      ...params,
      agentId: params.agentId,
      messages: messages.slice(0, index + 1),
    });
    if (activated[index] !== messages[index]) {
      messages = [...messages];
      messages[index] = activated[index];
    }
  }
  return messages;
}

/**
 * When the last user message was sent via a skill slash command, prepend the
 * skill's activation block to its text so the model receives the skill's
 * instructions directly — no reliance on the model calling `load_skill`.
 * An agent-designated skill (SKILL.md `agent`) gets a delegation directive
 * instead: the model is told to run it via its `skill__<slug>` tool.
 *
 * Returns a shallow copy with the block applied; the original `messages` (used
 * for persistence and the visible bubble) are left untouched. If the org flag
 * is off, the metadata is absent, the user lacks `skill:read`, or the skill
 * cannot be resolved or accessed by the user (per its scope), the input is
 * returned unchanged.
 */
async function injectSkillActivationForLastMessage({
  messages,
  organizationId,
  userId,
  agentId,
  conversationId,
  provider,
  model,
}: {
  messages: ChatMessage[];
  organizationId: string;
  userId: string;
  /** The conversation's agent — gates the sandbox hint on tool assignment. */
  agentId?: string;
  /** Conversation the skill is activated in — pins/reads the mounted version. */
  conversationId: string | undefined;
  /** Resolved turn provider/model, so the injected block is measured on this model's tokenizer. */
  provider: SupportedProvider;
  model: string;
}): Promise<ChatMessage[]> {
  const lastUserIndex = messages.findLastIndex(
    (message) => message.role === "user",
  );
  if (lastUserIndex === -1) {
    return messages;
  }

  const userMessage = messages[lastUserIndex];
  const skillRef = ChatMessageMetadataSchema.safeParse(userMessage.metadata)
    .data?.skill;
  if (!skillRef) {
    return messages;
  }

  const activation = await activateSkillForUser({
    skillId: skillRef.id,
    organizationId,
    userId,
    agentId,
    conversationId,
    provider,
    model,
    activationType: "slash_command",
  });
  if (activation.status !== "activated") {
    logger.warn(
      {
        organizationId,
        userId,
        skillId: skillRef.id,
        reason: activation.status,
      },
      "[Skills] Slash-command skill not activated; sending message unchanged",
    );
    return messages;
  }

  const next = [...messages];
  next[lastUserIndex] = spliceText(userMessage, activation.block, "prepend");
  return next;
}

async function injectExternalMcpSkillActivationForLastMessage({
  messages,
  organizationId,
  userId,
  agentId,
  conversationId,
  provider,
  model,
}: {
  messages: ChatMessage[];
  organizationId: string;
  userId: string;
  agentId: string | undefined;
  conversationId: string | undefined;
  provider: SupportedProvider;
  model: string;
}): Promise<ChatMessage[]> {
  if (agentId === undefined) return messages;
  const lastUserIndex = messages.findLastIndex(
    (message) => message.role === "user",
  );
  if (lastUserIndex === -1) return messages;

  const userMessage = messages[lastUserIndex];
  const metadata = ChatMessageMetadataSchema.safeParse(
    userMessage.metadata,
  ).data;
  const skillRef = metadata?.externalMcpSkill;
  if (!skillRef || metadata.skill) return messages;

  const skillChecker = await getSkillPermissionChecker({
    userId,
    organizationId,
  });
  if (!skillChecker.canRead) return messages;

  const [{ isAdmin: isMcpServerAdmin }, environmentId, gatewayToken] =
    await Promise.all([
      getMcpCatalogPermissionChecker({ userId, organizationId }),
      AgentModel.findEnvironmentId(agentId),
      selectMCPGatewayToken(agentId, userId, organizationId),
    ]);

  try {
    const live = await activateExternalMcpSkill({
      // The conversation is the session: its turns keep one version.
      pinScope: conversationId
        ? {
            organizationId,
            agentId,
            principal: userId,
            sessionKey: conversationId,
          }
        : null,
      id: skillRef.id,
      mcpServerId: skillRef.mcpServerId,
      userId,
      organizationId,
      isMcpServerAdmin,
      environmentId,
      owner: agentOwner(agentId),
      tokenAuth: gatewayToken
        ? {
            tokenId: gatewayToken.tokenId,
            teamId: gatewayToken.teamId,
            isOrganizationToken: gatewayToken.isOrganizationToken,
            serviceAccountId: gatewayToken.serviceAccountId,
            organizationId,
            isUserToken: gatewayToken.isUserToken,
            userId,
          }
        : undefined,
    });
    if (!live || live.uri !== skillRef.uri) return messages;
    // Attaching a skill is loading it: the same tools must be callable.
    const [usable] = await keepSkillsWithRequiredTools({
      skills: [{ skill: live }],
      agentId,
      userId,
      organizationId,
    });
    if (!usable) return messages;
    if (
      !(await agentActivationSkillPolicyService.isReferenceAllowed({
        agentId,
        reference: {
          source: "external_mcp",
          mcpServerId: live.mcpServerId,
          uri: live.uri,
        },
      }))
    ) {
      return messages;
    }

    const activationBlock = formatExternalSkillActivation(live);
    const contextTokens = measureSkillContextTokens({
      block: activationBlock,
      provider,
      model,
    });
    ExternalMcpSkillUsageEventModel.recordUsage({
      mcpServerId: live.mcpServerId,
      uri: live.uri,
      userId,
      sessionId: conversationId ?? null,
      agentId,
      manifestDigest: live.manifestDigest,
      contextTokens,
    });
    reportSkillActivation({
      activationType: "chat_attachment",
      contextTokens,
    });

    const next = [...messages];
    next[lastUserIndex] = spliceText(userMessage, activationBlock, "prepend");
    return next;
  } catch (error) {
    logger.warn(
      { error, organizationId, mcpServerId: skillRef.mcpServerId },
      "[Skills] External MCP Skill attachment could not be activated",
    );
    return messages;
  }
}

async function injectPluginSkillActivationForLastMessage({
  messages,
  organizationId,
  userId,
  agentId,
  conversationId,
  provider,
  model,
}: {
  messages: ChatMessage[];
  organizationId: string;
  userId: string;
  agentId?: string;
  conversationId: string | undefined;
  provider: SupportedProvider;
  model: string;
}): Promise<ChatMessage[]> {
  const lastUserIndex = messages.findLastIndex(
    (message) => message.role === "user",
  );
  if (lastUserIndex === -1) return messages;
  const userMessage = messages[lastUserIndex];
  const metadata = ChatMessageMetadataSchema.safeParse(
    userMessage.metadata,
  ).data;
  const skillRef = metadata?.pluginSkill;
  if (!skillRef || metadata.skill || metadata.externalMcpSkill) return messages;
  const skillChecker = await getSkillPermissionChecker({
    userId,
    organizationId,
  });
  if (!skillChecker.canRead) return messages;
  try {
    const live = await getPluginSkill({
      pluginId: skillRef.pluginId,
      skillPath: skillRef.skillPath,
      userId,
      organizationId,
    });
    if (!live || live.name !== skillRef.name) return messages;
    if (
      agentId !== undefined &&
      !(await agentActivationSkillPolicyService.isReferenceAllowed({
        agentId,
        reference: {
          source: "plugin",
          pluginId: live.pluginId,
          skillPath: live.skillPath,
        },
      }))
    ) {
      return messages;
    }
    const activationBlock = formatPluginSkillActivation(live);
    const contextTokens = measureSkillContextTokens({
      block: activationBlock,
      provider,
      model,
    });
    PluginSkillUsageEventModel.recordUsage({
      pluginId: live.pluginId,
      skillPath: live.skillPath,
      userId,
      sessionId: conversationId ?? null,
      contextTokens,
    });
    reportSkillActivation({
      activationType: "chat_attachment",
      contextTokens,
    });
    const next = [...messages];
    next[lastUserIndex] = spliceText(userMessage, activationBlock, "prepend");
    return next;
  } catch (error) {
    logger.warn(
      { error, organizationId, pluginId: skillRef.pluginId },
      "[Skills] Plugin Skill attachment could not be activated",
    );
    return messages;
  }
}
