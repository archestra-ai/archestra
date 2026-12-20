"use client";

import {
  ARCHESTRA_MCP_CATALOG_ID,
  type archestraApiTypes,
  isBuiltInCatalogId,
} from "@archestra/shared";
import { useQueryClient } from "@tanstack/react-query";
import { Database } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { ConnectorTypeIcon } from "@/app/knowledge/knowledge-bases/_parts/connector-icons";
import { excludedSubagentsSummary } from "@/components/agent-form.utils";
import { AgentIcon } from "@/components/agent-icon";
import { agentEditHref } from "@/components/agent-pages/agent-page-config";
import { AgentReachBrowser } from "@/components/chat/agent-quick-edit/agent-reach-browser";
import { connectorLabel } from "@/components/chat/agent-quick-edit/connector-label";
import {
  AddToolsView,
  ChooseToolsView,
  ConnectView,
  InstallingView,
  KnowledgeView,
  type QuickEditNotice,
  SubagentsView,
} from "@/components/chat/agent-quick-edit/lazy-views";
import { useAgentToolServers } from "@/components/chat/agent-quick-edit/use-agent-tool-servers";
import { useAllToolAccess } from "@/components/chat/agent-quick-edit/use-all-tool-access";
import { McpInstallDialogs } from "@/components/chat/mcp-install-dialogs";
import { Button } from "@/components/kit/button";
import { Card } from "@/components/kit/card";
import { Chip } from "@/components/kit/chip";
import { Notice } from "@/components/kit/notice";
import { RowList, RowListAdd, RowListItem } from "@/components/kit/row-list";
import { Section } from "@/components/kit/section";
import { SegmentedControl } from "@/components/kit/segmented-control";
import { Skeleton } from "@/components/kit/skeleton";
import Link from "@/components/link";
import { McpCatalogIcon } from "@/components/mcp-catalog-icon";
import { useAgentOptionsByIds } from "@/lib/agent-options.query";
import { useAgentSubagentExclusions } from "@/lib/agent-subagent-exclusions.query";
import {
  useAgentDelegations,
  useRemoveAgentDelegation,
} from "@/lib/agent-tools.query";
import { useSwitchAgentAccess, useUpdateProfile } from "@/lib/agent.query";
import { useHasPermissions } from "@/lib/auth/auth.query";
import {
  useConnectors,
  useConnectorsByIds,
} from "@/lib/knowledge/connector.query";
import {
  useKnowledgeBases,
  useKnowledgeBasesByIds,
} from "@/lib/knowledge/knowledge-base.query";
import { fetchInternalMcpCatalogItem } from "@/lib/mcp/mcp-registry.query";
import { useMcpInstallOrchestrator } from "@/lib/mcp/use-mcp-install-orchestrator";
import { mergeById } from "@/lib/utils/merge-by-id";
import type { Agent } from "./agent-draft";
import { QuickEditDialog } from "./quick-edit-dialog";

type CatalogItem =
  archestraApiTypes.GetInternalMcpCatalogResponses["200"][number];
type KnowledgeBase =
  archestraApiTypes.GetKnowledgeBasesResponses["200"]["data"][number];
type Connector =
  archestraApiTypes.GetConnectorsResponses["200"]["data"][number];

type View =
  | "add-tools"
  | "choose-tools"
  | "connect"
  | "installing"
  | "subagents"
  | "knowledge";

const ACCESS_OPTIONS = [
  { value: "all", label: "All" },
  { value: "manual", label: "Manual" },
] as const;

/**
 * What a saved agent can reach: its tools, subagents and knowledge, each a
 * list in a card. Adding and choosing open the chat composer's own pickers
 * in a dialog; those, removing a row and All or Manual save at once (All
 * and Manual with Undo), not with the page's bar.
 */
