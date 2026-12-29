"use client";

import {
  DocsPage,
  E2eTestId,
  getDocsUrl,
  grantsAudience,
} from "@archestra/shared";
import {
  Copy,
  Download,
  History,
  Info,
  Loader2,
  MessageSquare,
  MoreHorizontal,
  PackageX,
  Pencil,
  TerminalSquare,
  Trash2,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { toast } from "sonner";
import { AgentForm, type AgentFormSection } from "@/components/agent-form";
import { AgentIcon } from "@/components/agent-icon";
import { AgentRuntimeAccountRow } from "@/components/agent-runtime-account-row";
import { AgentRuntimeCredentialsDeepLink } from "@/components/agent-runtime-credentials-dialog";
import { AgentSavedSetupBanner } from "@/components/agent-saved-setup-banner";
import { AgentVersionHistoryDialog } from "@/components/agent-version-history-dialog";
import { BuiltInAgentBadge } from "@/components/built-in-agent-badge";
import { ButtonWithTooltip } from "@/components/button-with-tooltip";
import { AgentRuntimeBadge } from "@/components/chat/runtime-capable-indicator";
import { CloneAgentDialog } from "@/components/clone-agent-dialog";
import { DeleteConfirmDialog } from "@/components/delete-confirm-dialog";
import { ExternalDocsLink } from "@/components/external-docs-link";
import { KebabItem } from "@/components/kebab-item";
import { AudienceChip } from "@/components/kit/access/audience-chip";
import { ResourcePermissions } from "@/components/kit/access/resource-permissions";
import Link from "@/components/link";
import { PageBackLink } from "@/components/page-back-link";
import { PageLayout } from "@/components/page-layout";
import { QueryLoadError } from "@/components/query-load-error";
import { AgentSchedulesSection } from "@/components/scheduled-tasks/agent-schedules-section";
import { StandardDialog } from "@/components/standard-dialog";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { Skeleton } from "@/components/ui/skeleton";
import {
  UnsavedChangesDialog,
  useBeforeUnloadWhileDirty,
  useGuardedInAppNavigation,
  useUnsavedChangesGuard,
} from "@/components/unsaved-changes-guard";
import { AgentWebhookTriggersSection } from "@/components/webhook-triggers/agent-webhook-triggers-section";
import { WizardFooter } from "@/components/wizard-footer";
import { useAgentRuns } from "@/lib/agent-runtime.query";
import {
  useDeleteProfile,
  useExportAgent,
  useProfile,
} from "@/lib/agent.query";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { formatPermissionConstraint } from "@/lib/auth/auth.utils";
import { useFeature } from "@/lib/config/config.query";
import {
  backToListLabel,
  notYoursToChange,
} from "@/lib/design/resource-lexicon";
import { useEnvironments } from "@/lib/environment.query";
import { useAgentRunBlock } from "@/lib/hooks/use-agent-run-block";
import { usePathname, useRouter, useSearchParams } from "@/lib/navigation";
import { useDefaultEnvironment } from "@/lib/organization.query";
import { useResourcePermissions } from "@/lib/resource-permissions.query";
import { agentAction, getAgentActionModel } from "./agent-actions-model";
import { AgentChannelToolsNotice } from "./agent-channel-tools-notice";
import { AgentConnectContent } from "./agent-connect-content";
import {
  AGENT_PAGE_CONFIGS,
  AGENT_SECTION_FORM_GROUPS,
  type AgentDetailSection,
  type AgentPageKind,
  type AgentSetupStepId,
  agentConfigureHref,
  agentDetailHref,
  agentEditHref,
  agentListHref,
  agentPageKindForType,
  getAgentSetupSteps,
  isAgentTypeAllowedOnPage,
  resolveAgentDetailSection,
} from "./agent-page-config";
import { AgentRuns } from "./agent-runs";
import { AgentWorkSources } from "./agent-work-sources";
import { useAgentAccess } from "./use-agent-access";

/**
 * `/<family>/[id]` — one agent-shaped resource's page. Its configuration is
 * edited here, in tabs, rather than behind an Edit button that opened a
 * wizard on a second route: the record's settings are the page.
 *
 * Trashed records are not routable: `GET /api/agents/:id` filters them out, so
 * they only ever reach the not-found state. Restore and permanent delete stay
 * row actions on the list's trash view.
 */
export function AgentDetailPage({
  kind,
  id,
}: {
  kind: AgentPageKind;
  id: string;
}) {
  const config = AGENT_PAGE_CONFIGS[kind];
  const router = useRouter();
  const { data: agent, isPending, isError, refetch } = useProfile(id);

  // Hold the last record this mount saw. Deleting the agent in another tab (or
  // any background refetch that answers 404) turns `data` into null, and
  // dropping the page on that would throw away whatever the user has typed
  // into the configuration since. The page stays up on the held copy and says
  // the record is gone.
  const heldAgentRef = useRef<Agent | null>(null);
  if (agent) heldAgentRef.current = agent;
  const heldAgent = agent ?? heldAgentRef.current;
  // A successful null after we had a record — not a failed request, which
  // leaves the previous data in place.
  const isGone = !agent && !!heldAgentRef.current;

  // Deleting this record invalidates the query, and the refetch answers with
  // "not found" long before the navigation back to the list resolves. Keep the
  // page in its loading state for that window rather than flashing a 404 for
  // a delete that just succeeded.
  const [isLeavingAfterDelete, setIsLeavingAfterDelete] = useState(false);

  useEffect(() => {
    if (agent && !isAgentTypeAllowedOnPage(kind, agent.agentType)) {
      router.replace(
        agentDetailHref(agentPageKindForType(agent.agentType), id),
      );
    }
  }, [agent, kind, id, router]);

  const backLink = (
    <PageBackLink href={agentListHref(kind)}>
      {backToListLabel(kind)}
    </PageBackLink>
  );

  if (heldAgent && !isLeavingAfterDelete) {
    return (
      <AgentDetails
        kind={kind}
        agent={heldAgent}
        isGone={isGone}
        backHref={agentListHref(kind)}
        backLabel={backToListLabel(kind)}
        onDeleted={() => {
          setIsLeavingAfterDelete(true);
          router.push(agentListHref(kind));
        }}
      />
    );
  }

  const shell = (children: React.ReactNode) => (
    <PageLayout
      title={config.singular}
      description=""
      backLink={backLink}
      maxWidth="wizard"
      minWidth="phone"
    >
      {children}
    </PageLayout>
  );

  if (isPending || isLeavingAfterDelete) {
    return shell(<DetailPageSkeleton />);
  }

  if (isError) {
    // The request failed rather than answering "no such record" — a 404 comes
    // back as a successful null. Offer a retry instead of claiming the record
    // is gone.
    return shell(
      <QueryLoadError
        className="border"
        title={`Couldn't load this ${config.singularInSentence}`}
        onRetry={() => refetch()}
      />,
    );
  }

  return shell(
    <Empty className="border">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <PackageX />
        </EmptyMedia>
        <EmptyTitle>{config.singular} not found</EmptyTitle>
        <EmptyDescription>
          This {config.singularInSentence} does not exist or is not visible to
          you. It may have been removed.
        </EmptyDescription>
      </EmptyHeader>
    </Empty>,
  );
}

type Agent = NonNullable<ReturnType<typeof useProfile>["data"]>;

function AgentDetails({
  kind,
  agent,
  isGone,
  backHref,
  backLabel,
  onDeleted,
}: {
  kind: AgentPageKind;
  agent: Agent;
  /** The record has since been deleted; this is the last copy we hold. */
  isGone: boolean;
  /**
   * Where "back" goes. Rendered here rather than passed in, so the link can be
   * routed through this page's unsaved-changes guard — leaving for the list
   * with edits in the form must ask first, exactly as a tab change does.
   */
  backHref: string;
  backLabel: string;
  /** Owned by the page so it can suppress its not-found state on the way out. */
  onDeleted: () => void;
}) {
  const config = AGENT_PAGE_CONFIGS[kind];
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const { data: environmentsData } = useEnvironments();
  const defaultEnvironment = useDefaultEnvironment();
  const {
    resource,
    canModify,
    canEdit,
    canUpdate,
    canCreate,
    canDelete,
    isBuiltIn,
    lockedReason,
    isPending: isAccessPending,
  } = useAgentAccess(agent, kind);
  const runtimeFeature = useFeature("agentRuntime");
  const runtimeEnabled = runtimeFeature === true;
  const isRuntimeFeaturePending =
    kind === "agent" && agent.runtime != null && runtimeFeature === undefined;
  const permissionResource =
    agent.agentType === "mcp_gateway" ? "mcpGateway" : "agent";
  // The same query as the access block, so the header chip reflects what
  // is saved and updates once a permissions save lands.
  const savedPolicy = useResourcePermissions(permissionResource, agent.id);
  const audience = savedPolicy.data
    ? grantsAudience(savedPolicy.data.grants)
    : null;
  const actionModel = getAgentActionModel({
    kind,
    agent,
    agentRuntimeEnabled: runtimeEnabled,
  });
  const connectAction = agentAction(actionModel, "connect");
  const chatAction = agentAction(actionModel, "chat");
  // What stops the reader's runs of this agent now: every control that
  // starts one shows it instead of acting.
  const runBlock = useAgentRunBlock(agent.id, chatAction.startsRun === true);
  const cloneAction = agentAction(actionModel, "clone");
  const exportAction = agentAction(actionModel, "export");
  const historyAction = agentAction(actionModel, "history");
  const deleteAction = agentAction(actionModel, "delete");
  const environmentName = agent.environmentId
    ? environmentsData?.environments.find(
        (environment) => environment.id === agent.environmentId,
      )?.name
    : defaultEnvironment.name;
  // The record's own resource, not the route family's: a legacy profile shown
  // under the proxy pages is authorized as an `agent` everywhere, version
  // history included.
  const { data: canReadResource } = useHasPermissions({
    [resource]: ["read"],
  });
  // The messaging-channel editor reads the org's channel bindings, so the
  // section only exists for a reader who may see them — the same check the
  // editor's own host used to make inline.
  const { data: canReadAgentTriggers } = useHasPermissions({
    organizationSettings: ["read"],
  });

  const showConnect = connectAction.visible;
  const hasAgentRuntime =
    runtimeEnabled && kind === "agent" && agent.runtime != null;
  const runsQuery = useAgentRuns(agent.id, hasAgentRuntime);
  // A failed lookup keeps its recovery surface accessible; only a known
  // empty result hides the tab. While the list loads, a link that asked for
  // runs keeps them, so the page does not flash another section first.
  const hasRuns =
    hasAgentRuntime &&
    ((runsQuery.data?.length ?? 0) > 0 ||
      runsQuery.isError ||
      (runsQuery.isPending && searchParams.get("section") === "runs"));

  // The record's own sections, listed down the side of its page. The setup
  // wizard's steps supply the editable ones, in the order it walks them, with
  // the messaging channels between Tools and Advanced; Connect and Runs
  // are the two views onto a configured record and follow them.
  const steps = getAgentSetupSteps({
    agentType: agent.agentType,
    builtIn: isBuiltIn,
    canReadTriggers: !!canReadAgentTriggers,
  });
  // A built-in subagent is reached by the agents that delegate to it, never by
  // a person in a channel, so it has no assignments to make.
  const hasMessagingChannels =
    kind === "agent" && !isBuiltIn && !!canReadAgentTriggers;
  // A gateway exists to be connected to, so that is where it opens and what
  // its tab bar leads with. An agent opens on its own configuration.
  const connectFirst = kind === "mcp_gateway" && showConnect;
  // A gateway configures in one tab: it has no messaging channels and a short
  // Advanced, so three tabs made the reader choose between them before they
  // could change anything. An agent keeps them apart — its configuration is
  // long enough that one tab would be a wall.
  const oneSettingsTab = kind === "mcp_gateway";
  // An agent's page is an overview of it: what it needs, where it gets work,
  // what it is told. Its configuration is edited on its own page, and its A2A
  // details open from the overview rather than taking a tab.
  const overviewOnly = kind === "agent";
  const sections: AgentDetailSection[] = overviewOnly
    ? ["general", ...(hasRuns ? (["runs"] as const) : [])]
    : [
        ...(connectFirst ? (["connect"] as const) : []),
        ...(oneSettingsTab
          ? (["settings"] as const)
          : [
              "general" as const,
              ...(steps.some((step) => step.id === "tools")
                ? (["tools"] as const)
                : []),
              ...((runtimeEnabled || agent.runtime != null) &&
              kind === "agent" &&
              !isBuiltIn
                ? (["runtime"] as const)
                : []),
              ...(hasMessagingChannels ? (["messaging"] as const) : []),
              ...(steps.some((step) => step.id === "advanced")
                ? (["advanced"] as const)
                : []),
            ]),
        ...(hasRuns ? (["runs"] as const) : []),
        ...(showConnect && !connectFirst ? (["connect"] as const) : []),
      ];
  // Permissions live at the foot of the configuration tab now. Old links
  // that ask for them land there.
  const configurationSection = oneSettingsTab ? "settings" : "general";
  const rawSectionParam = searchParams.get("section");
  const sectionParam =
    rawSectionParam === "permissions" ? configurationSection : rawSectionParam;
  const section = resolveAgentDetailSection(sections, sectionParam);
  // An agent's overview edits nothing; who can use it is set on its edit page.
  const showPermissions =
    !overviewOnly && !isBuiltIn && section === configurationSection;
  // Which form group is on screen, if any. Connect and Runs are not the
  // form's, so they answer undefined and it is not mounted at all.
  const activeFormGroups: readonly AgentFormSection[] =
    !overviewOnly && section in AGENT_SECTION_FORM_GROUPS
      ? AGENT_SECTION_FORM_GROUPS[
          section as keyof typeof AGENT_SECTION_FORM_GROUPS
        ]
      : [];

  // A `?section=` this record has none of (a gateway sent to
  // `?section=runs`, or a typo) silently resolves to the first one.
  // Correct the URL to match, so a reload, a copied link or the back button
  // does not keep asking for a section that is not on this page.
  const [a2aOpen, setA2aOpen] = useState(false);
  useEffect(() => {
    if (!rawSectionParam || rawSectionParam === section) return;
    // Links from before the overview: an agent's settings sections now live
    // on its edit page, and its A2A details in a dialog here.
    if (overviewOnly) {
      const step = LEGACY_AGENT_SECTION_STEPS[rawSectionParam];
      if (step !== undefined) {
        router.replace(agentEditHref(agent.id, step ?? undefined));
        return;
      }
      if (rawSectionParam === "connect") {
        setA2aOpen(showConnect);
        return;
      }
    }
    // Wait for configuration before treating the requested tab as invalid.
    if (
      sectionParam === "runs" &&
      (isRuntimeFeaturePending || (hasAgentRuntime && runsQuery.isPending))
    )
      return;
    router.replace(agentDetailHref(kind, agent.id, section), { scroll: false });
  }, [
    rawSectionParam,
    sectionParam,
    section,
    kind,
    agent.id,
    router,
    hasAgentRuntime,
    isRuntimeFeaturePending,
    runsQuery.isPending,
    overviewOnly,
    showConnect,
  ]);

  // Unsaved edits guard every way off the current tab that is not a save:
  // another tab, the back link, the header's own links. The pending
  // destination is parked here and taken once the guard lets go.
  const [formDirty, setFormDirty] = useState(false);
  const [permissionsDirty, setPermissionsDirty] = useState(false);
  const isDirty = formDirty || permissionsDirty;
  useBeforeUnloadWhileDirty(isDirty);
  // The permissions block saves through the configuration's own footer, so
  // one "Save changes" covers both. The footer is portaled below the block.
  const savePermissionsRef = useRef<(() => Promise<void>) | null>(null);
  const registerPermissionsSave = useCallback(
    (save: (() => Promise<void>) | null) => {
      savePermissionsRef.current = save;
    },
    [],
  );
  const [footerSlot, setFooterSlot] = useState<HTMLDivElement | null>(null);
  const [savingPermissions, setSavingPermissions] = useState(false);
  const savePermissions = useCallback(async () => {
    const save = savePermissionsRef.current;
    if (!save) return;
    setSavingPermissions(true);
    try {
      await save();
    } finally {
      setSavingPermissions(false);
    }
  }, []);
  const pendingHrefRef = useRef<string | null>(null);
  const guard = useUnsavedChangesGuard({
    isDirty,
    onOpenChange: (open) => {
      if (open) return;
      const href = pendingHrefRef.current;
      pendingHrefRef.current = null;
      // A tab change is the same page with another query, so it replaces
      // rather than stacking a history entry per tab.
      if (href) {
        if (href.startsWith(pathname)) router.replace(href, { scroll: false });
        else router.push(href);
      }
    },
  });
  const requestNavigate = useCallback(
    (href: string) => {
      pendingHrefRef.current = href;
      guard.requestClose();
    },
    [guard],
  );
  // Every in-app link, not only the ones this page renders: the configuration
  // is the page now, so the sidebar and anything else on screen would
  // otherwise discard unsaved edits without asking.
  useGuardedInAppNavigation({ isDirty, onRequestNavigate: requestNavigate });

  // `?openTools=true` (from "add tools to this gateway" links) pops the tools
  // picker open on the tools tab. "All" gateways hide the tool editor (there
  // is nothing to pick), so only Custom ones get the auto-open.
  const openToolsCombobox =
    (section === "tools" || section === "settings") &&
    searchParams.get("openTools") === "true" &&
    !agent.accessAllTools;

  const [cloning, setCloning] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [deleteRequested, setDeleteRequested] = useState(false);
  const exportAgent = useExportAgent();
  const deleteAgent = useDeleteProfile();

  // Export exists on the agents family alone, so on the other two it is
  // absent rather than refused: there is no such action for the menu to
  // refuse. Everything the family does offer stays in the menu with its
  // reason.
  const hasExport = kind === "agent";
  // Why a mutating action is refused, when it is refused. Built-in records
  // belong to nobody and are org-wide, so they answer to the resource admin
  // rather than to the scope check every other record answers to. The name
  // comes from the lexicon rather than from lowercasing the title-case plural,
  // which turned "MCP Gateways" into "mcp gateways".
  const refusalReason =
    lockedReason ??
    (isBuiltIn
      ? `Only an administrator can change a built-in ${config.singularInSentence}`
      : notYoursToChange({ resource: kind, scope: agent.scope }));
  // One reason per refusal, and the true one: a reader who holds no `create`
  // is refused by RBAC, not by whose record this is.
  const cloneReason = isBuiltIn
    ? `A built-in ${config.singularInSentence} cannot be cloned`
    : canCreate
      ? undefined
      : formatPermissionConstraint({ [resource]: ["create"] });
  const exportReason = isBuiltIn
    ? `A built-in ${config.singularInSentence} cannot be exported`
    : undefined;
  const historyReason = canReadResource
    ? undefined
    : formatPermissionConstraint({ [resource]: ["read"] });
  // `canDelete` is the delete permission AND the scope check AND not built-in,
  // so which of the three refused decides which sentence is the true one.
  const deleteReason = agent.isPersonalGateway
    ? "A personal MCP gateway is removed with its owner's account"
    : canDelete
      ? undefined
      : lockedReason
        ? lockedReason
        : isBuiltIn
          ? `A built-in ${config.singularInSentence} cannot be deleted`
          : canModify
            ? formatPermissionConstraint({ [resource]: ["delete"] })
            : refusalReason;

  const handleExport = () => {
    exportAgent.mutate(agent.id, {
      onSuccess: (data) => {
        if (!data) return;
        const blob = new Blob([JSON.stringify(data, null, 2)], {
          type: "application/json",
        });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `${agent.name.replace(/\s+/g, "-").toLowerCase()}-agent.json`;
        a.click();
        URL.revokeObjectURL(url);
      },
    });
  };

  const formAgentType = agent.agentType === "profile" ? "profile" : kind;
  // A gateway's settings are short, and who can use it is what someone opens
  // them to check, so the block sits under the description instead of after
  // every other field.
  const accessBesideDescription =
    showPermissions && kind === "mcp_gateway" && activeFormGroups.length > 0;
  const permissionsBlock = (
    <ResourcePermissions
      resource={permissionResource}
      scope={agent.id}
      onDirtyChange={setPermissionsDirty}
      registerSave={registerPermissionsSave}
      lockedReason={
        agent.isPersonalGateway
          ? "A personal MCP gateway is only for its owner."
          : lockedReason && `${lockedReason}.`
      }
    />
  );

  return (
    <PageLayout
      maxWidth="wizard"
      minWidth="phone"
      // A scrolling box would trap the sticky save footer, so it could not
      // pin to the bottom of the window. Only the wide sections, such as
      // Runs, need one.
      contentOverflowX={activeFormGroups.length > 0 ? "clip" : "auto"}
      icon={
        <AgentIcon
          icon={agent.icon}
          fallbackType={config.defaultIconType}
          size={24}
        />
      }
      title={
        <div className="flex min-w-0 items-center gap-2">
          <span className="min-w-0 truncate">{agent.name}</span>
          {isBuiltIn && <BuiltInAgentBadge className="font-normal" />}
          {audience && (
            // The owner rides in the chip: who it reaches and who to ask,
            // read together. A built-in record belongs to nobody.
            <span className="hidden sm:contents">
              <AudienceChip
                compact={kind === "agent"}
                audience={audience}
                owner={isBuiltIn ? null : agent.createdBy}
              />
            </span>
          )}
          {hasAgentRuntime && agent.runtime && (
            // Named, and linked to its settings, for the people who
            // administer runtimes; the icon for everyone else.
            <span className="hidden sm:contents">
              <AgentRuntimeBadge
                runtime={agent.runtime}
                appearance="icon"
                fallback="icon"
              />
            </span>
          )}
          {kind === "mcp_gateway" && environmentName && (
            <Badge variant="outline" className="font-normal">
              {environmentName}
            </Badge>
          )}
        </div>
      }
      documentTitle={agent.name}
      backLink={<PageBackLink href={backHref}>{backLabel}</PageBackLink>}
      description={
        // A description has no length limit, and the header stays on screen
        // on every tab: it keeps to one line, two on a phone.
        <span
          className="line-clamp-2 sm:line-clamp-1"
          title={agent.description ?? undefined}
        >
          {isBuiltIn && agent.description ? (
            <>
              {agent.description.replace(/\.?$/, ".")}{" "}
              <ExternalDocsLink
                href={getDocsUrl(DocsPage.PlatformBuiltInSubagents)}
                className="underline"
                showIcon={false}
              >
                Learn more
              </ExternalDocsLink>
            </>
          ) : (
            (agent.description ?? "")
          )}
        </span>
      }
      tabs={
        // A single-section page is not a tabbed one: a built-in record has
        // only its General, so it renders no bar naming it.
        sections.length > 1
          ? sections.map((entry) => ({
              label: sectionLabel(entry, kind),
              href: agentDetailHref(kind, agent.id, entry),
              testId: `${E2eTestId.AgentSetupStep}-${entry}`,
              selected: entry === section,
            }))
          : []
      }
      // Every section is a tab, so the mobile row keeps them all rather than
      // folding the last two into an overflow popover.
      mobileVisibleCount={sections.length}
      actionButton={
        // Configuration is the page itself now, so the header carries only
        // what the page cannot: chatting with the record, and the actions
        // that act on it as a whole.
        <div className="flex shrink-0 items-center gap-2">
          {overviewOnly && !isGone && (
            <>
              <Button
                variant="outline"
                size="icon-sm"
                className="sm:hidden"
                asChild
              >
                <Link
                  href={agentEditHref(agent.id)}
                  aria-label={canEdit ? "Edit" : "View settings"}
                  title={canEdit ? "Edit" : "View settings"}
                >
                  <Pencil className="size-4" />
                </Link>
              </Button>
              <Button
                variant="outline"
                size="sm"
                className="hidden sm:inline-flex"
                asChild
              >
                <Link href={agentEditHref(agent.id)}>
                  <Pencil className="h-4 w-4" />
                  <span>{canEdit ? "Edit" : "View settings"}</span>
                </Link>
              </Button>
            </>
          )}
          {chatAction.visible && chatAction.href && runBlock && (
            <span className="hidden sm:inline-flex">
              <ButtonWithTooltip
                variant="outline"
                size="sm"
                disabled
                disabledText={runBlock}
              >
                <TerminalSquare className="h-4 w-4" />
                <span>{chatAction.label}</span>
              </ButtonWithTooltip>
            </span>
          )}
          {chatAction.visible && chatAction.href && !runBlock && (
            <Button
              variant="outline"
              size="sm"
              className={chatAction.startsRun ? "hidden sm:inline-flex" : ""}
              asChild
            >
              <Link href={chatAction.href}>
                {chatAction.startsRun ? (
                  <TerminalSquare className="h-4 w-4" />
                ) : (
                  <MessageSquare className="h-4 w-4" />
                )}
                <span>{chatAction.label}</span>
              </Link>
            </Button>
          )}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="outline" size="icon-sm">
                <MoreHorizontal className="h-4 w-4" />
                <span className="sr-only">More actions</span>
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {chatAction.visible &&
                chatAction.href &&
                chatAction.startsRun && (
                  <>
                    {runBlock ? (
                      <div className="sm:hidden">
                        <KebabItem
                          icon={<TerminalSquare className="h-4 w-4" />}
                          label={chatAction.label}
                          reason={runBlock}
                          onSelect={() => {}}
                        />
                      </div>
                    ) : (
                      <DropdownMenuItem className="sm:hidden" asChild>
                        <Link href={chatAction.href}>
                          <TerminalSquare className="size-4" />
                          <span>{chatAction.label}</span>
                        </Link>
                      </DropdownMenuItem>
                    )}
                    <DropdownMenuSeparator className="sm:hidden" />
                  </>
                )}
              {/* Every item this family offers is here whether or not the
                  reader may take it: an action that vanishes leaves them
                  nothing to read, and a menu whose items all vanish opens on
                  its own divider. */}
              <KebabItem
                icon={<Copy className="h-4 w-4" />}
                label={cloneAction.label}
                reason={cloneReason}
                onSelect={() => setCloning(true)}
              />
              {hasExport && (
                <KebabItem
                  icon={<Download className="h-4 w-4" />}
                  label={exportAction.label}
                  reason={exportReason}
                  isBusy={exportAgent.isPending}
                  onSelect={handleExport}
                />
              )}
              <KebabItem
                icon={<History className="h-4 w-4" />}
                label={historyAction.label}
                reason={historyReason}
                onSelect={() => setHistoryOpen(true)}
              />
              <DropdownMenuSeparator />
              <KebabItem
                variant="destructive"
                icon={<Trash2 className="h-4 w-4" />}
                label={deleteAction.label}
                reason={deleteReason}
                onSelect={() => setDeleteRequested(true)}
              />
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      }
    >
      {hasAgentRuntime && !isGone && (
        <div className="mb-4 empty:hidden">
          <AgentSavedSetupBanner
            agentId={agent.id}
            // Runtime credentials are secrets people enter by hand, so the
            // IaC lock leaves them alone: only the grant decides.
            canEditAgent={canUpdate}
          />
        </div>
      )}
      {section === "general" &&
        kind === "agent" &&
        !isBuiltIn &&
        !isGone &&
        !agent.accessAllTools && (
          <div className="mb-4 empty:hidden">
            <AgentChannelToolsNotice agentId={agent.id} canAssign={canEdit} />
          </div>
        )}
      {section === "general" && kind === "agent" && !isBuiltIn && !isGone && (
        <div className="mb-4">
          <AgentWorkSources
            agentId={agent.id}
            hasRuntime={hasAgentRuntime}
            runtimeAvailable={runtimeEnabled && canEdit}
            chatHref={
              chatAction.visible && chatAction.href ? chatAction.href : null
            }
            onShowA2a={showConnect ? () => setA2aOpen(true) : undefined}
            runBlock={runBlock}
            account={
              hasAgentRuntime &&
              chatAction.visible &&
              runtimeEnabled &&
              agent.runtime ? (
                <AgentRuntimeAccountRow
                  agentId={agent.id}
                  runtime={agent.runtime}
                  agentClaudeModel={agent.runtime.claudeCode?.model}
                  declarations={agent.runtime.credentials ?? []}
                  canEditAgent={canUpdate}
                />
              ) : null
            }
          />
        </div>
      )}
      <div className="min-w-0">
        {section === "runs" ? (
          <AgentRuns agentId={agent.id} />
        ) : section === "connect" ? (
          <AgentConnectContent kind={kind} agent={agent} />
        ) : (
          <div className="space-y-4">
            {isGone ? (
              <Alert variant="destructive">
                <AlertDescription>
                  This {config.singularInSentence} is no longer available — it
                  was deleted while you were editing it. Your unsaved changes
                  cannot be saved; copy anything you need before leaving.
                </AlertDescription>
              </Alert>
            ) : (
              !overviewOnly &&
              !canEdit &&
              !isAccessPending && (
                <Alert>
                  <Info className="h-4 w-4" />
                  <AlertDescription>
                    You can view this {config.singularInSentence}&apos;s
                    configuration but not change it. {refusalReason}.
                  </AlertDescription>
                </Alert>
              )
            )}

            {overviewOnly && section === "general" && (
              <AgentInstructionsCard
                agent={agent}
                editHref={agentEditHref(agent.id)}
                canEdit={canEdit}
              />
            )}
            {overviewOnly &&
              section === "general" &&
              kind === "agent" &&
              !isBuiltIn && (
                <AgentSchedulesSection
                  runBlock={runBlock}
                  agentId={agent.id}
                  agentName={agent.name}
                />
              )}
            {overviewOnly &&
              section === "general" &&
              kind === "agent" &&
              !isBuiltIn && (
                <AgentWebhookTriggersSection
                  agentId={agent.id}
                  canEdit={canEdit}
                />
              )}
            {activeFormGroups.length > 0 && (
              <AgentForm
                afterDescription={
                  accessBesideDescription ? permissionsBlock : undefined
                }
                // A fresh mount per agent and per section: the form seeds
                // several sets from per-agent reads and would otherwise carry
                // one section's pending state into the next.
                key={`${agent.id}:${section}`}
                agent={agent}
                agentType={formAgentType}
                defaultIconType={config.defaultIconType}
                sections={activeFormGroups}
                readOnly={!canEdit}
                openToolsCombobox={openToolsCombobox}
                onDirtyChange={setFormDirty}
                // The form saves first; its grants follow once it has.
                onSaved={
                  showPermissions ? () => void savePermissions() : undefined
                }
                footer={({
                  formId,
                  isSaving: formSaving,
                  isDirty: fieldsDirty,
                  canSubmit,
                  readOnly,
                }) => {
                  const isSaving = formSaving || savingPermissions;
                  const saveForm = fieldsDirty && !readOnly;
                  // Share the create flow's sticky row and primary-action
                  // alignment so saving stays in reach on long forms.
                  // Nothing to save onto once the record is gone; the PUT would
                  // only come back 404. A reader who cannot change it has no
                  // save row unless they can change the resource permissions.
                  const row =
                    readOnly && !permissionsDirty ? null : (
                      <WizardFooter className="sm:justify-end">
                        <Button
                          // With only the grants changed there is no form to
                          // submit, so the button saves them directly.
                          type={saveForm ? "submit" : "button"}
                          size="sm"
                          form={saveForm ? formId : undefined}
                          onClick={
                            saveForm ? undefined : () => void savePermissions()
                          }
                          disabled={
                            isGone ||
                            isSaving ||
                            (saveForm ? !canSubmit : !permissionsDirty)
                          }
                          data-testid={E2eTestId.AgentSetupSubmitButton}
                        >
                          {isSaving ? (
                            <>
                              <Loader2 className="h-4 w-4 animate-spin" />
                              <span>Saving...</span>
                            </>
                          ) : (
                            <span>Save changes</span>
                          )}
                        </Button>
                      </WizardFooter>
                    );
                  // Below the permissions block when it is on this tab.
                  if (showPermissions)
                    return footerSlot ? createPortal(row, footerSlot) : null;
                  return row;
                }}
              />
            )}
            {showPermissions && !accessBesideDescription && (
              // Just the block, inline with the fields above it. It takes
              // back the form's bottom padding to sit at field spacing.
              <div className="-mt-6">{permissionsBlock}</div>
            )}
            {showPermissions && (
              // The slot, not the row inside it, sticks: a sticky element
              // only sticks within its parent, and the row's parent is this.
              <div
                ref={setFooterSlot}
                className="sm:sticky sm:bottom-0 sm:z-10"
              />
            )}
          </div>
        )}
      </div>

      {hasAgentRuntime && !isGone && (
        <AgentRuntimeCredentialsDeepLink
          key={agent.id}
          agentId={agent.id}
          declarations={agent.runtime?.credentials ?? []}
          canEditAgent={canUpdate}
        />
      )}
      {overviewOnly && showConnect && (
        <StandardDialog
          open={a2aOpen}
          onOpenChange={(open) => {
            setA2aOpen(open);
            if (!open && rawSectionParam === "connect") {
              router.replace(agentDetailHref(kind, agent.id), {
                scroll: false,
              });
            }
          }}
          title="Send it tasks over A2A"
          description="Point an A2A client at this agent. Its calls are logged and guarded like any other task."
          size="large"
        >
          <AgentConnectContent kind={kind} agent={agent} />
        </StandardDialog>
      )}
      <UnsavedChangesDialog
        open={guard.confirmOpen}
        onKeepEditing={() => {
          pendingHrefRef.current = null;
          guard.keepEditing();
        }}
        onDiscard={guard.discardChanges}
      />
      <CloneAgentDialog
        agent={cloning ? agent : null}
        onOpenChange={(open) => {
          if (!open) setCloning(false);
        }}
        onCloned={(cloned) => {
          // Land on the clone's Configuration tab so it can be renamed
          // straight away.
          router.push(agentConfigureHref(kind, cloned.id, "configuration"));
        }}
      />
      <AgentVersionHistoryDialog
        agentId={historyOpen ? agent.id : null}
        canModify={canModify}
        onOpenChange={(open) => {
          if (!open) setHistoryOpen(false);
        }}
      />
      {deleteRequested && (
        <DeleteConfirmDialog
          open
          onOpenChange={(open) => {
            if (!open) setDeleteRequested(false);
          }}
          title={`Delete ${config.singular}`}
          description={`Are you sure you want to delete this ${config.singular}? It moves to Deleted, where it can be restored.`}
          isPending={deleteAgent.isPending}
          // `mutate` with callbacks rather than an awaited `mutateAsync`: the
          // query layer rejects on failure (and toasts), and an unhandled
          // rejection here would take the page down instead.
          onConfirm={() => {
            deleteAgent.mutate(agent.id, {
              onSuccess: (result) => {
                if (!result) return;
                toast.success(`${config.singular} deleted successfully`);
                setDeleteRequested(false);
                onDeleted();
              },
            });
          }}
          confirmLabel={`Delete ${config.singular}`}
          pendingLabel="Deleting..."
        />
      )}
    </PageLayout>
  );
}

/**
 * One item of the header's kebab, refused in place rather than removed.
 *
 * `reason` is why the reader may not take the action, and `undefined` means
 * they may. `aria-disabled` rather than Radix's `disabled`: a disabled item is
 * taken out of the menu's roving focus and typeahead, which would put the
 * reason out of reach of exactly the users it is written for. The refusal is
 * enforced by preventing the select and the click instead.
 */

/**
 * What a section is called on this record's page. Connect is the exception:
 * an agent is reached over A2A, a gateway by an MCP client, so the tab is
 * named for the protocol on the family that has one.
 */
function sectionLabel(
  section: AgentDetailSection,
  kind: AgentPageKind,
): string {
  if (section === "connect" && kind === "agent") return "A2A";
  if (section === "general" && kind === "agent") return "Overview";
  return AGENT_SECTION_LABELS[section];
}

const AGENT_SECTION_LABELS: Record<AgentDetailSection, string> = {
  permissions: "Permissions",
  settings: "Settings",
  general: "General",
  tools: "Tools, Skills & Knowledge",
  messaging: "Triggers & Channels",
  runtime: "Agent Runtime",
  advanced: "Advanced",
  connect: "Connect",
  runs: "Runs",
};

/**
 * Where a `?section=` from before the overview now lands for an agent: its
 * edit page, on the step that holds that section (`null` is the first step).
 */
const LEGACY_AGENT_SECTION_STEPS: Partial<
  Record<string, AgentSetupStepId | null>
> = {
  tools: "tools",
  messaging: "messaging",
  advanced: "advanced",
  runtime: null,
  permissions: null,
};

/** The agent's instructions, read-only, with the way to change them. */
function AgentInstructionsCard({
  agent,
  editHref,
  canEdit,
}: {
  agent: Agent;
  editHref: string;
  canEdit: boolean;
}) {
  return (
    <section
      aria-labelledby="agent-instructions"
      className="overflow-hidden rounded-xl border bg-card"
    >
      <div className="flex items-center justify-between gap-3 border-b bg-muted/40 px-5 py-3">
        <h2 id="agent-instructions" className="text-sm font-semibold">
          Instructions
        </h2>
        <Button variant="ghost" size="sm" asChild>
          <Link href={editHref}>{canEdit ? "Edit" : "View settings"}</Link>
        </Button>
      </div>
      {agent.systemPrompt?.trim() ? (
        <p className="max-h-80 overflow-y-auto whitespace-pre-wrap px-5 py-4 font-mono text-[13px] leading-relaxed text-muted-foreground">
          {agent.systemPrompt}
        </p>
      ) : (
        <p className="px-5 py-4 text-sm text-muted-foreground">
          No instructions yet.
        </p>
      )}
    </section>
  );
}

function DetailPageSkeleton() {
  return (
    <div className="space-y-4">
      <Skeleton className="h-40 rounded-xl" />
      <Skeleton className="h-80 rounded-xl" />
    </div>
  );
}
