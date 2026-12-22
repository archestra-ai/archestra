import { assertNotManaged } from "@/auth/iac-managed-lock";
import { ChatOpsConfigModel, ScheduleTriggerModel } from "@/models";

/**
 * Deleting a project or agent takes what it holds with it: a project its
 * schedules, an agent the schedules that run it and its Slack bot. When one of
 * those is managed as code, an interactive caller's delete (or permanent
 * delete) of the parent is refused, naming the child, so the code removes it
 * first. Service accounts and internal work pass, as with every lock check.
 */

export async function assertProjectHoldsNothingManaged(params: {
  organizationId: string;
  projectId: string;
}): Promise<void> {
  await assertNotManaged({
    organizationId: params.organizationId,
    kind: "schedule",
    ids: await ScheduleTriggerModel.findIdsBy({ projectId: params.projectId }),
    refusedBecause: (label) =>
      `This project holds a schedule managed as code (label ${label}), which deleting the project would remove. Remove the schedule from the code first.`,
  });
}

export async function assertAgentHoldsNothingManaged(params: {
  organizationId: string;
  agentId: string;
}): Promise<void> {
  await assertNotManaged({
    organizationId: params.organizationId,
    kind: "schedule",
    ids: await ScheduleTriggerModel.findIdsBy({ agentId: params.agentId }),
    refusedBecause: (label) =>
      `A schedule managed as code (label ${label}) runs this agent, and deleting the agent would remove it. Remove the schedule from the code first.`,
  });
  await assertSlackAgentBotNotManaged({
    ...params,
    refusedBecause: (label) =>
      `This agent's Slack bot is managed as code (label ${label}), and deleting the agent would remove it. Remove the bot from the code first.`,
  });
}

/**
 * The lock on an agent's Slack bot. Its labels are keyed by the agent and
 * live apart from the bot's config, so they count only while the bot exists:
 * labels left behind by a removal that failed halfway lock nothing, and every
 * path that makes a new bot replaces them.
 */
export async function assertSlackAgentBotNotManaged(params: {
  organizationId: string;
  agentId: string;
  refusedBecause?: (label: string) => string;
}): Promise<void> {
  const bots = await ChatOpsConfigModel.getSlackAgentBots();
  if (!bots.some((bot) => bot.agentId === params.agentId)) return;
  await assertNotManaged({
    organizationId: params.organizationId,
    kind: "slackAgentBot",
    ids: [params.agentId],
    refusedBecause: params.refusedBecause,
  });
}