export function CapabilitiesSections({
  agent,
  canEdit,
  openToolsOnMount,
}: {
  agent: Agent;
  canEdit: boolean;
  /** `?openTools=true` from old links opens Add tools. */
  openToolsOnMount: boolean;
}) {
  const queryClient = useQueryClient();
  const [view, setView] = useState<View | null>(null);
  const [chooseFrom, setChooseFrom] = useState<"page" | "add-tools">("page");
  const [selectedCatalog, setSelectedCatalog] = useState<CatalogItem | null>(
    null,
  );
  const [addWhenConnected, setAddWhenConnected] = useState(true);
  const [highlight, setHighlight] = useState<string | null>(null);
  const [notice, setNotice] = useState<QuickEditNotice | null>(null);
  const installer = useMcpInstallOrchestrator({ enabled: view !== null });
  const { switchAccess } = useSwitchAgentAccess();
  const { data: canReadKnowledge } = useHasPermissions({
    knowledgeSource: ["read"],
  });

  // Knowledge lists: the first page merged with the agent's own sources, so
  // ones past the first page still show.
  const knowledgeEnabled = !!canReadKnowledge;
  const { data: knowledgePage, isPending: knowledgePending } =
    useKnowledgeBases({ enabled: knowledgeEnabled });
  const { data: connectorsPage, isPending: connectorsPending } = useConnectors({
    enabled: knowledgeEnabled,
  });
  const { data: ownKnowledge } = useKnowledgeBasesByIds(
    agent.knowledgeBaseIds ?? [],
    { enabled: knowledgeEnabled },
  );
  const { data: ownConnectors } = useConnectorsByIds(agent.connectorIds ?? [], {
    enabled: knowledgeEnabled,
  });
  const allKnowledgeBases = useMemo(
    () => mergeById(knowledgePage, ownKnowledge),
    [knowledgePage, ownKnowledge],
  );
  const allConnectors = useMemo(
    () => mergeById(connectorsPage, ownConnectors),
    [connectorsPage, ownConnectors],
  );

  useEffect(() => {
    if (openToolsOnMount && canEdit && !agent.accessAllTools)
      setView("add-tools");
  }, [openToolsOnMount, canEdit, agent.accessAllTools]);

  const close = () => {
    // The connect view's form is the installer's; once the view is gone its
    // dialogs would show it as a modal.
    if (view === "connect") installer.closeInstallForms();
    setView(null);
    setSelectedCatalog(null);
  };
  const backToPage = (options?: { highlight?: string }) => {
    setView(null);
    setSelectedCatalog(null);
    setHighlight(options?.highlight ?? null);
  };
  const chooseTools = async (
    catalog: { id: string },
    from: "page" | "add-tools",
  ) => {
    const item = await fetchInternalMcpCatalogItem(queryClient, catalog.id);
    if (!item) return;
    setSelectedCatalog(item);
    setChooseFrom(from);
    setView("choose-tools");
  };
  const reportFailure = (failure: QuickEditNotice) => {
    setNotice(failure);
    backToPage();
  };

  const accessSwitch = (target: "tools" | "subagents", all: boolean) =>
    canEdit && !agent.builtIn ? (
      <AccessSwitch
        label={target === "tools" ? "Tool access" : "Subagent access"}
        all={all}
        onChange={(next) => switchAccess({ agent, target, all: next })}
      />
    ) : (
      <Chip>{all ? "All" : "Manual"}</Chip>
    );

  return (
    <>
      {notice && (
        <Notice
          tone="error"
          title={notice.title}
          action={
            <div className="flex gap-2">
              {notice.onRetry && (
                <Button type="button" size="sm" onClick={notice.onRetry}>
                  Try again
                </Button>
              )}
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => setNotice(null)}
              >
                Dismiss
              </Button>
            </div>
          }
        >
          {notice.message}
        </Notice>
      )}

      {agent.accessAllTools ? (
        <AllToolsSection
          agent={agent}
          allConnectors={allConnectors}
          aside={accessSwitch("tools", true)}
        />
      ) : (
        <ToolsSection
          agentId={agent.id}
          highlight={highlight}
          canEdit={canEdit}
          aside={accessSwitch("tools", false)}
          onAdd={() => setView("add-tools")}
          onChoose={(catalog) => void chooseTools(catalog, "page")}
        />
      )}

      {!agent.builtIn && (
        <SubagentsSection
          agent={agent}
          canEdit={canEdit}
          aside={accessSwitch("subagents", !!agent.accessAllSubagents)}
          onEdit={() => setView("subagents")}
        />
      )}

      {!agent.builtIn && !agent.accessAllTools && knowledgeEnabled && (
        <KnowledgeSection
          agent={agent}
          canEdit={canEdit}
          allKnowledgeBases={allKnowledgeBases}
          allConnectors={allConnectors}
          onEdit={() => setView("knowledge")}
        />
      )}

      <QuickEditDialog
        open={view !== null}
        onOpenChange={(open) => {
          if (!open) close();
        }}
        title={`${agent.name} settings`}
      >
        {view === "add-tools" ? (
          <AddToolsView
            agentId={agent.id}
            agentName={agent.name}
            installer={installer}
            onBack={() => backToPage()}
            onChooseTools={(catalog) => void chooseTools(catalog, "add-tools")}
            onConnect={(catalog) => {
              setSelectedCatalog(catalog);
              setAddWhenConnected(true);
              setView("connect");
            }}
            onAdded={(catalogId) => backToPage({ highlight: catalogId })}
            onFailed={reportFailure}
          />
        ) : view === "choose-tools" && selectedCatalog ? (
          <ChooseToolsView
            agentId={agent.id}
            agentName={agent.name}
            catalog={selectedCatalog}
            backLabel={chooseFrom === "add-tools" ? "Add tools" : agent.name}
            onBack={() =>
              chooseFrom === "add-tools" ? setView("add-tools") : backToPage()
            }
            onDone={(catalogId) => backToPage({ highlight: catalogId })}
          />
        ) : view === "connect" && selectedCatalog ? (
          <ConnectView
            catalog={selectedCatalog}
            agentName={agent.name}
            installer={installer}
            addWhenConnected={addWhenConnected}
            onAddWhenConnectedChange={setAddWhenConnected}
            onCancel={() => setView("add-tools")}
            onConnected={() => setView("installing")}
          />
        ) : view === "installing" && selectedCatalog ? (
          <InstallingView
            catalog={selectedCatalog}
            agentId={agent.id}
            agentName={agent.name}
            addWhenConnected={addWhenConnected}
            onBack={() => setView("add-tools")}
            onChooseTools={(catalog) => void chooseTools(catalog, "add-tools")}
            onAdded={(catalogId) => backToPage({ highlight: catalogId })}
            onFailed={reportFailure}
          />
        ) : view === "subagents" ? (
          <SubagentsView
            agentId={agent.id}
            agentName={agent.name}
            onBack={() => backToPage()}
          />
        ) : view === "knowledge" ? (
          <KnowledgeView
            agent={agent}
            allKnowledgeBases={allKnowledgeBases}
            allConnectors={allConnectors}
            isLoading={knowledgePending || connectorsPending}
            onBack={() => backToPage()}
          />
        ) : null}
      </QuickEditDialog>
      {/* Connect runs inside the dialog; everything else (and OAuth, which
          leaves the page) keeps the registry's own dialogs. */}
      {view !== "connect" && <McpInstallDialogs orchestrator={installer} />}
    </>
  );
}

