"use client";

import {
  CalendarClock,
  Copy,
  ExternalLink,
  MoreHorizontal,
  Pencil,
  Trash2,
  Users,
} from "lucide-react";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";
import { parseFittedHistory } from "@/app/llm/auto-routing/_parts/plan-document";
import { routerStatus } from "@/app/llm/auto-routing/_parts/router-status";
import { isAutoRoutingSetUp } from "@/app/llm/auto-routing/_parts/setup-cards";
import { Button, PlainButton } from "@/components/kit/button";
import { Chip } from "@/components/kit/chip";
import { ConfirmDialog } from "@/components/kit/dialog";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
} from "@/components/kit/menu";
import {
  PAGE_COLUMN_CLASS,
  PageBar,
  PageTitle,
  TitleInput,
} from "@/components/kit/page-header";
import { RecordStepper } from "@/components/kit/record-stepper";
import { SaveBar } from "@/components/kit/save-bar";
import { SectionStack } from "@/components/kit/section";
import { SetupSteps } from "@/components/kit/setup-steps";
import { Tooltip } from "@/components/kit/tooltip";
import { UnsavedPageGuard } from "@/components/kit/unsaved-page-guard";
import Link from "@/components/link";
import {
  AUTO_ROUTER_NAME,
  AUTO_ROUTER_NAME_PREFIX,
} from "@/lib/auto-router-name";
import {
  type AutoRouter,
  type AutoRoutingState,
  useAutoRoutingBackfill,
  useCreateAutoRouter,
  useDeleteAutoRouter,
  useUpdateAutoRouter,
} from "@/lib/auto-routing.query";
import { copyToClipboard } from "@/lib/clipboard";
import { usePageTitle } from "@/lib/hooks/use-page-title";
import { useRouter } from "@/lib/navigation";
import { formatDate } from "@/lib/utils/date-time";
import { cn } from "@/lib/utils/tailwind";
import { routerHref, useRouterNeighbours } from "./list-order";
import { PastSessionsSection, ScorePastSessionsDialog } from "./past-sessions";
import { PlanSection, useActivePlan } from "./plan-section";
import {
  changedFields,
  changedSections,
  missingTier,
  type RouterDraft,
  toCreateBody,
  toDraft,
  tiersChanged,
  validateBudget,
  validateFactor,
  validateName,
} from "./router-form";
import {
  BudgetSection,
  DecisionSection,
  LearningSection,
  MODELS_SECTION_ID,
  ModelsSection,
} from "./router-sections";
import { routerSetupSteps } from "./router-setup";
import { STATUS_CHIP, usageChip, usageSentence } from "./router-words";
import { StateNotices } from "./state-notices";
import { useTierOptions } from "./use-router-options";

const LIST_HREF = "/next/llm/auto-routing";

type EditableSection = "Models" | "Budget" | "Learning" | "Decision model";

/**
 * One page for an auto router, the same while it is created and once it
 * exists. Every section is edited in place; one bar at the bottom saves the
 * changes together. A saved router also shows where it stands, its plan's
 * figures and, on a tab of its own, the past sessions it learns from.
 */
