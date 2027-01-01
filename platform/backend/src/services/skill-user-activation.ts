import {
  SKILL_TOOL_PREFIX,
  type SupportedProvider,
  slugify,
} from "@archestra/shared";
import { getSkillPermissionChecker } from "@/auth/skill-permissions";
import logger from "@/logging";
import {
  AgentModel,
  SkillEnvironmentModel,
  SkillModel,
  SkillTeamModel,
  SkillVersionModel,
} from "@/models";
import { reportSkillActivation } from "@/observability/metrics/skill";
import { agentActivationSkillPolicyService } from "@/services/agent-activation-skill-policy";
import { skillVisibleInEnvironment } from "@/services/environments/environment-isolation";
import { ResourcePermissions } from "@/services/resource-permissions";
import {
  buildSkillActivationPromptContext,
  escapeXmlAttr,
  formatSkillActivation,
  neutralizeFrameTags,
} from "@/skills/skill-activation";
import { measureSkillContextTokens } from "@/skills/skill-context-tokens";
import { isSkillSandboxAvailableForAgent } from "@/skills/skill-sandbox-availability";
import { resolveActivationVersion } from "@/skills/skill-version-resolution";
import type { Skill } from "@/types";

/**
 * Why a skill a person named was not activated for them. Every reason is a
 * rule the skills API and the skill tools enforce too, so naming a skill
 * through a command never reaches further than opening it would.
 */
export type SkillActivationRefusal =
  /** No such skill in the organization. */
  | "not_found"
  /** The person lacks `skill:read`, or the skill is not shared with them. */
  | "forbidden"
  /** The skill belongs to another environment than the agent's. */
  | "outside_environment"
  /** The agent's skill policy leaves the skill out. */
  | "blocked_by_agent"
  /** The skill has no version to load. */
  | "unavailable";

/**
 * Activate a skill a person named explicitly: a slash command in chat, or a
 * command typed after mentioning an agent's bot in Slack or MS Teams.
 *
 * Returns the block to put in front of their message, so the model receives
 * the skill's instructions directly instead of having to call `load_skill`. An
 * agent-designated skill (SKILL.md `agent`) yields a delegation directive
 * instead: the model is told to run it through its `skill__<slug>` tool.
 */
export async function activateSkillForUser(params: {
  skillId: string;
  organizationId: string;
  userId: string;
  /** The answering agent: scopes the skill to its environment and skill policy. */
  agentId?: string;
  /** Conversation the skill is activated in — pins/reads the mounted version. */
  conversationId: string | undefined;
  /** The model serving the turn, when known; measures the block's tokens. */
  provider?: SupportedProvider;
  model?: string;
  activationType: "slash_command" | "chatops_command";
}): Promise<
  | { status: "activated"; block: string; skill: Skill }
  | { status: SkillActivationRefusal }
