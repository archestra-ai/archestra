"use client";

import {
  BUILT_IN_AGENT_DEFAULT_SYSTEM_PROMPTS,
  BUILT_IN_AGENT_IDS,
  MAX_SUGGESTED_PROMPT_TEXT_LENGTH,
  MAX_SUGGESTED_PROMPT_TITLE_LENGTH,
  MAX_SUGGESTED_PROMPTS,
} from "@archestra/shared";
import {
  Clock,
  Copy,
  Download,
  ExternalLink,
  History,
  MessageSquare,
  MoreHorizontal,
  Pencil,
  Share2,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { AgentIcon } from "@/components/agent-icon";
import { AgentIconPicker } from "@/components/agent-icon-picker";
import {
  ProfileLabels,
  type ProfileLabelsRef,
} from "@/components/agent-labels";
import {
  agentAction,
  getAgentActionModel,
} from "@/components/agent-pages/agent-actions-model";
import { AgentChannelToolsNotice } from "@/components/agent-pages/agent-channel-tools-notice";
import { AgentConnectContent } from "@/components/agent-pages/agent-connect-content";
import { agentEditHref } from "@/components/agent-pages/agent-page-config";
import { AgentRuns } from "@/components/agent-pages/agent-runs";
import { useAgentAccess } from "@/components/agent-pages/use-agent-access";
import { AgentRuntimeAccountRow } from "@/components/agent-runtime-account-row";
import { AgentRuntimeCredentialsDeepLink } from "@/components/agent-runtime-credentials-dialog";
import { AgentSavedSetupBanner } from "@/components/agent-saved-setup-banner";
import type { InitialPermissionGrant } from "@/components/initial-resource-permissions";
import { Button } from "@/components/kit/button";
import { Card } from "@/components/kit/card";
import { Chip } from "@/components/kit/chip";
import { ChoiceCards } from "@/components/kit/choice-card";
import { Dialog } from "@/components/kit/dialog";
import { Field, Input, Textarea } from "@/components/kit/field";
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
  TitleInput,
} from "@/components/kit/page-header";
import { RecordStepper } from "@/components/kit/record-stepper";
import { RowList, RowListAdd } from "@/components/kit/row-list";
import { SaveBar } from "@/components/kit/save-bar";
import { Section, SectionStack } from "@/components/kit/section";
import { Tabs } from "@/components/kit/tabs";
import { Tooltip } from "@/components/kit/tooltip";
import { UnsavedPageGuard } from "@/components/kit/unsaved-page-guard";
import Link from "@/components/link";
import { ResourceAccessSection } from "@/components/resource-access-section";
import { AgentSchedulesSection } from "@/components/scheduled-tasks/agent-schedules-section";
import { useAgentRuns } from "@/lib/agent-runtime.query";
import { useCreateProfile, useUpdateProfile } from "@/lib/agent.query";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useFeature } from "@/lib/config/config.query";
import { useAgentRunBlock } from "@/lib/hooks/use-agent-run-block";
import { useRouter, useSearchParams } from "@/lib/navigation";
import { formatRelativeTimeFromNow } from "@/lib/utils/date-time";
import { cn } from "@/lib/utils/tailwind";
import { useAgentActionDialogs } from "./agent-action-dialogs";
import { agentActionReasons } from "./agent-action-reasons";
import {
  type Agent,
  type AgentRuntime,
  changedSections,
  createBody,
  type Draft,
  type DraftSeed,
  draftProblem,
  rebaseDraft,
  type SuggestedPrompt,
  savedDraft,
  updateBody,
} from "./agent-draft";
import {
  AGENTS_HREF,
  agentHref,
  legacySectionTarget,
  NEW_AGENT_HREF,
} from "./agent-links";
import { CapabilitiesSections } from "./capabilities-section";
import { GiveItWorkSection } from "./give-it-work";
import { useAgentNeighbours } from "./list-order";
import { ModelSection } from "./model-section";
import { runtimeLabel } from "./runtime-label";

/** Built-in agents whose access can be set, as on the old editor. */
const BUILT_INS_WITH_ACCESS = new Set<string>([
  BUILT_IN_AGENT_IDS.SRE,
  BUILT_IN_AGENT_IDS.OPENAPPA_CONFIG,
]);