/** All or Manual, shown at once and saved once per change. */
function AccessSwitch({
  label,
  all,
  onChange,
}: {
  label: string;
  all: boolean;
  onChange: (all: boolean) => void;
}) {
  const [shown, setShown] = useState(all);
  useEffect(() => setShown(all), [all]);
  return (
    <SegmentedControl
      size="sm"
      aria-label={label}
      value={shown ? "all" : "manual"}
      options={[...ACCESS_OPTIONS]}
      onValueChange={(value) => {
        const next = value === "all";
        if (next === shown) return;
        setShown(next);
        onChange(next);
      }}
    />
  );
}

function ToolsSection({
  agentId,
  highlight,
  canEdit,
  aside,
  onAdd,
  onChoose,
}: {
  agentId: string;
  highlight: string | null;
  canEdit: boolean;
  aside: React.ReactNode;
  onAdd: () => void;
  onChoose: (catalog: { id: string }) => void;
}) {
  const {
    isPending,
    assignedByCatalog,
    assignedCatalogs,
    toolCountByCatalog,
    builtInCatalogName,
    removeErrors,
    removeServer,
  } = useAgentToolServers({ agentId, highlightCatalogId: highlight });
  return (
    <Section title="Tools" aside={aside}>
      {isPending ? (
        <Skeleton className="h-12 w-full rounded-lg" />
      ) : (
        <RowList
          empty="No tools. On Manual it uses only the tools added here."
          add={canEdit && <RowListAdd onClick={onAdd}>Add tools</RowListAdd>}
        >
          {assignedCatalogs.map((catalog) => {
            const entry = assignedByCatalog.get(catalog.id);
            const assigned = entry?.toolIds.length ?? 0;
            const total = toolCountByCatalog.get(catalog.id);
            const name =
              catalog.id === ARCHESTRA_MCP_CATALOG_ID
                ? builtInCatalogName
                : catalog.name;
            const count =
              total !== undefined && total > assigned
                ? `${assigned} of ${total} tools`
                : `${assigned} ${assigned === 1 ? "tool" : "tools"}`;
            const connection = isBuiltInCatalogId(catalog.id)
              ? "built in"
              : entry?.hasStaticCredential
                ? "one shared connection"
                : "each person's own connection";
            const error = removeErrors[catalog.id];
            return (
              <RowListItem
                key={catalog.id}
                icon={
                  <McpCatalogIcon
                    icon={catalog.icon}
                    catalogId={catalog.id}
                    size={16}
                  />
                }
                title={
                  <span className="flex min-w-0 items-center gap-2">
                    <span className="truncate">{name}</span>
                    {catalog.id === highlight && (
                      <Chip tone="success">Added</Chip>
                    )}
                  </span>
                }
                description={
                  error ? (
                    <span className="text-danger">{error}</span>
                  ) : (
                    `${count}, ${connection}`
                  )
                }
                trailing={
                  canEdit &&
                  (error ? (
                    <Button
                      type="button"
                      size="sm"
                      onClick={() => removeServer(catalog.id)}
                    >
                      Retry
                    </Button>
                  ) : (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="whitespace-nowrap"
                      onClick={() => onChoose(catalog)}
                    >
                      Choose tools
                    </Button>
                  ))
                }
                onRemove={
                  canEdit && !error ? () => removeServer(catalog.id) : undefined
                }
                removeLabel={`Remove ${name}`}
              />
            );
          })}
        </RowList>
      )}
    </Section>
  );
}

