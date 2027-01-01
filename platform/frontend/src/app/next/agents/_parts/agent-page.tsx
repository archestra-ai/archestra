"use client";

import { BUILT_IN_AGENT_IDS } from "@archestra/shared";
import {
  Clock,
  Copy,
  Download,
  History,
  MessageSquare,
  MoreHorizontal,
  Pencil,
  Share2,
  Trash2,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { listBackLink } from "@/app/next/_parts/my-list";
import { AgentForm } from "@/components/agent-form";
import { AgentIcon } from "@/components/agent-icon";
import {
  agentAction,
  getAgentActionModel,
} from "@/components/agent-pages/agent-actions-model";
import { AgentChannelToolsNotice } from "@/components/agent-pages/agent-channel-tools-notice";
import { AgentConnectContent } from "@/components/agent-pages/agent-connect-content";
import { AgentRuns } from "@/components/agent-pages/agent-runs";
import { useAgentAccess } from "@/components/agent-pages/use-agent-access";
import { AgentRuntimeAccountRow } from "@/components/agent-runtime-account-row";
import { AgentRuntimeCredentialsDeepLink } from "@/components/agent-runtime-credentials-dialog";
import { AgentSavedSetupBanner } from "@/components/agent-saved-setup-banner";
import { Button } from "@/components/kit/button";
import { Card } from "@/components/kit/card";
import { Chip } from "@/components/kit/chip";
import { Dialog } from "@/components/kit/dialog";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
} from "@/components/kit/menu";
import { Notice } from "@/components/kit/notice";
import {
  PAGE_COLUMN_CLASS,
  PageBar,
  PageTitle,
} from "@/components/kit/page-header";
import { RecordStepper } from "@/components/kit/record-stepper";
import { SaveBar } from "@/components/kit/save-bar";
import { Section, SectionStack } from "@/components/kit/section";
import { Tooltip } from "@/components/kit/tooltip";
import { UnsavedPageGuard } from "@/components/kit/unsaved-page-guard";
import Link from "@/components/link";
import { ResourceAccessSection } from "@/components/resource-access-section";
import { AgentSchedulesSection } from "@/components/scheduled-tasks/agent-schedules-section";
import { AgentWebhookTriggersSection } from "@/components/webhook-triggers/agent-webhook-triggers-section";
import { useAgentRuns } from "@/lib/agent-runtime.query";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useFeature } from "@/lib/config/config.query";
import { useAgentRunBlock } from "@/lib/hooks/use-agent-run-block";
import { useRouter, useSearchParams } from "@/lib/navigation";
import { formatRelativeTimeFromNow } from "@/lib/utils/date-time";
import { cn } from "@/lib/utils/tailwind";
import { useAgentActionDialogs } from "./agent-action-dialogs";
import { agentActionReasons } from "./agent-action-reasons";
import { agentHref, legacySectionTarget } from "./agent-links";
import type { Agent } from "./agent-types";
import { FormStateBridge, type FormState } from "./form-state-bridge";
import { GiveItWorkSection } from "./give-it-work";
import { useAgentNeighbours } from "./list-order";
import { runtimeLabel } from "./runtime-label";

/** Built-in agents whose access can be set, as on the old editor. */
const BUILT_INS_WITH_ACCESS = new Set<string>([
  BUILT_IN_AGENT_IDS.SRE,
  BUILT_IN_AGENT_IDS.PLATFORM_KEEPER,
  BUILT_IN_AGENT_IDS.OPENAPPA_CONFIG,
]);

/** How long a form save may take to start before it counts as refused. */
const FORM_SAVE_START_MS = 1500;

/**
 * One agent's page. The header, the tabs, where people use it, schedules and
 * who can use it are drawn with the kit. Its settings (name, instructions,
 * model, tools, triggers and channels, runtime, advanced: every page of
 * the old editor) are the shared agent form, the
 * same one the old pages use, until they are redesigned. One bar saves the
 * form and the access list together.
 */