> {
  const {
    skillId,
    organizationId,
    userId,
    agentId,
    conversationId,
    provider,
    model,
    activationType,
  } = params;
  const skill = await SkillModel.findById(skillId);
  if (!skill || skill.organizationId !== organizationId) {
    logger.warn(
      { organizationId, skillId },
      "[Skills] Named skill not found for org",
    );
    return { status: "not_found" };
  }

  // Enforce RBAC — a slash command must not bypass the `skill:read` gate that
  // guards the skills API and the MCP skill tools.
  const checker = await getSkillPermissionChecker({ userId, organizationId });
  if (!checker.canRead) {
    logger.warn(
      { organizationId, userId, skillId: skill.id },
      "[Skills] User lacks skill:read for the named skill",
    );
    return { status: "forbidden" };
  }

  // Enforce the skill's scope on top of the read gate.
  const hasAccess = await SkillTeamModel.userHasSkillAccess({
    organizationId,
    userId,
    skill,
  });
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  const effective = await ResourcePermissions.getEffective({
    organizationId,
    userId,
    resource: "skill",
    scope: skill.id,
  });
  // SPDX-SnippetEnd
  const canUse = effective.grants.some(
    (grant) =>
      grant.action === "use" &&
      (grant.scope === "*" || grant.scope === skill.id),
  );
  if (!hasAccess || !canUse) {
    logger.warn(
      { organizationId, userId, skillId: skill.id },
      "[Skills] User lacks access to slash-command skill",
    );
    return { status: "forbidden" };
  }

  // Skills are environment-scoped like tools and connectors: a slash command
  // must not activate a skill from another environment (skills with no
  // environment assignments and built-in skills are visible everywhere).
  if (agentId !== undefined) {
    const [environmentId, environmentIdsBySkill] = await Promise.all([
      AgentModel.findEnvironmentId(agentId),
      SkillEnvironmentModel.getEnvironmentIdsForSkills([skill.id]),
    ]);
    const skillEnvironments = {
      sourceType: skill.sourceType,
      environmentIds: environmentIdsBySkill.get(skill.id) ?? [],
    };
    if (!skillVisibleInEnvironment(skillEnvironments, environmentId)) {
      logger.warn(
        { organizationId, agentId, skillId: skill.id },
        "[Skills] Slash-command skill is outside the agent's environment",
      );
      return { status: "outside_environment" };
    }
    if (
      !(await agentActivationSkillPolicyService.isReferenceAllowed({
        agentId,
        reference: { source: "native", skillId: skill.id },
      }))
    ) {
      return { status: "blocked_by_agent" };
    }
  }

  // An agent-designated skill runs in its subagent, not inline: instead of the
  // instructions, prepend a directive to call the skill's `skill__<slug>`
  // delegation tool (advertised whenever the designated agent resolves for
  // this caller). The dispatch path renders the instructions for the subagent.
  if (skill.agentName !== null) {
    const toolName = `${SKILL_TOOL_PREFIX}${slugify(skill.name)}`;
    logger.info(
      { organizationId, skillName: skill.name, agentName: skill.agentName },
      "[Skills] Agent-designated skill activated by command; injecting delegation directive",
    );
    return {
      status: "activated",
      skill,
      block:
        `<skill_delegation skill="${escapeXmlAttr(skill.name)}" agent="${escapeXmlAttr(skill.agentName)}">\n` +
        `This skill runs in the "${neutralizeFrameTags(skill.agentName)}" subagent. Call the \`${toolName}\` ` +
        "tool now, passing the user's request below as `message` — the " +
        "subagent receives the skill's instructions automatically and " +
        "returns the result. Do not attempt the skill's task yourself. If " +
        `\`${toolName}\` is not in your tools list, tell the user the ` +
        "skill's designated agent is not available to them.\n" +
        "</skill_delegation>",
    };
  }

  const canRunSandbox = await isSkillSandboxAvailableForAgent({
    userId,
    organizationId,
    agentId,
  });

  // resolve the effective version and pin it by mounting (shared with
  // load_skill), so the injected block, the mounted bytes, and a later
  // load_skill file read all expose the same version.
  const activation = await resolveActivationVersion({
    skill,
    organizationId,
    userId,
    conversationId,
    canRunSandbox,
  });
  if (!activation) {
    return { status: "unavailable" };
  }
  const { version, mounted } = activation;
  const files = await SkillVersionModel.findFiles(version.id);

  const activationBlock = formatSkillActivation({
    skill: {
      name: skill.name,
      content: version.content,
      compatibility: skill.compatibility,
      allowedTools: skill.allowedTools,
      templated: skill.templated,
    },
    version: version.version,
    files,
    // only claim sandbox runnability when this skill actually holds the mount.
    canRunSandbox: mounted,
    promptContext: skill.templated
      ? await buildSkillActivationPromptContext({ userId, organizationId })
      : null,
  });

  // an inline slash-command activation counts one use; the agent-designated
  // branch above doesn't — its use is counted at delegation dispatch. The
  // conversation id is also the interaction session id every turn of this chat
  // is recorded under, which is what makes the activation's spend attributable.
  const contextTokens = measureSkillContextTokens({
    block: activationBlock,
    provider,
    model,
  });
  SkillModel.recordUsage({
    skillId: skill.id,
    userId,
    sessionId: conversationId ?? null,
    contextTokens,
  });
  reportSkillActivation({ activationType, contextTokens });
  logger.info(
    {
      organizationId,
      skillName: skill.name,
      version: version.version,
      mounted,
      fileCount: files.length,
      contextTokens,
    },
    "[Skills] Skill activated by command",
  );

  return { status: "activated", block: activationBlock, skill };
}
