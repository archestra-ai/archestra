"use client";

import {
  CHAT_APP_CHANNEL_IDS,
  MESSAGING_CHANNEL_LABELS,
  slackHandleFor,
} from "@archestra/shared";
import {
  Hash,
  MessageSquare,
  Monitor,
  Share2,
  TerminalSquare,
} from "lucide-react";
import { type ReactNode, useState } from "react";
import { useSettingsAreaAccess } from "@/app/_parts/use-settings-area-access";
import { channelDisplayName } from "@/app/settings/messaging-channels/_parts/channel-details-dialog";
import { agentEditHref } from "@/components/agent-pages/agent-page-config";
import { ChannelIcon } from "@/components/channel-icon";
import { Button } from "@/components/kit/button";
import { Card } from "@/components/kit/card";
import { Chip } from "@/components/kit/chip";
import { Tile, TileGrid } from "@/components/kit/tile";
import { Tooltip } from "@/components/kit/tooltip";
import Link from "@/components/link";
import { SlackBotEditDialog } from "@/components/slack-bot-edit-dialog";
import { useAgentRuntimePreflight } from "@/lib/agent-runtime.query";
import { useHasPermissions } from "@/lib/auth/auth.query";
import {
  useSlackAgentBotChannels,
  useSlackAgentBots,
} from "@/lib/chatops/chatops-config.query";
import {
  useAllChatOpsBindings,
  useChatOpsStatus,
} from "@/lib/chatops/chatops.query";
import { useConfig } from "@/lib/config/config.query";
import { useAgentsRunOnComputers } from "@/lib/hooks/use-agents-run-on-computers";
import { useAppName } from "@/lib/hooks/use-app-name";
import { useMessagingChannelCatalog } from "@/lib/integration-overrides";

/**
 * Where people give the agent work, each with the one action that gets
 * them there: chat, their channels, other agents over A2A, and (for a
 * runtime agent) a laptop handoff. The same reads and links as the old
 * agent page's "Give it work".
 */
export function GiveItWorkSection({
  agentId,
  hasRuntime,
  runtimeAvailable,
  chat,
  runBlock,
  onShowA2a,
  account,
}: {
  agentId: string;
  hasRuntime: boolean;
  /** A dedicated runtime can be set up here, by this reader. */
  runtimeAvailable: boolean;
  chat: { href: string; label: string } | null;
  /** Why the reader's runs can't start now: chat says it instead of opening. */
  runBlock: string | null;
  onShowA2a?: () => void;
  /** What the reader's own runs are paid with, under the heading. */
  account?: ReactNode;
}) {
  const appName = useAppName();
  const onComputers = useAgentsRunOnComputers();
  const { data: canReadChannels } = useHasPermissions({
    organizationSettings: ["read"],
  });
  const preflight = useAgentRuntimePreflight(agentId, hasRuntime);
  const awaitingSetup = hasRuntime && preflight.data?.ready === false;
  return (
    <section
      aria-label={hasRuntime ? "Give it work" : "Where people use it"}
      className="flex flex-col gap-3"
    >
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h2 className="text-base font-medium text-strong">
          {hasRuntime ? "Give it work" : "Where people use it"}
        </h2>
        {awaitingSetup && (
          <span className="text-sm text-muted-foreground">
            Runs start once setup is done.
          </span>
        )}
      </div>
      {account}
      <TileGrid>
        <Tile
          icon={<MessageSquare />}
          title={`In ${appName} chat`}
          description={
            hasRuntime
              ? onComputers
                ? "Each run works on the computer of the person who starts it."
                : "Chat with it and watch the live terminal while it works."
              : "Answers in seconds. Tool calls, approvals and files show in the conversation."
          }
          actions={
            chat &&
            (runBlock ? (
              <Tooltip content={runBlock}>
                <Button type="button" aria-disabled>
                  Open in chat
                </Button>
              </Tooltip>
            ) : (
              <Button asChild>
                <Link href={chat.href}>Open in chat</Link>
              </Button>
            ))
          }
        />
        {canReadChannels && (
          <ChannelsTile agentId={agentId} hasRuntime={hasRuntime} />
        )}
        {onShowA2a && (
          <Tile
            icon={<Share2 />}
            title="From other agents"
            description="Subagents and outside apps send it tasks over A2A."
            actions={
              <Button type="button" onClick={onShowA2a}>
                Show A2A details
              </Button>
            }
          />
        )}
      </TileGrid>
      {hasRuntime && !onComputers && (
        <Card className="flex flex-wrap items-start gap-x-6 gap-y-4">
          <span
            aria-hidden
            className="flex size-8 shrink-0 items-center justify-center rounded-md bg-muted text-foreground/70 [&_svg]:size-4"
          >
            <Monitor />
          </span>
          <div className="min-w-0 flex-[1_1_18rem] space-y-1">
            <h3 className="text-sm font-medium text-strong">
              From your laptop
            </h3>
            <ol className="list-decimal space-y-1 pl-4 text-sm text-muted-foreground">
              <li>
                Connect your local coding agent (such as Claude Code or Codex)
                to an MCP gateway.
              </li>
              <li>
                Give the gateway access to this agent in its Agents settings, or
                to all agents.
              </li>
              <li>
                {`In your local agent, type "hand this over to ${appName}" to start a run with your changes, files and credentials. Type "bring it back" to get a patch.`}
              </li>
            </ol>
          </div>
          <Button asChild>
            <Link href="/connection">Connect your local agent</Link>
          </Button>
        </Card>
      )}
      {!hasRuntime && runtimeAvailable && (
        <Card className="flex flex-wrap items-center gap-3">
          <span
            aria-hidden
            className="flex size-8 shrink-0 items-center justify-center rounded-md bg-muted text-foreground/70 [&_svg]:size-4"
          >
            <TerminalSquare />
          </span>
          <div className="min-w-0 flex-1">
            <p className="text-sm font-medium text-strong">
              Needs to write code or run long tasks?
            </p>
            <p className="text-sm text-muted-foreground">
              Give it a dedicated runtime: its own container with a terminal and
              files that persist.
            </p>
          </div>
          <Button asChild>
            <Link href={agentEditHref(agentId)}>Set up Agent Runtime</Link>
          </Button>
        </Card>
      )}
    </section>
  );
}

