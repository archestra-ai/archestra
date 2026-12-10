"use client";

import {
  ARCHESTRA_MCP_CATALOG_ID,
  parseFullToolName,
  TOOL_POST_CHANNEL_MESSAGE_SHORT_NAME,
  TOOL_READ_CHANNEL_MESSAGES_SHORT_NAME,
} from "@archestra/shared";
import { KeyRound } from "lucide-react";
import { useMemo } from "react";
import { Button } from "@/components/ui/button";
import {
  InlineNotice,
  InlineNoticeBody,
  InlineNoticeText,
} from "@/components/ui/inline-notice";
import { useBulkAssignTools } from "@/lib/agent-tools.query";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useProfileToolsWithIds } from "@/lib/chat/chat.query";
import { useSlackAgentBots } from "@/lib/chatops/chatops-config.query";
import { useAllChatOpsBindings } from "@/lib/chatops/chatops.query";
import { useCatalogTools } from "@/lib/mcp/internal-mcp-catalog.query";

const CHANNEL_TOOLS = [
  {
    shortName: TOOL_POST_CHANNEL_MESSAGE_SHORT_NAME,
    title: "Post Channel Message",
    verb: "post",
  },
  {
    shortName: TOOL_READ_CHANNEL_MESSAGES_SHORT_NAME,
    title: "Read Channel Messages",
    verb: "read",
  },
] as const;

/**
 * A notice for an agent with channels that lacks the tools to post or read
 * there without being mentioned, in the same strip the project page uses for
 * a connection to reconnect. A new Slack or Jira bot brings them, but bots
 * made before that, Telegram groups, and an admin's removal leave them out.
 * Agents on Auto tools reach every tool unassigned, so callers skip them.
 */
export function AgentChannelToolsNotice(props: {
  agentId: string;
  canAssign: boolean;
}) {
  // Channel assignments are organization settings: without reading them
  // there is no telling whether the agent has any.
  const { data: canReadChannels } = useHasPermissions({
    organizationSettings: ["read"],
  });
  return canReadChannels ? <ChannelToolsBanner {...props} /> : null;
}

function ChannelToolsBanner({
  agentId,
  canAssign,
}: {
  agentId: string;
  canAssign: boolean;
}) {
  const hasChannels = useAgentHasToolChannels(agentId);
  const assigned = useProfileToolsWithIds(agentId, { enabled: hasChannels });
  const missing = useMemo(() => {
    if (!hasChannels || !assigned.data) return [];
    const names = new Set(
      assigned.data.map((tool) => parseFullToolName(tool.name).toolName),
    );
    return CHANNEL_TOOLS.filter((tool) => !names.has(tool.shortName));
  }, [hasChannels, assigned.data]);
  const catalogTools = useCatalogTools(
    canAssign && missing.length > 0 ? ARCHESTRA_MCP_CATALOG_ID : null,
  );
  const assign = useBulkAssignTools();

  if (missing.length === 0) return null;
  const toolIds = missing.flatMap((tool) => {
    const match = catalogTools.data?.find(
      (candidate) =>
        parseFullToolName(candidate.name).toolName === tool.shortName,
    );
    return match ? [match.id] : [];
  });

  const assignable = canAssign && toolIds.length === missing.length;
  return (
    <InlineNotice>
      <KeyRound />
      <InlineNoticeBody>
        <span className="font-medium">
          {missing.length === 1
            ? `${missing[0].title} isn't assigned`
            : "Channel tools aren't assigned"}
        </span>
        <InlineNoticeText>
          {`It only answers when someone mentions it, and can't ${missing.map((tool) => tool.verb).join(" or ")} in its channels on its own.`}
        </InlineNoticeText>
      </InlineNoticeBody>
      {assignable && (
        <Button
          type="button"
          size="xs"
          variant="outline"
          className="ml-auto shrink-0 bg-background"
          disabled={assign.isPending}
          onClick={() =>
            assign.mutate({
              assignments: toolIds.map((toolId) => ({ agentId, toolId })),
            })
          }
        >
          {assign.isPending ? "Assigning…" : "Assign"}
        </Button>
      )}
    </InlineNotice>
  );
}

/**
 * Whether the agent has channels the tools work in: its own Slack bot, or
 * Jira projects or Telegram groups assigned to it.
 */
function useAgentHasToolChannels(agentId: string) {
  const bindings = useAllChatOpsBindings();
  const slackBots = useSlackAgentBots({ quiet: true });
  if (slackBots.data?.bots.some((bot) => bot.agentId === agentId)) return true;
  return (bindings.data?.bindings ?? []).some(
    (binding) =>
      binding.agentId === agentId &&
      (binding.provider === "jira" || binding.provider === "telegram") &&
      !binding.isDm,
  );
}