export function RouterPage({
  router,
  routers,
  state,
  canUpdate,
}: {
  /** The saved router; null on the New page. */
  router: AutoRouter | null;
  /** Every router, whose names this one may not repeat. */
  routers: AutoRouter[];
  state: AutoRoutingState;
  canUpdate: boolean;
}) {
  const isNew = router === null;
  const navigation = useRouter();
  usePageTitle(router?.name ?? "New auto router");
  const nameInput = useRef<HTMLInputElement>(null);
  // Rename moves focus to the name once the menu has closed.
  const renameRequested = useRef(false);
  const neighbours = useRouterNeighbours(router?.id);
  // Past sessions get a page of their own once the router reads them, or
  // while the organization's job runs, so any router can stop it.
  const { data: backfill } = useAutoRoutingBackfill();
  const showPastSessions =
    !!router &&
    (router.readsPastSessions || backfill?.backfill?.status === "running");
  const [tab, setTab] = useState<Tab>("overview");

  // ===== The draft =====
  const saved = useMemo(
    () => toDraft({ router, defaultDecisionModel: state.defaultDecisionModel }),
    [router, state.defaultDecisionModel],
  );
  const [draft, setDraft] = useState<RouterDraft>(saved);
  const update = (patch: Partial<RouterDraft>) =>
    setDraft((prev) => ({ ...prev, ...patch }));
  // A new router needs its models chosen, so that editor starts open.
  const initiallyOpen = useCallback(
    () => new Set<EditableSection>(isNew ? ["Models"] : []),
    [isNew],
  );
  const [openSections, setOpenSections] = useState(initiallyOpen);
  const openSection = (section: EditableSection) =>
    setOpenSections((prev) => new Set(prev).add(section));
  const closeSection = (section: EditableSection) =>
    setOpenSections((prev) => {
      const next = new Set(prev);
      next.delete(section);
      return next;
    });
  /** Cancel in a section: its saved values back, and the facts again. */
  const cancel = (section: EditableSection) => {
    const fields: Record<EditableSection, Partial<RouterDraft>> = {
      Models: { tiers: saved.tiers },
      Budget: {
        budgetMode: saved.budgetMode,
        budgetUsdPerDay: saved.budgetUsdPerDay,
      },
      Learning: {
        learnFromPastSessions: saved.learnFromPastSessions,
        expectedTrafficFactor: saved.expectedTrafficFactor,
      },
      "Decision model": { decision: saved.decision },
    };
    update(fields[section]);
    closeSection(section);
  };

  const reset = useCallback(() => {
    setDraft(saved);
    setOpenSections(initiallyOpen());
  }, [saved, initiallyOpen]);

  // A saved router comes back from the server after Save: start over from it.
  const reseedAfterSave = useRef(false);
  useEffect(() => {
    if (!reseedAfterSave.current) return;
    reseedAfterSave.current = false;
    reset();
  }, [reset]);

  // ===== What is wrong, and what changed =====
  const options = useTierOptions(router, state);
  const otherNames = routers
    .filter((other) => other.id !== router?.id)
    .map((other) => other.name);
  // The bare name `auto` is a name like any other: free unless another router has it.
  const autoFree = !otherNames.includes(AUTO_ROUTER_NAME);
  const nameError = validateName({
    suffix: draft.nameSuffix,
    savedName: router?.name ?? null,
    otherNames,
  });
  // Under the title once the name is typed into; the save bar says it anyway.
  const shownNameError =
    draft.nameSuffix !== saved.nameSuffix ? nameError : null;
  // The tiers are saved together, so an edited one needs the other two.
  const tiersEdited = isNew || tiersChanged(draft, saved);
  const missing = missingTier(draft);
  // A saved key may predate the organization-wide rule; it keeps working
  // until the tiers change.
  const unsharedKey =
    (["fast", "normal", "smart"] as const)
      .map((tier) => draft.tiers[tier].providerApiKeyId)
      .filter((id) => id && !options.eligible.has(id))
      .map((id) => options.keys.find((key) => key.id === id))
      .find((key) => key !== undefined) ?? null;
  const noOrganizationKey =
    options.keysLoaded &&
    !options.keys.some((key) => options.eligible.has(key.id));
  const budgetError =
    draft.budgetMode === "custom"
      ? validateBudget(draft.budgetUsdPerDay)
      : null;
  // The factor is hidden, and goes out unchanged, while learning is off.
  const factorError = draft.learnFromPastSessions
    ? validateFactor(draft.expectedTrafficFactor)
    : null;
  const problem =
    nameError ??
    (missing && tiersEdited
      ? `Choose a ${missing} model and key.`
      : unsharedKey && tiersEdited
        ? `Share "${unsharedKey.name}" with the whole organization, or pick another key.`
        : !draft.decision.model
          ? "Choose a decision model."
          : (budgetError ?? factorError)) ??
    (noOrganizationKey && tiersEdited
      ? "Add a provider key shared with the whole organization first."
      : null);
  const changes = isNew ? [] : changedSections(draft, saved);

  // ===== Save and create =====
  const createMutation = useCreateAutoRouter();
  const updateMutation = useUpdateAutoRouter();
  const handleCreate = async () => {
    if (problem) return;
    const created = await createMutation
      .mutateAsync(toCreateBody(draft))
      .catch(() => null);
    if (created) navigation.replace(routerHref(created.id));
  };
  const handleSave = async () => {
    if (!router || problem || changes.length === 0) return;
    // A refused save (an infeasible budget, say) keeps the edited values.
    const result = await updateMutation
      .mutateAsync({
        id: router.id,
        body: changedFields({ draft, router, saved }),
      })
      .catch(() => null);
    if (result) reseedAfterSave.current = true;
  };

  // ===== Delete =====
  const deleteMutation = useDeleteAutoRouter();
  const [confirmDelete, setConfirmDelete] = useState(false);

  const chooseModels = () => {
    openSection("Models");
    requestAnimationFrame(() =>
      document
        .getElementById(MODELS_SECTION_ID)
        ?.scrollIntoView({ block: "start", behavior: "smooth" }),
    );
  };

  const sections = (pastSessionsUnused: boolean) => {
    const props = (section: EditableSection) => ({
      draft,
      saved,
      update,
      router,
      state,
      editable: canUpdate,
      open: canUpdate && openSections.has(section),
      onEdit: () => openSection(section),
      onCancel: () => cancel(section),
    });
    return (
      <>
        <ModelsSection
          {...props("Models")}
          options={options}
          notices={{
            noOrganizationKey:
              canUpdate &&
              noOrganizationKey &&
              (isNew || openSections.has("Models")),
            unsharedKeyName: unsharedKey?.name ?? null,
          }}
        />
        <BudgetSection {...props("Budget")} />
        <LearningSection
          {...props("Learning")}
          pastSessionsUnused={pastSessionsUnused}
        />
        <DecisionSection {...props("Decision model")} />
      </>
    );
  };

  return (
    <>
      <PageBar
        back={{ label: "Auto Routing", href: LIST_HREF }}
        tabs={
          showPastSessions
            ? {
                "aria-label": "Auto router",
                value: tab,
                onValueChange: (value) => setTab(value as Tab),
                items: [
                  { value: "overview", label: "Overview" },
                  { value: "past-sessions", label: "Past sessions" },
                ],
              }
            : undefined
        }
        actions={
          router && (
            <>
              {neighbours && <RecordStepper {...neighbours} />}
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
                  onCloseAutoFocus={(event) => {
                    if (!renameRequested.current) return;
                    renameRequested.current = false;
                    event.preventDefault();
                    nameInput.current?.focus();
                    nameInput.current?.select();
                  }}
                >
                  {canUpdate && (
                    <MenuItem
                      icon={<Pencil />}
                      onSelect={() => {
                        renameRequested.current = true;
                      }}
                    >
                      Rename
                    </MenuItem>
                  )}
                  <MenuItem
                    icon={<Copy />}
                    onSelect={async () => {
                      await copyToClipboard(router.name);
                      toast.success("Copied");
                    }}
                  >
                    Copy model name
                  </MenuItem>
                  <MenuItem asChild icon={<Users />}>
                    <Link href="/settings/agents">
                      Set the organization default
                    </Link>
                  </MenuItem>
                  <MenuItem asChild icon={<ExternalLink />}>
                    <Link href={`/llm/auto-routing/${router.id}`}>
                      Open the current page
                    </Link>
                  </MenuItem>
                  {canUpdate && (
                    <>
                      <MenuSeparator />
                      <MenuItem
                        destructive
                        icon={<Trash2 />}
                        onSelect={() => setConfirmDelete(true)}
                      >
                        Delete
                      </MenuItem>
                    </>
                  )}
                </MenuContent>
              </Menu>
            </>
          )
        }
      />
      <div className={cn(PAGE_COLUMN_CLASS, "pt-8")}>
        <UnsavedPageGuard changes={changes} onSave={() => void handleSave()} />
        <PageTitle
          title={
            canUpdate ? (
              <TitleInput
                ref={nameInput}
                // A saved router left without a suffix is named `auto`: the
                // title reads that, not an example name.
                prefix={
                  isNew || draft.nameSuffix
                    ? AUTO_ROUTER_NAME_PREFIX
                    : AUTO_ROUTER_NAME
                }
                mono
                value={draft.nameSuffix}
                onChange={(nameSuffix) => update({ nameSuffix })}
                placeholder={isNew ? "support" : ""}
                invalid={!!shownNameError}
              />
            ) : (
              <h1 className="font-mono text-2xl leading-8 font-medium break-all text-strong">
                {router?.name}
              </h1>
            )
          }
          // Shown while typing: the name is what clients request, so a
          // taken or malformed one is worth knowing at once.
          error={shownNameError}
          description={
            isNew
              ? autoFree
                ? "The model name clients request. Leave it empty to name the router auto."
                : "The model name clients request: lowercase letters, numbers, dots, dashes and underscores."
              : undefined
          }
          chips={router && <RouterChips router={router} />}
        />

        {router ? (
          <SavedRouterBody
            router={router}
            tab={showPastSessions ? tab : "overview"}
            showPastSessions={showPastSessions}
            canUpdate={canUpdate}
            sections={sections}
            onChooseModels={chooseModels}
          />
        ) : (
          <div className="pt-12">
            <SectionStack>{sections(false)}</SectionStack>
          </div>
        )}

        {isNew ? (
          <SaveBar
            create={{ label: "Create auto router", cancelHref: LIST_HREF }}
            problem={problem}
            saving={createMutation.isPending}
            onSave={() => void handleCreate()}
          />
        ) : (
          <SaveBar
            changes={changes}
            problem={problem}
            saving={updateMutation.isPending}
            onDiscard={reset}
            onSave={() => void handleSave()}
          />
        )}

        {router && (
          <ConfirmDialog
            open={confirmDelete}
            onOpenChange={setConfirmDelete}
            title={`Delete ${router.name}?`}
            description="Its plans and what it learned go with it. Agents and chats on it go back to their own model, and requests for this name are refused."
            isPending={deleteMutation.isPending}
            onConfirm={() =>
              deleteMutation.mutate(router.id, {
                onSuccess: () => navigation.push(LIST_HREF),
              })
            }
          />
        )}
      </div>
    </>
  );
}