type ChatApp = (typeof CHAT_APP_CHANNEL_IDS)[number];

function ChannelsTile({
  agentId,
  hasRuntime,
}: {
  agentId: string;
  hasRuntime: boolean;
}) {
  const appName = useAppName();
  const bindings = useAllChatOpsBindings();
  const catalog = useMessagingChannelCatalog();
  const providerStatus = useChatOpsStatus();
  const { data: config } = useConfig();
  const canSeeSettings = useSettingsAreaAccess() === true;
  // The chat apps this deployment offers, and of those the connected ones.
  const offeredApps = CHAT_APP_CHANNEL_IDS.filter(
    (provider) =>
      !catalog.isHidden(provider) &&
      (provider !== "telegram" ||
        config?.features.chatopsTelegramEnabled === true),
  );
  const connectedApps = offeredApps.filter((provider) =>
    providerStatus.data?.some(
      (status) => status.id === provider && status.configured,
    ),
  );
  const slackBots = useSlackAgentBots({ quiet: true });
  const [editingBot, setEditingBot] = useState(false);
  const slackOffered = !catalog.isHidden("slack");
  // One bot per agent: Slack reaches it through its own bot, not channels.
  const slackPerAgent =
    slackOffered && !!slackBots.data && slackBots.data.unassignedApp === null;
  const slackBot = slackBots.data?.bots.find((bot) => bot.agentId === agentId);
  const slackHandle = slackBot
    ? (slackBot.handle ??
      (slackBot.createdByArchestra
        ? slackHandleFor(appName, slackBot.agentName)
        : null))
    : null;
  const botChannels = useSlackAgentBotChannels(
    slackBot?.installed ? agentId : undefined,
  );
  const botChannelCount = botChannels.data?.channels.filter(
    (channel) => channel.isMember,
  ).length;
  const assigned = (bindings.data?.bindings ?? []).filter(
    (binding) => binding.agentId === agentId,
  );
  const listed = slackPerAgent
    ? assigned.filter((binding) => binding.provider !== "slack")
    : assigned;
  const slackWithoutBot =
    slackPerAgent &&
    !slackBot &&
    assigned.some((binding) => binding.provider === "slack" && !binding.isDm);
  const loading =
    bindings.isPending ||
    providerStatus.isPending ||
    (slackOffered && slackBots.isPending);
  const manageHref = agentEditHref(agentId, "messaging");
  const addBotHref = `/settings/messaging-channels/slack?addBot=${encodeURIComponent(agentId)}`;
  const reachable = listed.length > 0 || !!slackBot;
  const shownCount = slackBot ? 2 : 3;

  const emptyActions =
    connectedApps.length === 0
      ? canSeeSettings && (
          <Button asChild>
            <Link href="/settings/messaging-channels">Set up a chat app</Link>
          </Button>
        )
      : connectedApps
          .filter(
            (provider) =>
              canSeeSettings || !(provider === "slack" && slackPerAgent),
          )
          .map((provider: ChatApp) => (
            <Button key={provider} asChild>
              <Link
                href={
                  provider === "slack" && slackPerAgent
                    ? addBotHref
                    : manageHref
                }
              >
                <ChannelIcon channel={provider} className="size-4" />
                <span>
                  {provider === "slack" && slackPerAgent
                    ? "Add Slack bot"
                    : `Add ${MESSAGING_CHANNEL_LABELS[provider]} channel`}
                </span>
              </Link>
            </Button>
          ));

  return (
    <>
      <Tile
        icon={<Hash />}
        title="In your channels"
        description={
          loading
            ? "Loading channels…"
            : reachable
              ? slackBot && slackHandle
                ? `People mention @${slackHandle} in Slack; it answers in the thread.`
                : "People mention it there; it answers in the thread."
              : connectedApps.length > 0
                ? `Not reachable from chat apps yet. Add it to ${listAppNames(connectedApps)} and people can mention it ${hasRuntime ? "with tasks" : "there"}.`
                : `Not reachable from chat apps yet. Once ${listAppNames(offeredApps)} is connected, people can mention it there.`
        }
        chips={
          !loading &&
          reachable && (
            <>
              {slackBot && slackHandle && (
                <Chip
                  icon={<ChannelIcon channel="slack" className="size-3.5" />}
                >
                  <span className="font-mono">@{slackHandle}</span>
                  {botChannelCount !== undefined &&
                    `, ${botChannelCount === 1 ? "1 channel" : `${botChannelCount} channels`}`}
                </Chip>
              )}
              {listed.slice(0, shownCount).map((binding) => (
                <Chip
                  key={binding.id}
                  icon={
                    <ChannelIcon
                      channel={binding.provider}
                      className="size-3.5"
                    />
                  }
                >
                  {channelDisplayName(binding)}
                </Chip>
              ))}
              {listed.length > shownCount && (
                <Chip>{`${listed.length - shownCount} more`}</Chip>
              )}
            </>
          )
        }
        actions={
          loading ? null : (
            <div className="flex flex-col gap-2">
              {slackWithoutBot && (
                <p className="text-sm text-warning">
                  Some Slack channels are assigned to this agent, but no bot
                  answers as it there.{" "}
                  <Link
                    href={addBotHref}
                    className="text-link underline-offset-4 hover:underline"
                  >
                    Add its Slack bot
                  </Link>
                </p>
              )}
              <div className="flex flex-wrap gap-2">
                {!reachable ? (
                  emptyActions
                ) : slackBot ? (
                  <Button type="button" onClick={() => setEditingBot(true)}>
                    Edit Slack bot
                  </Button>
                ) : (
                  slackPerAgent && (
                    <Button asChild>
                      <Link href={addBotHref}>Add Slack bot</Link>
                    </Button>
                  )
                )}
                {reachable && (listed.length > 0 || !slackPerAgent) && (
                  <Button asChild>
                    <Link href={manageHref}>
                      {listed.length ? "Manage channels" : "Add a channel"}
                    </Link>
                  </Button>
                )}
              </div>
            </div>
          )
        }
      />
      {slackBot && (
        <SlackBotEditDialog
          open={editingBot}
          onOpenChange={setEditingBot}
          agentId={agentId}
          handle={slackHandle ?? slackBot.agentName}
          appId={slackBot.appId}
          installed={slackBot.installed}
          reinstallUrl={slackBot.reinstallUrl}
        />
      )}
    </>
  );
}

function listAppNames(apps: ChatApp[]): string {
  const names = apps.map((provider) => MESSAGING_CHANNEL_LABELS[provider]);
  if (names.length <= 1) return names[0] ?? "a chat app";
  return `${names.slice(0, -1).join(", ")} or ${names.at(-1)}`;
}
