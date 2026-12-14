import {
  TOOL_POST_CHANNEL_MESSAGE_SHORT_NAME,
  TOOL_READ_CHANNEL_MESSAGES_SHORT_NAME,
} from "@archestra/shared";
import { ToolModel } from "@/models";

/**
 * What an agent's new bot of its own (Slack or Jira) brings: the tools to
 * read and post, unprompted, in its channels. Only a bot created from now on
 * gets them; an admin can remove them like any assigned tool, and later
 * updates to the bot do not bring them back.
 */
export async function grantAgentChannelTools(agentId: string): Promise<void> {
  await ToolModel.assignArchestraToolsByShortName(agentId, [
    TOOL_POST_CHANNEL_MESSAGE_SHORT_NAME,
    TOOL_READ_CHANNEL_MESSAGES_SHORT_NAME,
  ]);
}
