"use client";

import {
  parseFullToolName,
  TOOL_READ_CHANNEL_MESSAGES_SHORT_NAME,
} from "@archestra/shared";
import { InfoIcon } from "lucide-react";
import { InlineNotice, InlineNoticeText } from "@/components/ui/inline-notice";
import { useProfile } from "@/lib/agent.query";
import { useProfileToolsWithIds } from "@/lib/chat/chat.query";

/**
 * Says who can read through the agent's bot. The channel tools act with the
 * bot's own access, as a shared MCP install does, so anyone who can use the
 * agent reaches every channel the bot is in, private ones too. Shown only
 * once the agent can read: the read tool is assigned, or it is on Auto tools.
 */
export function AgentChannelAccessNote({
  agentId,
  children,
}: {
  agentId: string;
  children: React.ReactNode;
}) {
  const agent = useProfile(agentId);
  const tools = useProfileToolsWithIds(agentId, {
    enabled: agent.data ? !agent.data.accessAllTools : false,
  });
  const canRead =
    agent.data?.accessAllTools ||
    (tools.data ?? []).some(
      (tool) =>
        parseFullToolName(tool.name).toolName ===
        TOOL_READ_CHANNEL_MESSAGES_SHORT_NAME,
    );
  if (!canRead) return null;
  return (
    <InlineNotice variant="neutral" plain className="bg-transparent">
      <InfoIcon />
      <InlineNoticeText>{children}</InlineNoticeText>
    </InlineNotice>
  );
}
