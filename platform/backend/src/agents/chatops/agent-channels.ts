import type { TokenAuthContext } from "@/clients/mcp-client";
import logger from "@/logging";
import { AgentRunModel } from "@/models";
import { isAgentRunGatewayToken } from "@/services/agent-runtime/runtime-contract";
import {
  type AgentChannel,
  type AgentChannelMessage,
  AgentChannelRefusal,
  type ChatOpsProvider,
} from "@/types";
import { chatOpsManager } from "./chatops-manager";
import { errorMessage } from "./utils";

/**
 * An agent reading and posting in its own channels without a person's
 * message to answer: a scheduled run reporting to its channel, for example.
 *
 * Provider-neutral: each provider says which channels an agent may use and
 * how to post and read there (ChatOpsProvider.listAgentChannels and the two
 * methods after it). A provider joins by implementing them; one that cannot
 * read leaves `readAgentChannelMessages` out and reading is refused with
 * the reason.
 */

/**
 * Whether a call comes from a run of this agent, the only place these tools
 * work: a scheduled run, or an Agent Runtime run calling with the credential
 * minted for it. A run's OAuth token only works at its own agent's MCP URL;
 * a service account's per-run token is matched to the run. Chats with the
 * agent and MCP clients holding a person's own token are not runs.
 */
export async function isAgentOwnRun(params: {
  agentId: string;
  scheduleTriggerRunId?: string;
  delegationChain?: string;
  tokenAuth?: TokenAuthContext;
}): Promise<boolean> {
  if (params.scheduleTriggerRunId) {
    // Delegation carries the schedule ID for attribution. The executor starts
    // the chain with the agent the schedule actually invoked.
    return params.delegationChain?.split(":", 1)[0] === params.agentId;
  }
  const { tokenAuth } = params;
  if (isAgentRunGatewayToken(tokenAuth)) return true;
  if (!tokenAuth?.serviceAccountId || !tokenAuth.tokenId) return false;
  return AgentRunModel.isGatewayTokenOfAgentRun({
    tokenId: tokenAuth.tokenId,
    agentId: params.agentId,
  });
}

/** What the tools say when the call is not from one of the agent's runs. */
export const NOT_AN_AGENT_RUN =
  "Only this agent's own runs can use its channels, such as a scheduled run or an Agent Runtime run. To post or read from a chat, start a run of the agent.";

type Refusal = { ok: false; error: string };
type Located = { provider: ChatOpsProvider; channel: AgentChannel };

export type AgentChannelPostResult =
  | {
      ok: true;
      provider: string;
      channelId: string;
      channelName: string | null;
      messageId: string;
      threadId: string | null;
      permalink: string | null;
    }
  | Refusal;

export type AgentChannelReadResult =
  | {
      ok: true;
      provider: string;
      channelId: string;
      channelName: string | null;
      threadId: string | null;
      messages: AgentChannelMessage[];
      nextCursor: string | null;
    }
  | Refusal;

export async function postAsAgent(params: {
  agentId: string;
  channel: string;
  text: string;
  threadId?: string;
}): Promise<AgentChannelPostResult> {
  const located = await locateAgentChannel(params);
  if (!located.ok) return located;
  const { provider, channel } = located;
  if (!provider.postAgentChannelMessage) {
    return refuse(`${provider.displayName} does not support posting yet.`);
  }
  try {
    const posted = await provider.postAgentChannelMessage({
      channel,
      text: params.text,
      ...(params.threadId && { threadId: params.threadId }),
    });
    return {
      ok: true,
      provider: provider.providerId,
      channelId: channel.channelId,
      channelName: channel.name,
      ...posted,
    };
  } catch (error) {
    return failed(error, params.agentId, provider, "post");
  }
}

