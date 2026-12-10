"use client";

import {
  ARCHESTRA_MCP_CATALOG_ID,
  parseFullToolName,
  TOOL_POST_CHANNEL_MESSAGE_SHORT_NAME,
  TOOL_READ_CHANNEL_MESSAGES_SHORT_NAME,
} from "@archestra/shared";
import { TriangleAlert } from "lucide-react";
import { useMemo } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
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
 * A banner for an agent with channels that lacks the tools to post or read
 * there without being mentioned. A new Slack or Jira bot brings them, but bots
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

  return (
    <Alert variant="warning">
      <TriangleAlert className="h-4 w-4" />
      <AlertTitle>
        It can&apos;t {missing.map((tool) => tool.verb).join(" or ")} in its
        channels on its own
      </AlertTitle>
      <AlertDescription className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <span>
          {missing.map((tool) => tool.title).join(" and ")}{" "}
          {missing.length === 1 ? "isn't" : "aren't"} assigned, so it only
          answers when someone mentions it.
        </span>
        {canAssign && toolIds.length === missing.length && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={assign.isPending}
            onClick={() =>
              assign.mutate({
                assignments: toolIds.map((toolId) => ({ agentId, toolId })),
              })
            }
          >
            {assign.isPending
              ? "Assigning…"
              : missing.length === 1
                ? "Assign tool"
                : "Assign tools"}
          </Button>
        )}
      </AlertDescription>
    </Alert>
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