// ===== Internal =====

type Tab = "overview" | "past-sessions";

/**
 * A saved router's body: where it stands, its sections, and the past
 * sessions it learns from on a tab of their own when it reads them (or the
 * organization's job runs, so any router can stop it).
 */
function SavedRouterBody({
  router,
  tab,
  showPastSessions,
  canUpdate,
  sections,
  onChooseModels,
}: {
  router: AutoRouter;
  tab: Tab;
  showPastSessions: boolean;
  canUpdate: boolean;
  sections: (pastSessionsUnused: boolean) => ReactNode;
  onChooseModels: () => void;
}) {
  const pastSessionsUnused = !showPastSessions && router.learnFromPastSessions;
  // Owned here, so the dialog outlives the notice action that opened it.
  const [scoring, setScoring] = useState(false);
  const setupSteps = routerSetupSteps({ router, canUpdate, onChooseModels });
  const routerTab = (
    <SectionStack>
      <SetupSteps steps={setupSteps} />
      <StateNotices
        settings={router}
        canUpdate={canUpdate}
        onScore={() => setScoring(true)}
      />
      {isAutoRoutingSetUp(router) && <PlanSection settings={router} />}
      {sections(pastSessionsUnused)}
    </SectionStack>
  );
  return (
    <>
      <div className="pt-12">
        {tab === "past-sessions" ? (
          <PastSessionsSection
            routingEnabled={router.enabled}
            canUpdate={canUpdate}
            onScore={() => setScoring(true)}
          />
        ) : (
          routerTab
        )}
      </div>
      <ScorePastSessionsDialog
        open={scoring}
        onOpenChange={setScoring}
        routerName={router.name}
      />
    </>
  );
}

/** The router's facts under its name: status, who uses it, its plan's date. */
function RouterChips({ router }: { router: AutoRouter }) {
  const status = routerStatus(router);
  const { data: plan } = useActivePlan(router);
  const history = plan ? parseFittedHistory(plan.diagnostics) : null;
  const planUpdated = plan
    ? `Plan updated ${formatDate({ date: plan.createdAt, dateFormat: "MMM d, HH:mm" })}`
    : null;
  return (
    <>
      <Chip {...STATUS_CHIP[status]}>{status}</Chip>
      <Tooltip content={usageSentence(router)}>
        <PlainButton className="rounded-md outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50">
          <Chip icon={<Users aria-hidden />}>{usageChip(router)}</Chip>
        </PlainButton>
      </Tooltip>
      {plan &&
        (history ? (
          <Tooltip
            content={`Learned from ${history.sessions.toLocaleString("en-US")} sessions`}
          >
            <PlainButton className="rounded-md outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50">
              <Chip icon={<CalendarClock aria-hidden />}>{planUpdated}</Chip>
            </PlainButton>
          </Tooltip>
        ) : (
          <Chip icon={<CalendarClock aria-hidden />}>{planUpdated}</Chip>
        ))}
    </>
  );
}