export function AgentPage({
  agent,
  isGone = false,
  onDeleted,
}: {
  agent: Agent;
  /** The agent was deleted elsewhere; this is the last copy held. */
  isGone?: boolean;
  /** After Delete succeeds; the page leaves for the list. */
  onDeleted?: () => void;
}) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const access = useAgentAccess(agent, "agent");
  const { data: canCreate } = useHasPermissions({ agent: ["create"] });
  const { data: canRead } = useHasPermissions({ agent: ["read"] });
  const runtimeEnabled = useFeature("agentRuntime") === true;
  const isBuiltIn = !!agent.builtIn;
  const runtime = agent.runtime ?? null;
  const hasAgentRuntime = runtimeEnabled && runtime != null;
  const canEdit = access.canEdit && !isGone;
  const showPermissions =
    !isBuiltIn ||
    BUILT_INS_WITH_ACCESS.has(agent.builtInAgentConfig?.name ?? "");

  // ===== The form and the access list report up =====
  const [revision, setRevision] = useState(0);
  const [formState, setFormState] = useState<FormState | null>(null);
  const [permissionsDirty, setPermissionsDirty] = useState(false);
  const permissionsSave = useRef<(() => Promise<void>) | null>(null);
  const pendingFormSave = useRef<{
    resolve: (ok: boolean) => void;
    started: boolean;
  } | null>(null);
  const handleFormState = (state: FormState) => {
    setFormState(state);
    const pending = pendingFormSave.current;
    if (!pending) return;
    if (state.isSaving) pending.started = true;
    // The save ended without `onSaved`: the server refused it, and the form
    // says why next to the field.
    else if (pending.started) {
      window.setTimeout(() => {
        if (pendingFormSave.current !== pending) return;
        pendingFormSave.current = null;
        pending.resolve(false);
      }, 100);
    }
  };
  const submitForm = () =>
    new Promise<boolean>((resolve) => {
      const form = formState
        ? (document.getElementById(formState.formId) as HTMLFormElement | null)
        : null;
      if (!form) {
        resolve(false);
        return;
      }
      const pending = { resolve, started: false };
      pendingFormSave.current = pending;
      form.requestSubmit();
      // A form that did not start saving refused its own fields.
      window.setTimeout(() => {
        if (pendingFormSave.current !== pending || pending.started) return;
        pendingFormSave.current = null;
        resolve(false);
      }, FORM_SAVE_START_MS);
    });

  // ===== Save =====
  const [saving, setSaving] = useState(false);
  const [tried, setTried] = useState(false);
  const changes = [
    ...(formState?.isDirty ? ["Settings"] : []),
    ...(permissionsDirty ? ["Visibility and Promotion"] : []),
  ];
  const problem =
    formState?.isDirty && !formState.canSubmit && !formState.isSaving
      ? "Fix the settings marked below."
      : null;
  const save = async () => {
    setTried(true);
    if (problem || saving || isGone) return;
    setSaving(true);
    try {
      if (formState?.isDirty) {
        const ok = await submitForm();
        if (!ok) return;
      }
      if (permissionsDirty) await permissionsSave.current?.();
      setTried(false);
    } catch {
      // The request's own toast says what failed; the edits stay.
    } finally {
      setSaving(false);
    }
  };
  const discard = () => {
    setRevision((value) => value + 1);
    setPermissionsDirty(false);
    setTried(false);
  };

  // The form focuses its name field when it mounts, which would open this
  // page scrolled down to Settings. Start at the top instead.
  useEffect(() => {
    const timer = window.setTimeout(() => {
      const active = document.activeElement;
      if (active instanceof HTMLElement && active.id === "agentName") {
        active.blur();
        // The app shell scrolls an inner container, not the window.
        let scroller = active.parentElement;
        while (scroller && scroller.scrollHeight <= scroller.clientHeight) {
          scroller = scroller.parentElement;
        }
        scroller?.scrollTo({ top: 0 });
        window.scrollTo({ top: 0 });
      }
    }, 0);
    return () => window.clearTimeout(timer);
  }, []);

  // ===== Actions =====
  const actionModel = getAgentActionModel({
    kind: "agent",
    agent,
    agentRuntimeEnabled: runtimeEnabled,
  });
  const chatAction = agentAction(actionModel, "chat");
  const connectAction = agentAction(actionModel, "connect");
  const runBlock = useAgentRunBlock(agent.id, chatAction.startsRun === true);
  const reasons = agentActionReasons({
    builtIn: isBuiltIn,
    agentType: agent.agentType,
    scope: agent.scope,
    lockedReason: access.lockedReason,
    canUpdate: access.canUpdate,
    canDelete: access.canDelete,
    canRead: !!canRead,
    canCreate: !!canCreate,
  });
  const actions = useAgentActionDialogs({ onDeleted });
  const renameRequested = useRef(false);
  const neighbours = useAgentNeighbours(agent.id);

  // ===== Tabs and old links =====
  const runsQuery = useAgentRuns(agent.id, hasAgentRuntime);
  const rawTab = searchParams.get("tab");
  const legacy = legacySectionTarget(searchParams.get("section"));
  const wantsRuns = rawTab === "runs" || legacy?.tab === "runs";
  const hasRuns =
    hasAgentRuntime &&
    ((runsQuery.data?.length ?? 0) > 0 ||
      runsQuery.isError ||
      (runsQuery.isPending && wantsRuns));
  const tab = wantsRuns && hasRuns ? "runs" : "overview";
  const [a2aOpen, setA2aOpen] = useState(false);
  const showA2a = connectAction.visible;
  // `?section=` links from the old page: Runs is a tab, Connect opens the
  // A2A details, and the settings all sit on Overview.
  useEffect(() => {
    if (!legacy) return;
    if (legacy.openA2a) setA2aOpen(showA2a);
    if (legacy.tab === "runs" && runsQuery.isPending) return;
    router.replace(
      agentHref(agent.id, { tab: hasRuns ? legacy.tab : undefined }),
    );
  }, [agent.id, legacy, showA2a, hasRuns, runsQuery.isPending, router]);

  const refusal =
    !access.isPending && !access.canEdit
      ? (access.lockedReason ?? reasons.refusal)
      : null;
  const runtimeName = runtime ? runtimeLabel(runtime) : null;

  return (
    <>
      <PageBar
        tabs={
          hasRuns
            ? {
                "aria-label": "Agent",
                value: tab,
                items: [
                  {
                    value: "overview",
                    label: "Overview",
                    href: agentHref(agent.id),
                  },
                  {
                    value: "runs",
                    label: "Runs",
                    href: agentHref(agent.id, { tab: "runs" }),
                  },
                ],
              }
            : undefined
        }
        back={listBackLink("agents")}
        actions={
          <>
            {neighbours && <RecordStepper {...neighbours} />}
            {chatAction.visible &&
              chatAction.href &&
              !isGone &&
              (runBlock ? (
                <Tooltip content={runBlock}>
                  <Button type="button" aria-disabled>
                    <MessageSquare />
                    <span className="max-sm:sr-only">{chatAction.label}</span>
                  </Button>
                </Tooltip>
              ) : (
                <Button asChild>
                  <Link href={chatAction.href}>
                    <MessageSquare />
                    <span className="max-sm:sr-only">{chatAction.label}</span>
                  </Link>
                </Button>
              ))}
            <Menu>
              <MenuTrigger asChild>
                <Button
                  variant="ghost"
                  icon
                  type="button"
                  aria-label="More actions"
                >
                  <MoreHorizontal />
                </Button>
              </MenuTrigger>
              <MenuContent
                align="end"
                className="w-64"
                onCloseAutoFocus={(event) => {
                  if (!renameRequested.current) return;
                  renameRequested.current = false;
                  event.preventDefault();
                  // The name is edited in the settings form.
                  const input = document.getElementById(
                    "agentName",
                  ) as HTMLInputElement | null;
                  input?.scrollIntoView({ block: "center" });
                  input?.focus();
                  input?.select();
                }}
              >
                {!isBuiltIn && canEdit && tab === "overview" && (
                  <MenuItem
                    icon={<Pencil />}
                    onSelect={() => {
                      renameRequested.current = true;
                    }}
                  >
                    Rename
                  </MenuItem>
                )}
                {showA2a && (
                  <MenuItem icon={<Share2 />} onSelect={() => setA2aOpen(true)}>
                    Connect over A2A
                  </MenuItem>
                )}
                <MenuItem
                  icon={<Copy />}
                  reason={reasons.clone}
                  onSelect={() => actions.requestClone(agent)}
                >
                  Clone
                </MenuItem>
                <MenuItem
                  icon={<Download />}
                  reason={reasons.export}
                  onSelect={() => actions.exportAgent(agent)}
                >
                  Export
                </MenuItem>
                <MenuItem
                  icon={<History />}
                  reason={reasons.history}
                  onSelect={() =>
                    actions.requestHistory(agent.id, access.canModify)
                  }
                >
                  Version history
                </MenuItem>
                <MenuSeparator />
                <MenuItem
                  destructive
                  icon={<Trash2 />}
                  reason={isGone ? "Already deleted" : reasons.delete}
                  onSelect={() => actions.requestDelete(agent)}
                >
                  Delete
                </MenuItem>
              </MenuContent>
            </Menu>
          </>
        }
      />
      <div className={cn(PAGE_COLUMN_CLASS, "pt-8 pb-16")}>
        <UnsavedPageGuard changes={changes} onSave={() => void save()} />
        <PageTitle
          icon={<AgentIcon icon={agent.icon} size={24} />}
          title={
            <h1 className="truncate text-2xl leading-8 font-medium text-strong">
              {agent.name}
            </h1>
          }
          chips={
            <>
              {isBuiltIn && <Chip>Built-in</Chip>}
              {runtimeName && <Chip>{runtimeName}</Chip>}
              <Chip icon={<Clock aria-hidden />}>
                {agent.lastUsedAt
                  ? `Used ${formatRelativeTimeFromNow(agent.lastUsedAt)}`
                  : "Never used"}
              </Chip>
            </>
          }
        />

        <div className="flex flex-col gap-4 pt-8 empty:hidden">
          {isGone && (
            <Notice tone="error" title="This agent is no longer available">
              It was deleted while you were editing it. Your unsaved changes
              cannot be saved; copy anything you need before leaving.
            </Notice>
          )}
          {!isGone && refusal && (
            <Notice tone="info" title="View only">
              {`You can view this agent's configuration but not change it. ${refusal.replace(/\.?$/, ".")}`}
            </Notice>
          )}
          {hasAgentRuntime && !isGone && (
            <AgentSavedSetupBanner
              agentId={agent.id}
              canEditAgent={access.canUpdate}
            />
          )}
          {!isBuiltIn && !isGone && !agent.accessAllTools && (
            <AgentChannelToolsNotice agentId={agent.id} canAssign={canEdit} />
          )}
        </div>

        {tab === "runs" ? (
          <div className="pt-8">
            <AgentRuns agentId={agent.id} />
          </div>
        ) : (
          <div className="pt-8">
            <SectionStack>
              {!isBuiltIn && !isGone && (
                <GiveItWorkSection
                  agentId={agent.id}
                  hasRuntime={hasAgentRuntime}
                  runtimeAvailable={runtimeEnabled && canEdit}
                  chat={
                    chatAction.visible && chatAction.href
                      ? { href: chatAction.href, label: chatAction.label }
                      : null
                  }
                  runBlock={runBlock}
                  onShowA2a={showA2a ? () => setA2aOpen(true) : undefined}
                  account={
                    hasAgentRuntime && agent.runtime ? (
                      <AgentRuntimeAccountRow
                        agentId={agent.id}
                        runtime={agent.runtime}
                        agentClaudeModel={agent.runtime.claudeCode?.model}
                        declarations={agent.runtime.credentials ?? []}
                        canEditAgent={access.canUpdate}
                      />
                    ) : null
                  }
                />
              )}

              {!isBuiltIn && !isGone && (
                <AgentSchedulesSection
                  runBlock={runBlock}
                  agentId={agent.id}
                  agentName={agent.name}
                />
              )}

              {!isBuiltIn && !isGone && (
                <AgentWebhookTriggersSection
                  agentId={agent.id}
                  canEdit={canEdit}
                />
              )}

              {showPermissions && !isGone && (
                <ResourceAccessSection
                  key={`access-${revision}`}
                  resource="agent"
                  id={agent.id}
                  labels={agent.labels}
                  registerSave={(registered) => {
                    permissionsSave.current = registered;
                  }}
                  onDirtyChange={setPermissionsDirty}
                  variant="kit"
                />
              )}

              <Section title="Settings">
                <Card>
                  <AgentForm
                    // A fresh mount per agent, and again after Discard.
                    key={`${agent.id}:${revision}`}
                    agent={agent}
                    agentType="agent"
                    defaultIconType="agent"
                    readOnly={!canEdit}
                    openToolsCombobox={
                      searchParams.get("openTools") === "true" &&
                      !agent.accessAllTools
                    }
                    onSaved={() => {
                      const pending = pendingFormSave.current;
                      pendingFormSave.current = null;
                      pending?.resolve(true);
                    }}
                    footer={(state) => (
                      <FormStateBridge
                        state={state}
                        onChange={handleFormState}
                      />
                    )}
                  />
                </Card>
              </Section>
            </SectionStack>
          </div>
        )}

        <SaveBar
          changes={isGone ? [] : changes}
          problem={tried ? problem : null}
          saving={saving}
          onDiscard={discard}
          onSave={() => void save()}
        />
      </div>

      {hasAgentRuntime && !isGone && (
        <AgentRuntimeCredentialsDeepLink
          key={agent.id}
          agentId={agent.id}
          declarations={agent.runtime?.credentials ?? []}
          canEditAgent={access.canUpdate}
        />
      )}
      {showA2a && (
        <Dialog
          open={a2aOpen}
          onOpenChange={setA2aOpen}
          title="Send it tasks over A2A"
          description="Point an A2A client at this agent. Its calls are logged and guarded like any other task."
          size="lg"
        >
          <AgentConnectContent kind="agent" agent={agent} />
        </Dialog>
      )}
      {actions.dialogs}
    </>
  );
}