export async function readAsAgent(params: {
  agentId: string;
  channel: string;
  threadId?: string;
  after?: string;
  limit: number;
  cursor?: string;
}): Promise<AgentChannelReadResult> {
  const located = await locateAgentChannel(params);
  if (!located.ok) return located;
  const { provider, channel } = located;
  if (!provider.readAgentChannelMessages) {
    return refuse(
      provider.agentChannelReadRefusal ??
        `${provider.displayName} does not support reading yet.`,
    );
  }
  try {
    const read = await provider.readAgentChannelMessages({
      channel,
      limit: params.limit,
      ...(params.threadId && { threadId: params.threadId }),
      ...(params.after && { after: params.after }),
      ...(params.cursor && { cursor: params.cursor }),
    });
    return {
      ok: true,
      provider: provider.providerId,
      channelId: channel.channelId,
      channelName: channel.name,
      threadId: params.threadId ?? null,
      ...read,
    };
  } catch (error) {
    return failed(error, params.agentId, provider, "read");
  }
}

/** How a refusal names a channel: `Slack #alerts (C0123)`. */
function describeAgentChannel(
  provider: Pick<ChatOpsProvider, "displayName">,
  channel: AgentChannel,
): string {
  return channel.name
    ? `${provider.displayName} ${channel.name} (${channel.channelId})`
    : `${provider.displayName} ${channel.channelId}`;
}

/**
 * Find the one channel `wanted` names among every channel the agent may use:
 * by ID first, then by name, case-insensitively and without a leading #. A
 * `slack:` style prefix picks the provider when names collide.
 */
async function locateAgentChannel(params: {
  agentId: string;
  channel: string;
}): Promise<({ ok: true } & Located) | Refusal> {
  const providers = (
    await chatOpsManager.getAgentChannelProviders(params.agentId)
  ).filter((provider) => provider.listAgentChannels);
  const all: Located[] = [];
  for (const provider of providers) {
    try {
      const channels = await provider.listAgentChannels?.(params.agentId);
      for (const channel of channels ?? []) all.push({ provider, channel });
    } catch (error) {
      // One provider being down must not hide the agent's other channels.
      logger.warn(
        {
          agentId: params.agentId,
          provider: provider.providerId,
          error: errorMessage(error),
        },
        "[ChatOps] Could not list an agent's channels",
      );
    }
  }
  if (all.length === 0) {
    return refuse(
      "This agent has no channels to use: give it its own Slack or Jira bot and add that bot to a channel, or assign it a Telegram group, from the agent's page.",
    );
  }

  const prefixed = /^([a-z-]+):(.+)$/.exec(params.channel.trim());
  const scoped =
    prefixed && all.some((entry) => entry.provider.providerId === prefixed[1])
      ? all.filter((entry) => entry.provider.providerId === prefixed[1])
      : all;
  const wanted = (
    scoped === all ? params.channel : (prefixed?.[2] ?? "")
  ).trim();
  const byId = scoped.filter((entry) => entry.channel.channelId === wanted);
  const name = normalizeName(wanted);
  const matches =
    byId.length > 0
      ? byId
      : scoped.filter(
          (entry) =>
            entry.channel.name && normalizeName(entry.channel.name) === name,
        );
  if (matches.length === 1) return { ok: true, ...matches[0] };

  const list = (entries: Located[]) =>
    entries
      .map(({ provider, channel }) => describeAgentChannel(provider, channel))
      .join(", ");
  return refuse(
    matches.length === 0
      ? `This agent can use only these channels: ${list(all)}.`
      : `More than one of this agent's channels is named ${params.channel}. Pass the channel ID instead: ${list(matches)}.`,
  );
}

function normalizeName(name: string): string {
  return name.trim().replace(/^#/, "").toLowerCase();
}

function refuse(error: string): Refusal {
  return { ok: false, error };
}

function failed(
  error: unknown,
  agentId: string,
  provider: ChatOpsProvider,
  operation: "post" | "read",
): Refusal {
  if (error instanceof AgentChannelRefusal) {
    return refuse(
      `${error.message} ${operation === "post" ? "No message was posted." : "Nothing was read."}`,
    );
  }
  logger.warn(
    { agentId, provider: provider.providerId, error: errorMessage(error) },
    "[ChatOps] Agent could not use its channel",
  );
  return refuse(
    operation === "post"
      ? `${provider.displayName} did not confirm delivery. Check the channel before retrying.`
      : `${provider.displayName} could not be reached, or refused the request. Nothing was read.`,
  );
}
