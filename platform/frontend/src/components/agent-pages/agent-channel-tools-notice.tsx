"use client";

import {
  ARCHESTRA_MCP_CATALOG_ID,
  parseFullToolName,
  TOOL_POST_CHANNEL_MESSAGE_SHORT_NAME,
  TOOL_READ_CHANNEL_MESSAGES_SHORT_NAME,
} from "@archestra/shared";
import { useMemo } from "react";
import { UnstyledButton } from "@/components/ui/unstyled-button";
import { useBulkAssignTools } from "@/lib/agent-tools.query";
import { useProfileToolsWithIds } from "@/lib/chat/chat.query";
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
 * Says when an agent with channels lacks the tools to post or read there
 * without being mentioned. A new Slack or Jira bot brings them, but bots
 * made before that, Telegram groups, and an admin's removal leave them out.
 */
export function AgentChannelToolsNotice({
  agentId,
  canAssign,
}: {
  agentId: string;
  canAssign: boolean;
}) {
  const assigned = useProfileToolsWithIds(agentId);
  const missing = useMemo(() => {
    if (!assigned.data) return [];
    const names = new Set(
      assigned.data.map((tool) => parseFullToolName(tool.name).toolName),
    );
    return CHANNEL_TOOLS.filter((tool) => !names.has(tool.shortName));
  }, [assigned.data]);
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
    <span className="text-amber-800 dark:text-amber-300">
      {missing.map((tool) => tool.title).join(" and ")}{" "}
      {missing.length === 1 ? "isn't" : "aren't"} assigned, so it can't{" "}
      {missing.map((tool) => tool.verb).join(" or ")} in these channels on its
      own.
      {canAssign && toolIds.length === missing.length && (
        <>
          {" "}
          <UnstyledButton
            className="font-medium underline underline-offset-2 disabled:opacity-60"
            disabled={assign.isPending}
            onClick={() =>
              assign.mutate({
                assignments: toolIds.map((toolId) => ({ agentId, toolId })),
              })
            }
          >
            {assign.isPending ? "Assigning…" : "Assign"}
          </UnstyledButton>
        </>
      )}
    </span>
  );
}
