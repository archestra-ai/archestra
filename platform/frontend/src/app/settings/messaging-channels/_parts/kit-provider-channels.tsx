"use client";

import {
  type archestraApiTypes,
  MESSAGING_CHANNEL_LABELS,
} from "@archestra/shared";
import { useState } from "react";
import { KitAgentSelect } from "@/components/kit-agent-select";
import { Button } from "@/components/kit/button";
import { Card } from "@/components/kit/card";
import {
  type FilterCategory,
  FilterBar,
  FilterSingleChoice,
} from "@/components/kit/filter-bar";
import {
  Table,
  TableBody,
  TableCard,
  TableEmpty,
  TableHeader,
  Td,
  Th,
  Tr,
} from "@/components/kit/table";
import { Truncate } from "@/components/kit/truncate";
import { useAgentOptionsByIds } from "@/lib/agent-options.query";
import { useHasPermissions } from "@/lib/auth/auth.query";
import {
  useAllChatOpsBindings,
  useUpdateChatOpsBinding,
} from "@/lib/chatops/chatops.query";
import { cn } from "@/lib/utils/tailwind";
import {
  ChannelDetailsDialog,
  replyBehaviorSummary,
  channelDisplayName,
} from "./channel-details-dialog";
import { ChannelSection } from "./channel-layout";

type Binding =
  archestraApiTypes.ListChatOpsBindingsResponses["200"]["data"][number];

/** Columns past the channel drop as the card narrows, least needed first. */
const COLUMN = {
  agent: "hidden w-[208px] @min-[34rem]:table-cell",
  replies: "hidden w-[136px] @min-[42rem]:table-cell",
  instructions: "hidden w-[104px] @min-[47rem]:table-cell",
};

/**
 * Every channel the provider's bot is in, with the agent that answers there,
 * drawn with the kit for `/next`: search, a Filter for the agent and for
 * personal chats, and the agent picked in place. Personal chats belong to
 * one person each, so they stay out until the filter asks for them.
 */