type CreateMode = {
  seed: DraftSeed;
  runtime: AgentRuntime | null;
  /** What the agent was started from, for the title's chip. */
  sourceLabel: string;
  /** Back to the source chooser. */
  backHref: string;
};

/**
 * One agent's page, to view, edit and create it. What it is told, which
 * model it answers with, its prompts, labels and who can use it are a draft
 * saved together with the bar; what it can reach (tools, subagents,
 * knowledge) saves as it is picked, as in chat. On a New page (`create`),
 * every field starts at its default and the bar creates it.
 */
export function AgentPage({
  agent,
  isGone = false,
  onDeleted,
  create,
}: {
  agent: Agent | null;
  /** The agent was deleted elsewhere; this is the last copy held. */
  isGone?: boolean;
  /** After Delete succeeds; the page leaves for the list. */
  onDeleted?: () => void;
  create?: CreateMode;
}) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const isNew = !agent;
  const access = useAgentAccess(agent, "agent");
  const { data: canCreate } = useHasPermissions({ agent: ["create"] });
  const { data: canRead } = useHasPermissions({ agent: ["read"] });
  const runtimeEnabled = useFeature("agentRuntime") === true;
  const isBuiltIn = !!agent?.builtIn;
  const runtime = agent ? (agent.runtime ?? null) : (create?.runtime ?? null);
  const hasAgentRuntime = runtimeEnabled && runtime != null;
  const canEdit = isNew ? !!canCreate : access.canEdit && !isGone;

  // ===== Draft =====
  const saved = useMemo(
    () =>
      agent ? savedDraft({ agent }) : savedDraft({ seed: create?.seed ?? {} }),
    [agent, create?.seed],
  );
  const [draft, setDraft] = useState<Draft>(saved);
  const previousSaved = useRef(saved);
  useEffect(() => {
    if (previousSaved.current === saved) return;
    const previous = previousSaved.current;
    previousSaved.current = saved;
    setDraft((current) =>
      rebaseDraft({ previous, next: saved, draft: current }),
    );
  }, [saved]);
  const set = <K extends keyof Draft>(key: K, value: Draft[K]) =>
    setDraft((current) => ({ ...current, [key]: value }));
  const [grants, setGrants] = useState<InitialPermissionGrant[]>([]);
  const [permissionsDirty, setPermissionsDirty] = useState(false);
  const permissionsSave = useRef<(() => Promise<void>) | null>(null);
  const labelsRef = useRef<ProfileLabelsRef>(null);
  // Remounts the editors that hold their own state after a save or discard.
  const [revision, setRevision] = useState(0);
  const [tried, setTried] = useState(false);
  const changes = isNew
    ? []
    : changedSections({ saved, draft, permissionsDirty });
  const problem = draftProblem(draft, isBuiltIn);
  const showPermissions =
    !isBuiltIn ||
    BUILT_INS_WITH_ACCESS.has(agent?.builtInAgentConfig?.name ?? "");

  const discard = () => {
    setDraft(saved);
    setPermissionsDirty(false);
    setTried(false);
    setRevision((value) => value + 1);
  };

  const updateProfile = useUpdateProfile();
  const createProfile = useCreateProfile();
  const [saving, setSaving] = useState(false);
  const save = async () => {
    if (!agent || isGone) return;
    setTried(true);
    if (problem) return;
    setSaving(true);
    try {
      const labels = labelsRef.current?.saveUnsavedLabel() ?? draft.labels;
      const fieldsChanged = changes.some((name) => name !== "Who can use it");
      if (fieldsChanged) {
        const result = await updateProfile.mutateAsync({
          id: agent.id,
          data: updateBody({ agent, saved, draft, labels }),
        });
        if (!result) return;
      }
      if (permissionsDirty) await permissionsSave.current?.();
      setTried(false);
      toast.success("Agent saved");
    } finally {
      setSaving(false);
    }
  };

  // ===== Create =====
  const { data: canChat, isPending: chatPermissionPending } = useHasPermissions(
    { chat: ["read", "create"] },
  );
  const { isPending: readPermissionPending } = useHasPermissions({
    agent: ["read"],
  });
  const [created, setCreated] = useState<{
    id: string;
    name: string;
    hasRuntime: boolean;
  } | null>(null);
  const createdUnreadable =
    !!created && !readPermissionPending && canRead === false;
  useEffect(() => {
    if (!created || readPermissionPending || !canRead || chatPermissionPending)
      return;
    // A runtime agent usually needs a sign-in or a credential before its
    // first run, so it opens on its own page, where that setup is listed.
    router.push(
      canChat && !created.hasRuntime
        ? `/chat?agentId=${encodeURIComponent(created.id)}`
        : agentHref(created.id),
    );
  }, [
    created,
    readPermissionPending,
    canRead,
    canChat,
    chatPermissionPending,
    router,
  ]);
  const createAgent = async () => {
    setTried(true);
    if (problem) return;
    const labels = labelsRef.current?.saveUnsavedLabel() ?? draft.labels;
    const result = await createProfile.mutateAsync(
      createBody({ draft, labels, runtime, grants }),
    );
    if (!result) return;
    setCreated({
      id: result.id,
      name: result.name,
      hasRuntime: result.runtime != null,
    });
  };

  // ===== Actions =====
  const actionModel = agent
    ? getAgentActionModel({
        kind: "agent",
        agent,
        agentRuntimeEnabled: runtimeEnabled,
      })
    : null;
  const chatAction = actionModel ? agentAction(actionModel, "chat") : null;
  const connectAction = actionModel
    ? agentAction(actionModel, "connect")
    : null;
  const runBlock = useAgentRunBlock(
    agent?.id ?? "",
    !!agent && chatAction?.startsRun === true,
  );
  const reasons = agent
    ? agentActionReasons({
        builtIn: isBuiltIn,
        agentType: agent.agentType,
        scope: agent.scope,
        lockedReason: access.lockedReason,
        canUpdate: access.canUpdate,
        canDelete: access.canDelete,
        canRead: !!canRead,
        canCreate: !!canCreate,
      })
    : null;
  const actions = useAgentActionDialogs({ onDeleted });
  const nameInput = useRef<HTMLInputElement>(null);
  const renameRequested = useRef(false);
  const neighbours = useAgentNeighbours(agent?.id);

  // ===== Tabs and old links =====
  const runsQuery = useAgentRuns(agent?.id ?? "", !!agent && hasAgentRuntime);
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
  const showA2a = !!connectAction?.visible;
  // `?section=` links from the old page: Runs is a tab, Connect opens the
  // A2A details, and the settings all sit on Overview.
  useEffect(() => {
    if (!agent || !legacy) return;
    if (legacy.openA2a) setA2aOpen(showA2a);
    if (legacy.tab === "runs" && runsQuery.isPending) return;
    router.replace(
      agentHref(agent.id, { tab: hasRuns ? legacy.tab : undefined }),
    );
  }, [agent, legacy, showA2a, hasRuns, runsQuery.isPending, router]);

  // ===== Created =====
  if (created) {
    return (
      <>
        <PageBar back={{ label: "Agents", href: AGENTS_HREF }} />
        <div className={cn(PAGE_COLUMN_CLASS, "pt-8")}>
          <Notice
            tone={createdUnreadable ? "success" : "info"}
            title="Agent created"
          >
            {createdUnreadable
              ? `"${created.name}" was created. You do not have permission to view it.`
              : `Opening "${created.name}"…`}
          </Notice>
        </div>
      </>
    );
  }

  const refusal =
    agent && !isNew && !access.isPending && !access.canEdit
      ? (access.lockedReason ?? reasons?.refusal)
      : null;
  const defaultPrompt = agent?.builtInAgentConfig
    ? BUILT_IN_AGENT_DEFAULT_SYSTEM_PROMPTS[agent.builtInAgentConfig.name]
    : undefined;
  const runtimeName = runtime ? runtimeLabel(runtime) : null;

  return (
    <>
      <PageBar
        back={
          isNew
            ? {
                label: "Choose an agent",
                href: create?.backHref ?? NEW_AGENT_HREF,
              }
            : { label: "Agents", href: AGENTS_HREF }
        }
        actions={
          agent && (
            <>
              {neighbours && <RecordStepper {...neighbours} />}
              {chatAction?.visible &&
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
                    nameInput.current?.focus();
                    nameInput.current?.select();
                  }}
                >
                  {!isBuiltIn && canEdit && (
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
                    <MenuItem
                      icon={<Share2 />}
                      onSelect={() => setA2aOpen(true)}
                    >
                      Connect over A2A
                    </MenuItem>
                  )}
                  <MenuItem
                    icon={<Copy />}
                    reason={reasons?.clone}
                    onSelect={() => actions.requestClone(agent)}
                  >
                    Clone
                  </MenuItem>
                  <MenuItem
                    icon={<Download />}
                    reason={reasons?.export}
                    onSelect={() => actions.exportAgent(agent)}
                  >
                    Export
                  </MenuItem>
                  <MenuItem
                    icon={<History />}
                    reason={reasons?.history}
                    onSelect={() =>
                      actions.requestHistory(agent.id, access.canModify)
                    }
                  >
                    Version history
                  </MenuItem>
                  <MenuItem icon={<ExternalLink />} asChild>
                    <Link href={agentEditHref(agent.id)}>
                      Open the full editor
                    </Link>
                  </MenuItem>
                  <MenuSeparator />
                  <MenuItem
                    destructive
                    icon={<Trash2 />}
                    reason={isGone ? "Already deleted" : reasons?.delete}
                    onSelect={() => actions.requestDelete(agent)}
                  >
                    Delete
                  </MenuItem>
                </MenuContent>
              </Menu>
            </>
          )
        }
      />
      <div className={cn(PAGE_COLUMN_CLASS, "pt-8")}>
        <UnsavedPageGuard
          changes={
            isNew ? (hasUnsavedNew(draft, saved) ? ["Agent"] : []) : changes
          }
          onSave={() => void (isNew ? createAgent() : save())}
        />
        <PageTitle
          icon={
            isBuiltIn ? <AgentIcon icon={agent?.icon} size={24} /> : undefined
          }
          title={
            isBuiltIn ? (
              <span className="text-2xl font-medium text-strong">
                {agent?.name}
              </span>
            ) : (
              // The icon is chosen here, beside the name: the title's icon
              // tile is decoration and hidden from assistive tech.
              <div className="flex min-w-0 items-center gap-4">
                <AgentIconPicker
                  value={draft.icon}
                  onChange={(icon) => set("icon", icon)}
                  disabled={!canEdit}
                  className="size-12 shrink-0"
                />
                <div className="min-w-0 flex-1">
                  <TitleInput
                    ref={nameInput}
                    value={draft.name}
                    onChange={(name) => set("name", name)}
                    placeholder="Name"
                    invalid={tried && !!problem}
                  />
                </div>
              </div>
            )
          }
          error={tried ? problem : null}
          chips={
            <>
              {isBuiltIn && <Chip>Built-in</Chip>}
              {isNew && create && <Chip>{create.sourceLabel}</Chip>}
              {!isNew && runtimeName && <Chip>{runtimeName}</Chip>}
              {agent && (
                <Chip icon={<Clock aria-hidden />}>
                  {agent.lastUsedAt
                    ? `Used ${formatRelativeTimeFromNow(agent.lastUsedAt)}`
                    : "Never used"}
                </Chip>
              )}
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
          {agent && hasAgentRuntime && !isGone && (
            <AgentSavedSetupBanner
              agentId={agent.id}
              canEditAgent={access.canUpdate}
            />
          )}
          {agent && !isBuiltIn && !isGone && !agent.accessAllTools && (
            <AgentChannelToolsNotice agentId={agent.id} canAssign={canEdit} />
          )}
        </div>

        {agent && hasRuns && (
          <Tabs
            className="pt-8"
            aria-label="Agent"
            value={tab}
            items={[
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
            ]}
          />
        )}

        {agent && tab === "runs" ? (
          <div className="pt-8">
            <AgentRuns agentId={agent.id} />
          </div>
        ) : (
          <div className="pt-12">
            <SectionStack>
              {agent && !isBuiltIn && !isGone && (
                <GiveItWorkSection
                  agentId={agent.id}
                  hasRuntime={hasAgentRuntime}
                  runtimeAvailable={runtimeEnabled && canEdit}
                  chat={
                    chatAction?.visible && chatAction.href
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

              {!isBuiltIn && (
                <Section title="Description">
                  <Card>
                    <Textarea
                      aria-label="Description"
                      value={draft.description}
                      onChange={(event) =>
                        set("description", event.target.value)
                      }
                      placeholder="What it does, for the people choosing an agent"
                      rows={2}
                      disabled={!canEdit}
                    />
                  </Card>
                </Section>
              )}

              <Section
                title="Instructions"
                aside={
                  defaultPrompt !== undefined &&
                  canEdit &&
                  draft.systemPrompt.trim() !== defaultPrompt.trim() && (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() => set("systemPrompt", defaultPrompt)}
                    >
                      Reset to default
                    </Button>
                  )
                }
              >
                <Card>
                  <Textarea
                    aria-label="Instructions"
                    value={draft.systemPrompt}
                    onChange={(event) =>
                      set("systemPrompt", event.target.value)
                    }
                    placeholder="How it should work, what to watch for, what to avoid"
                    rows={8}
                    disabled={!canEdit}
                    className="font-mono text-sm"
                  />
                </Card>
              </Section>

              {runtime ? (
                agent ? null : (
                  <Section title="Model">
                    <Card className="text-sm text-muted-foreground">
                      Its runtime account and model are set on its page once it
                      exists.
                    </Card>
                  </Section>
                )
              ) : (
                <ModelSection
                  value={draft.model}
                  onChange={(model) => set("model", model)}
                  disabled={!canEdit}
                  isBuiltIn={isBuiltIn}
                />
              )}

              {agent && !isGone ? (
                <CapabilitiesSections
                  agent={agent}
                  canEdit={canEdit}
                  openToolsOnMount={searchParams.get("openTools") === "true"}
                />
              ) : (
                isNew && (
                  <NewAgentAccess
                    draft={draft}
                    onChange={(key, value) => set(key, value)}
                  />
                )
              )}

              {agent && !isBuiltIn && !isGone && (
                <AgentSchedulesSection
                  runBlock={runBlock}
                  agentId={agent.id}
                  agentName={agent.name}
                />
              )}

              {!isBuiltIn && (
                <SuggestedPromptsSection
                  prompts={draft.suggestedPrompts}
                  onChange={(prompts) => set("suggestedPrompts", prompts)}
                  disabled={!canEdit}
                />
              )}

              {!isBuiltIn && (
                <Section title="Labels">
                  <Card>
                    <ProfileLabels
                      key={`labels-${revision}`}
                      ref={labelsRef}
                      showLabel={false}
                      showDescription={false}
                      labels={draft.labels}
                      onLabelsChange={(labels) => set("labels", labels)}
                    />
                  </Card>
                </Section>
              )}

              {showPermissions &&
                (agent ? (
                  !isGone && (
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
                  )
                ) : (
                  <ResourceAccessSection
                    resource="agent"
                    grants={grants}
                    onGrantsChange={setGrants}
                    variant="kit"
                  />
                ))}

              {agent && !isBuiltIn && canEdit && (
                <MoreSettingsSection agentId={agent.id} />
              )}
            </SectionStack>
          </div>
        )}

        {isNew ? (
          <SaveBar
            create={{
              label: canChat && !runtime ? "Create and chat" : "Create agent",
              cancelHref: AGENTS_HREF,
            }}
            problem={tried ? problem : null}
            saving={createProfile.isPending}
            onSave={() => void createAgent()}
          />
        ) : (
          <SaveBar
            changes={isGone ? [] : changes}
            problem={tried ? problem : null}
            saving={saving}
            onDiscard={discard}
            onSave={() => void save()}
          />
        )}
      </div>

      {agent && hasAgentRuntime && !isGone && (
        <AgentRuntimeCredentialsDeepLink
          key={agent.id}
          agentId={agent.id}
          declarations={agent.runtime?.credentials ?? []}
          canEditAgent={access.canUpdate}
        />
      )}
      {agent && showA2a && (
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

/** A New page counts as unsaved once anything differs from its defaults. */
function hasUnsavedNew(draft: Draft, saved: Draft): boolean {
  return changedSections({ saved, draft, permissionsDirty: false }).length > 0;
}

/**
 * All or Manual for a new agent's tools and subagents. Picking them waits
 * for the agent to exist: Manual starts empty and is filled on its page.
 */
function NewAgentAccess({
  draft,
  onChange,
}: {
  draft: Draft;
  onChange: (
    key: "accessAllTools" | "accessAllSubagents",
    value: boolean,
  ) => void;
}) {
  return (
    <>
      <Section title="Tools">
        <AccessChoice
          label="Tool access"
          all={draft.accessAllTools}
          onChange={(all) => onChange("accessAllTools", all)}
          allText="Every tool you can reach. It looks one up when it needs it."
          manualText="Only the tools you add on its page after it is created."
        />
      </Section>
      <Section title="Subagents">
        <AccessChoice
          label="Subagent access"
          all={draft.accessAllSubagents}
          onChange={(all) => onChange("accessAllSubagents", all)}
          allText="Every agent you can reach. It hands work to the right one."
          manualText="Only the agents you add on its page after it is created."
        />
      </Section>
    </>
  );
}

function AccessChoice({
  label,
  all,
  onChange,
  allText,
  manualText,
}: {
  label: string;
  all: boolean;
  onChange: (all: boolean) => void;
  allText: string;
  manualText: string;
}) {
  return (
    <ChoiceCards
      aria-label={label}
      value={all ? "all" : "manual"}
      onValueChange={(value) => onChange(value === "all")}
      options={[
        { value: "all", title: "All", description: allText },
        { value: "manual", title: "Manual", description: manualText },
      ]}
    />
  );
}

/** Up to ten prompts chat offers when someone starts with this agent. */
function SuggestedPromptsSection({
  prompts,
  onChange,
  disabled,
}: {
  prompts: SuggestedPrompt[];
  onChange: (prompts: SuggestedPrompt[]) => void;
  disabled: boolean;
}) {
  // Prompts have no ids of their own: each row gets one here, kept in step
  // as rows are added and removed, so typing in a row keeps its focus.
  const ids = useRef<string[]>([]);
  while (ids.current.length < prompts.length)
    ids.current.push(crypto.randomUUID());
  ids.current.length = prompts.length;
  const remove = (index: number) => {
    ids.current.splice(index, 1);
    onChange(prompts.filter((_, at) => at !== index));
  };
  const edit = (index: number, next: Partial<SuggestedPrompt>) =>
    onChange(
      prompts.map((prompt, at) =>
        at === index ? { ...prompt, ...next } : prompt,
      ),
    );
  return (
    <Section title="Suggested prompts">
      <RowList
        empty="None. Chat opens with an empty box."
        add={
          !disabled &&
          prompts.length < MAX_SUGGESTED_PROMPTS && (
            <RowListAdd
              onClick={() =>
                onChange([...prompts, { summaryTitle: "", prompt: "" }])
              }
            >
              Add prompt
            </RowListAdd>
          )
        }
      >
        {prompts.map((prompt, index) => (
          <li
            key={ids.current[index]}
            className="flex items-start gap-3 border-b p-4 last:border-b-0"
          >
            <div className="grid min-w-0 flex-1 gap-3">
              <Field label="Title">
                <Input
                  value={prompt.summaryTitle}
                  maxLength={MAX_SUGGESTED_PROMPT_TITLE_LENGTH}
                  onChange={(event) =>
                    edit(index, { summaryTitle: event.target.value })
                  }
                  placeholder="Summarize my week"
                  disabled={disabled}
                />
              </Field>
              <Field label="Prompt" optional>
                <Textarea
                  value={prompt.prompt}
                  maxLength={MAX_SUGGESTED_PROMPT_TEXT_LENGTH}
                  onChange={(event) =>
                    edit(index, { prompt: event.target.value })
                  }
                  placeholder="The title is sent when this is empty"
                  rows={2}
                  disabled={disabled}
                />
              </Field>
            </div>
            {!disabled && (
              <Button
                type="button"
                variant="ghost"
                icon
                size="sm"
                aria-label={`Remove ${prompt.summaryTitle || "prompt"}`}
                onClick={() => remove(index)}
              >
                <X />
              </Button>
            )}
          </li>
        ))}
      </RowList>
    </Section>
  );
}

/** The settings this page does not edit yet, on the full editor. */
function MoreSettingsSection({ agentId }: { agentId: string }) {
  const links = [
    {
      label: "Runtime, environment and identity",
      href: agentEditHref(agentId),
    },
    {
      label: "Skills and tool exclusions",
      href: agentEditHref(agentId, "tools"),
    },
    { label: "Chat app channels", href: agentEditHref(agentId, "messaging") },
    {
      label: "Hooks and advanced settings",
      href: agentEditHref(agentId, "advanced"),
    },
  ];
  return (
    <Section title="More settings">
      <Card className="flex flex-col gap-2 text-sm">
        {links.map((link) => (
          <Link
            key={link.href}
            href={link.href}
            className="w-fit text-link underline-offset-4 hover:underline"
          >
            {link.label}
          </Link>
        ))}
      </Card>
    </Section>
  );
}