/** All mode: what the agent finds as it needs it, and what is left out. */
function AllToolsSection({
  agent,
  allConnectors,
  aside,
}: {
  agent: Agent;
  allConnectors: Connector[];
  aside: React.ReactNode;
}) {
  const {
    summary,
    toolsPending,
    canReadKnowledgeBase,
    sources,
    excludedParts,
  } = useAllToolAccess({ agent, allConnectors });
  const { data: canReadAgents } = useHasPermissions({ agent: ["read"] });
  const servers = summary.servers.map(({ catalog }) => catalog.name);
  return (
    <Section title="Tools and knowledge" aside={aside}>
      <Card className="flex flex-col gap-3 text-sm">
        <p className="font-medium text-strong">
          Every tool you can reach is available. It looks a tool up when it
          needs one.
        </p>
        <ReachLine label="Tools" loading={toolsPending} names={servers} />
        {!agent.builtIn && canReadKnowledgeBase && sources.length > 0 && (
          <ReachLine
            label="Knowledge"
            names={sources.map((connector) => connector.name)}
          />
        )}
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-t pt-3 text-muted-foreground">
          <span>
            {excludedParts.length > 0
              ? `Excluded: ${excludedParts.join(", ")}`
              : "Nothing excluded"}
          </span>
          {canReadAgents && (
            <Link
              href={agentEditHref(agent.id, "tools")}
              className="whitespace-nowrap text-link hover:underline"
            >
              Edit exclusions
            </Link>
          )}
        </div>
      </Card>
    </Section>
  );
}

function ReachLine({
  label,
  names,
  loading = false,
}: {
  label: string;
  names: string[];
  loading?: boolean;
}) {
  const shown = names.slice(0, 4);
  const rest = names.length - shown.length;
  return (
    <div className="flex min-w-0 items-baseline gap-3">
      <span className="w-20 shrink-0 text-muted-foreground">{label}</span>
      {loading ? (
        <Skeleton className="h-4 w-48" />
      ) : names.length === 0 ? (
        <span className="text-muted-foreground">None yet</span>
      ) : (
        <span className="min-w-0" title={names.join(", ")}>
          {shown.join(", ")}
          {rest > 0 && (
            <span className="text-muted-foreground"> and {rest} more</span>
          )}
        </span>
      )}
    </div>
  );
}