export function KitProviderChannels({
  provider,
}: {
  provider: "ms-teams" | "telegram";
}) {
  const bindings = useAllChatOpsBindings();
  const all = (bindings.data?.bindings ?? []).filter(
    (binding) => binding.provider === provider,
  );
  const { data: agents = [] } = useAgentOptionsByIds({
    ids: all.flatMap((binding) => (binding.agentId ? [binding.agentId] : [])),
  });
  const { data: canEdit } = useHasPermissions({
    organizationSettings: ["update"],
  });
  const update = useUpdateChatOpsBinding();
  const [query, setQuery] = useState("");
  const [agentFilter, setAgentFilter] = useState(ALL);
  const [chats, setChats] = useState<"channels" | "all">("channels");
  const [detailsId, setDetailsId] = useState<string | null>(null);

  // Teams delivers a message without a mention only once a team owner let
  // the bot read channel messages; until a team has sent one, replying to
  // all may do nothing there.
  const workspacesWithTraffic = new Set(
    bindings.data?.pages[0]?.workspacesWithUnmentionedTraffic ?? [],
  );
  const dmCount = all.filter((binding) => binding.isDm).length;
  const needle = query.trim().toLowerCase();
  const shown = all.filter(
    (binding) =>
      (chats === "all" || !binding.isDm) &&
      (agentFilter === ALL || binding.agentId === agentFilter) &&
      (!needle ||
        [channelDisplayName(binding), binding.workspaceName ?? ""].some(
          (text) => text.toLowerCase().includes(needle),
        )),
  );
  const details = all.find((binding) => binding.id === detailsId) ?? null;
  const agentFor = (binding: Binding | null) =>
    agents.find((agent) => agent.id === binding?.agentId) ?? null;
  const label = MESSAGING_CHANNEL_LABELS[provider];
  const agentName = agents.find((agent) => agent.id === agentFilter)?.name;

  const categories: FilterCategory[] = [
    {
      id: "agent",
      label: "Agent",
      summary: agentFilter === ALL ? "All agents" : (agentName ?? "Agent"),
      active: agentFilter !== ALL,
      onClear: () => setAgentFilter(ALL),
      panel: (
        <FilterSingleChoice
          value={agentFilter}
          onChange={setAgentFilter}
          options={[
            { value: ALL, label: "All agents" },
            ...agents.map((agent) => ({ value: agent.id, label: agent.name })),
          ]}
        />
      ),
    },
    {
      id: "chats",
      label: "Personal chats",
      summary: chats === "all" ? "Shown" : "Hidden",
      active: chats === "all",
      visible: dmCount > 0,
      onClear: () => setChats("channels"),
      panel: (
        <FilterSingleChoice
          value={chats}
          onChange={(value) => setChats(value as "channels" | "all")}
          options={[
            { value: "channels", label: "Hidden" },
            {
              value: "all",
              label: "Shown",
              hint: String(dmCount),
            },
          ]}
        />
      ),
    },
  ];
  const clear = () => {
    setQuery("");
    setAgentFilter(ALL);
    setChats("channels");
  };

  return (
    <ChannelSection
      title="Channels"
      badge={
        bindings.isPending ? undefined : (
          <span className="text-base text-muted-foreground tabular-nums">
            {all.length - dmCount}
          </span>
        )
      }
    >
      {bindings.isPending ? (
        <Card className="text-sm text-muted-foreground">Loading channels…</Card>
      ) : all.length === 0 ? (
        <Card className="text-sm text-muted-foreground">
          No {label} channels yet. Add the bot to a{" "}
          {provider === "ms-teams" ? "team" : "group"} and @mention it.
        </Card>
      ) : (
        <div className="space-y-3">
          <FilterBar
            search={{
              value: query,
              onChange: setQuery,
              placeholder: "Search channels",
            }}
            categories={categories}
          />
          <TableCard>
            {shown.length === 0 ? (
              <TableEmpty
                title="No channels match"
                action={
                  <Button variant="secondary" size="sm" onClick={clear}>
                    Clear filters
                  </Button>
                }
              />
            ) : (
              <Table>
                <TableHeader>
                  <Th>Channel</Th>
                  <Th className={COLUMN.agent}>Agent</Th>
                  <Th className={COLUMN.replies}>Replies</Th>
                  <Th className={COLUMN.instructions}>Instructions</Th>
                  <Th className="w-[104px]">
                    <span className="sr-only">Actions</span>
                  </Th>
                </TableHeader>
                <TableBody>
                  {shown.map((binding) => {
                    const agent = agentFor(binding);
                    const consentUnknown =
                      provider === "ms-teams" &&
                      binding.answerAllMessages &&
                      !binding.isDm &&
                      !!binding.workspaceId &&
                      !workspacesWithTraffic.has(binding.workspaceId);
                    return (
                      <Tr key={binding.id}>
                        <Td>
                          <div className="flex min-w-0 flex-col">
                            <Truncate className="font-medium text-strong">
                              {channelDisplayName(binding)}
                            </Truncate>
                            <Truncate className="text-xs text-muted-foreground">
                              {binding.isDm
                                ? "Personal chat"
                                : (binding.workspaceName ??
                                  (provider === "ms-teams" ? "Team" : "Group"))}
                            </Truncate>
                            {consentUnknown && (
                              <span className="text-xs text-warning">
                                No message without a mention yet: a team owner
                                may need to let the bot read channel messages.
                              </span>
                            )}
                          </div>
                        </Td>
                        <Td className={COLUMN.agent}>
                          {canEdit ? (
                            <KitAgentSelect
                              aria-label={`Agent for ${channelDisplayName(binding)}`}
                              value={binding.agentId ?? null}
                              onValueChange={(agentId) =>
                                update.mutate({
                                  id: binding.id,
                                  body: { agentId },
                                })
                              }
                              filters={{
                                agentType: "agent",
                                excludeBuiltIn: true,
                              }}
                              placeholder="No agent"
                            />
                          ) : (
                            <Truncate>{agent?.name ?? "No agent"}</Truncate>
                          )}
                        </Td>
                        <Td
                          className={cn(
                            COLUMN.replies,
                            "text-muted-foreground",
                          )}
                        >
                          {replyBehaviorSummary(binding)}
                        </Td>
                        <Td
                          className={cn(
                            COLUMN.instructions,
                            "text-muted-foreground",
                          )}
                        >
                          {binding.channelInstructions ? "Yes" : "None"}
                        </Td>
                        <Td actions className="pr-4">
                          <div className="flex justify-end">
                            <Button
                              variant="secondary"
                              size="sm"
                              aria-label={`Settings for ${channelDisplayName(binding)}`}
                              onClick={() => setDetailsId(binding.id)}
                            >
                              {canEdit ? "Settings" : "Details"}
                            </Button>
                          </div>
                        </Td>
                      </Tr>
                    );
                  })}
                </TableBody>
              </Table>
            )}
          </TableCard>
        </div>
      )}
      <ChannelDetailsDialog
        binding={details}
        assignedAgent={agentFor(details)}
        open={!!details}
        readOnly={!canEdit}
        isSaving={update.isPending}
        onOpenChange={(open) => {
          if (!open) setDetailsId(null);
        }}
        onSave={async ({
          channelInstructions,
          answerAllMessages,
          participationMode,
        }) => {
          if (!details) return;
          const saved = await update.mutateAsync({
            id: details.id,
            body: answerAllMessages
              ? { channelInstructions, answerAllMessages }
              : { channelInstructions, answerAllMessages, participationMode },
          });
          if (saved) setDetailsId(null);
        }}
      />
    </ChannelSection>
  );
}

const ALL = "__all__";