function SubagentsSection({
  agent,
  canEdit,
  aside,
  onEdit,
}: {
  agent: Agent;
  canEdit: boolean;
  aside: React.ReactNode;
  onEdit: () => void;
}) {
  const accessAll = agent.accessAllSubagents ?? false;
  const { data: delegations = [], isPending } = useAgentDelegations(agent.id);
  const firstIds = delegations.slice(0, 20).map((item) => item.id);
  const { data: details = [] } = useAgentOptionsByIds({
    ids: accessAll ? [] : firstIds,
    enabled: !accessAll,
  });
  const { data: exclusions } = useAgentSubagentExclusions(
    accessAll ? agent.id : undefined,
  );
  const removeDelegation = useRemoveAgentDelegation();
  const subagents = useMemo(() => {
    const byId = new Map(details.map((each) => [each.id, each]));
    return delegations.slice(0, 20).map((delegation) => ({
      ...delegation,
      ...byId.get(delegation.id),
    }));
  }, [details, delegations]);

  if (accessAll) {
    const excluded = exclusions?.excludedSubagentIds ?? [];
    return (
      <Section title="Subagents" aside={aside}>
        <Card className="flex flex-col gap-3 text-sm">
          <p className="text-muted-foreground">
            {excludedSubagentsSummary(excluded.length)}
          </p>
          <AgentReachBrowser agentId={agent.id} excludedIds={excluded} />
        </Card>
      </Section>
    );
  }
  return (
    <Section title="Subagents" aside={aside}>
      {isPending ? (
        <Skeleton className="h-12 w-full rounded-lg" />
      ) : (
        <RowList
          empty="No subagents. Add agents this one can hand work to."
          add={
            canEdit && (
              <RowListAdd onClick={onEdit}>
                {delegations.length > 20
                  ? `Browse all ${delegations.length} subagents`
                  : "Add subagents"}
              </RowListAdd>
            )
          }
        >
          {subagents.map((subagent) => (
            <RowListItem
              key={subagent.id}
              icon={<AgentIcon icon={subagent.icon} size={16} />}
              title={subagent.name}
              description={subagent.description || undefined}
              onRemove={
                canEdit
                  ? () =>
                      removeDelegation.mutate({
                        agentId: agent.id,
                        targetAgentId: subagent.id,
                      })
                  : undefined
              }
              removeLabel={`Remove ${subagent.name}`}
            />
          ))}
        </RowList>
      )}
    </Section>
  );
}

function KnowledgeSection({
  agent,
  canEdit,
  allKnowledgeBases,
  allConnectors,
  onEdit,
}: {
  agent: Agent;
  canEdit: boolean;
  allKnowledgeBases: KnowledgeBase[];
  allConnectors: Connector[];
  onEdit: () => void;
}) {
  const updateProfile = useUpdateProfile();
  const knowledgeBaseIds = agent.knowledgeBaseIds ?? [];
  const connectorIds = agent.connectorIds ?? [];
  const knowledgeBases = allKnowledgeBases.filter((kb) =>
    knowledgeBaseIds.includes(kb.id),
  );
  const connectors = allConnectors.filter((connector) =>
    connectorIds.includes(connector.id),
  );
  const rows = [
    ...knowledgeBases.map((kb) => {
      const types = [
        ...new Set((kb.connectors ?? []).map((c) => c.connectorType)),
      ];
      return (
        <RowListItem
          key={`kb-${kb.id}`}
          icon={
            types[0] ? (
              <ConnectorTypeIcon type={types[0]} className="size-4" />
            ) : (
              <Database aria-hidden />
            )
          }
          title={kb.name}
          description={
            types.length > 0
              ? `Knowledge base, ${types.map(connectorLabel).join(", ")}`
              : "Knowledge base"
          }
          onRemove={
            canEdit
              ? () =>
                  updateProfile.mutate({
                    id: agent.id,
                    data: {
                      knowledgeBaseIds: knowledgeBaseIds.filter(
                        (id) => id !== kb.id,
                      ),
                    },
                  })
              : undefined
          }
          removeLabel={`Remove ${kb.name}`}
        />
      );
    }),
    ...connectors.map((connector) => (
      <RowListItem
        key={`connector-${connector.id}`}
        icon={
          <ConnectorTypeIcon
            type={connector.connectorType}
            className="size-4"
          />
        }
        title={connector.name}
        description={`${connectorLabel(connector.connectorType)} connector`}
        onRemove={
          canEdit
            ? () =>
                updateProfile.mutate({
                  id: agent.id,
                  data: {
                    connectorIds: connectorIds.filter(
                      (id) => id !== connector.id,
                    ),
                  },
                })
            : undefined
        }
        removeLabel={`Remove ${connector.name}`}
      />
    )),
  ];
  return (
    <Section title="Knowledge">
      <RowList
        empty="No knowledge sources. Add documents it can search."
        add={canEdit && <RowListAdd onClick={onEdit}>Add knowledge</RowListAdd>}
      >
        {rows}
      </RowList>
    </Section>
  );
}
