"use client";

import { E2eTestId } from "@archestra/shared";
import { ArrowLeft, ArrowRight, CircleCheck, Loader2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AgentForm } from "@/components/agent-form";
import { defaultAgentRuntime } from "@/components/agent-runtime-fields";
import { Button } from "@/components/ui/button";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import {
  UnsavedChangesDialog,
  useBeforeUnloadWhileDirty,
  useUnsavedChangesGuard,
} from "@/components/unsaved-changes-guard";
import { WizardFooter } from "@/components/wizard-footer";
import { WizardStepper } from "@/components/wizard-stepper";
import { a2aRemoteAgentNewHref } from "@/lib/a2a-remote-agent-route";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useFeature } from "@/lib/config/config.query";
import { useRouter } from "@/lib/navigation";
import { AgentCatalog, type AgentCatalogTemplate } from "./agent-catalog";
import {
  AGENT_PAGE_CONFIGS,
  type AgentPageKind,
  type AgentSetupStepId,
  agentDetailHref,
  agentListHref,
  getAgentSetupSteps,
} from "./agent-page-config";
import { AgentPageShell } from "./agent-page-shell";

/**
 * `/<family>/new` — the setup wizard for a record that does not exist yet.
 * Every step fills one form that lives for the whole wizard; nothing reaches
 * the backend until the last step's Create, which writes the record and
 * everything picked for it together, then opens chat with the agent selected
 * or the gateway's connection instructions.
 */
export function AgentCreatePage({
  kind,
  canCreateAgent = false,
}: {
  kind: AgentPageKind;
  canCreateAgent?: boolean;
}) {
  const config = AGENT_PAGE_CONFIGS[kind];
  const router = useRouter();
  const runtimeEnabled = useFeature("agentRuntime");
  const sourceChooserEnabled = kind === "agent";
  const [sourceSelected, setSourceSelected] = useState(false);
  const [selectedTemplate, setSelectedTemplate] =
    useState<AgentCatalogTemplate | null>(null);
  const [startsFromImage, setStartsFromImage] = useState(false);
  // One object for as long as the choice stands: the form seeds itself again
  // whenever its initial values change identity, which would discard every
  // keystroke.
  const imageInitialValues = useMemo(
    () => (startsFromImage ? { runtime: defaultAgentRuntime() } : undefined),
    [startsFromImage],
  );
  // The form renders the channel editor only for a reader of the org's
  // channel bindings; without that read the step would be blank.
  const { data: canReadAgentTriggers } = useHasPermissions({
    organizationSettings: ["read"],
  });
  const steps = getAgentSetupSteps({
    agentType: kind,
    builtIn: false,
    canReadTriggers: !!canReadAgentTriggers,
  });
  const [step, setStep] = useState<AgentSetupStepId>(steps[0].id);
  const stepIndex = steps.findIndex((s) => s.id === step);
  const prevStep = steps[stepIndex - 1];
  const nextStep = steps[stepIndex + 1];
  const goToStep = (target: AgentSetupStepId) => {
    setStep(target);
    // A new step starts at its top, as a routed step would. The app shell
    // scrolls an inner container, not the window, so bring the header back.
    window.scrollTo({ top: 0 });
    document
      .querySelector("[data-page-header]")
      ?.scrollIntoView?.({ block: "start" });
  };

  // A create-only role has nowhere to go afterwards: the detail page needs
  // `read`. Such a user is told the record exists instead of being bounced
  // into a not-found page.
  const { data: canReadFamily, isPending: isReadPermissionPending } =
    useHasPermissions({ [config.resource]: ["read"] });
  const { data: canChat, isPending: isChatPermissionPending } =
    useHasPermissions({ chat: ["read", "create"] });
  const [created, setCreated] = useState<{
    id: string;
    name: string;
    hasRuntime: boolean;
  } | null>(null);

  // Where a create goes is not decided until the read permission is known, and
  // the answer can still be in flight when the record lands. The created id
  // waits here and the decision is taken once, when the permission settles —
  // pushing on a pending `undefined` would send a create-only role to a page
  // it cannot read.
  const isReadPermissionKnown = !isReadPermissionPending;
  const showsUnreadableSuccess =
    !!created && isReadPermissionKnown && !canReadFamily;
  useEffect(() => {
    if (
      !created ||
      !isReadPermissionKnown ||
      !canReadFamily ||
      (kind === "agent" && isChatPermissionPending)
    )
      return;
    // A container-runtime agent usually needs a sign-in or a credential
    // before its first run, so it opens on its own page, where that setup
    // and the ways to give it work are listed.
    router.push(
      kind === "agent"
        ? canChat && !created.hasRuntime
          ? `/chat?agentId=${encodeURIComponent(created.id)}`
          : agentDetailHref(kind, created.id)
        : agentDetailHref(kind, created.id, "connect"),
    );
  }, [
    created,
    isReadPermissionKnown,
    canReadFamily,
    canChat,
    isChatPermissionPending,
    router,
    kind,
  ]);

  const [isDirty, setIsDirty] = useState(false);
  useBeforeUnloadWhileDirty(isDirty);
  const closeTargetRef = useRef<"list" | "catalog">("list");
  const completeClose = useCallback(
    (open: boolean) => {
      if (open) return;
      if (closeTargetRef.current === "catalog") {
        closeTargetRef.current = "list";
        setSelectedTemplate(null);
        setStartsFromImage(false);
        setSourceSelected(false);
        setStep(steps[0].id);
        setIsDirty(false);
        return;
      }
      router.push(agentListHref(kind));
    },
    [router, kind, steps],
  );
  // Same dirty check the modal used to run on close, now guarding Cancel and
  // the back link.
  const guard = useUnsavedChangesGuard({
    isDirty,
    onOpenChange: completeClose,
  });
  const isChoosingSource = sourceChooserEnabled && !sourceSelected;
  const header = {
    title: `Create ${config.singular}`,
    action:
      !isChoosingSource && steps.length > 1 ? (
        <WizardStepper
          variant="progress"
          steps={steps}
          activeStep={step}
          // Earlier steps can be revisited; a later one is reached through
          // its predecessor's Next, which is what checks the step is
          // complete.
          onStepClick={(target) => {
            const targetIndex = steps.findIndex((s) => s.id === target);
            if (targetIndex < stepIndex) goToStep(target);
          }}
          stepTestIdPrefix={E2eTestId.AgentSetupStep}
        />
      ) : undefined,
  };

  return (
    <AgentPageShell
      stickyFooter
      // The list needs the same read permission this role is missing, so on
      // the success state there is nowhere to go back to.
      backHref={showsUnreadableSuccess ? undefined : agentListHref(kind)}
      backLabel={config.plural}
      onBackRequest={() => {
        closeTargetRef.current =
          sourceChooserEnabled && sourceSelected && !created
            ? "catalog"
            : "list";
        guard.requestClose();
      }}
      header={header}
    >
      {showsUnreadableSuccess ? (
        <Empty className="border">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <CircleCheck />
            </EmptyMedia>
            <EmptyTitle>{config.singular} created</EmptyTitle>
            <EmptyDescription>
              <span>
                &quot;{created.name}&quot; was created. You do not have
                permission to view it.
              </span>
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : created ? (
        // Created, and on its way to the next page as soon as the read
        // permission answers. The form stays unmounted so it cannot be
        // submitted a second time.
        <Empty className="border">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Loader2 className="animate-spin" />
            </EmptyMedia>
            <EmptyTitle>{config.singular} created</EmptyTitle>
            <EmptyDescription>
              Opening &quot;{created.name}&quot;…
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : isChoosingSource ? (
        <AgentCatalog
          canCreateAgent={canCreateAgent}
          onStartFromScratch={() => {
            setSelectedTemplate(null);
            setStartsFromImage(false);
            setSourceSelected(true);
          }}
          onStartFromImage={() => {
            setSelectedTemplate(null);
            setStartsFromImage(true);
            setSourceSelected(true);
          }}
          onAddExternalAgent={() => router.push(a2aRemoteAgentNewHref())}
          onSelect={(template) => {
            setSelectedTemplate(template);
            setStartsFromImage(false);
            setSourceSelected(true);
          }}
          runtimeAvailable={runtimeEnabled}
        />
      ) : (
        <AgentForm
          agentType={kind}
          defaultIconType={config.defaultIconType}
          initialValues={selectedTemplate?.initialValues ?? imageInitialValues}
          initialRuntimeId={selectedTemplate?.id}
          // What runs the agent was picked in the catalog, so the form shows
          // that choice instead of asking again; changing it goes back there.
          onChangeRuntimeTemplate={
            sourceChooserEnabled
              ? () => {
                  closeTargetRef.current = "catalog";
                  guard.requestClose();
                }
              : undefined
          }
          // One mount for the whole wizard: the steps show one group at a
          // time, and what was picked on a step stays on the form until the
          // create at the end.
          activeSection={step}
          submitEnabled={!nextStep || kind === "agent"}
          onDirtyChange={setIsDirty}
          onCreated={(record) => {
            // The record is saved: nothing is unsaved any more, whichever
            // way the effect above decides to leave.
            setIsDirty(false);
            setCreated(record);
          }}
          footer={({ isSaving, canSubmit, hasRuntime }) => (
            <WizardFooter>
              <div>
                {prevStep ? (
                  <Button
                    size="sm"
                    type="button"
                    variant="outline"
                    disabled={isSaving}
                    onClick={() => goToStep(prevStep.id)}
                  >
                    <ArrowLeft className="h-4 w-4" />
                    <span>{prevStep.title}</span>
                  </Button>
                ) : sourceChooserEnabled ? (
                  <Button
                    size="sm"
                    type="button"
                    variant="outline"
                    onClick={() => {
                      closeTargetRef.current = "catalog";
                      guard.requestClose();
                    }}
                    disabled={isSaving}
                  >
                    <ArrowLeft className="h-4 w-4" />
                    Catalog
                  </Button>
                ) : (
                  <Button
                    size="sm"
                    type="button"
                    variant="outline"
                    onClick={guard.requestClose}
                    disabled={isSaving}
                  >
                    Cancel
                  </Button>
                )}
              </div>
              <div className="flex items-center gap-2">
                {nextStep ? (
                  // Moving on needs what a create would need of this step (a
                  // name, a complete visibility choice), so the last step is
                  // never reached with a record that cannot be created.
                  //
                  // Keyed apart from the Create button, and with the default
                  // action stopped: the step change re-renders this slot as
                  // the submit button while the click is still dispatching,
                  // and a reused DOM button would then submit the form.
                  <Button
                    size="sm"
                    key="next"
                    variant={kind === "agent" ? "outline" : "default"}
                    type="button"
                    disabled={!canSubmit}
                    onClick={(event) => {
                      event.preventDefault();
                      goToStep(nextStep.id);
                    }}
                    data-testid={E2eTestId.AgentSetupNextButton}
                  >
                    <span>
                      {kind === "agent" && step === "configuration"
                        ? "Continue setup"
                        : nextStep.title}
                    </span>
                    <ArrowRight className="h-4 w-4" />
                  </Button>
                ) : null}
                {/* An agent can be created from any step: every later one
                    has working defaults. A gateway creates at the end. */}
                {(kind === "agent" || !nextStep) && (
                  <Button
                    size="sm"
                    key="create"
                    type="submit"
                    disabled={!canSubmit}
                    data-testid={E2eTestId.AgentSetupSubmitButton}
                  >
                    {isSaving && <Loader2 className="h-4 w-4 animate-spin" />}
                    <span>
                      {isSaving
                        ? "Creating..."
                        : kind === "agent" && canChat && !hasRuntime
                          ? "Create and chat"
                          : `Create ${config.singular}`}
                    </span>
                  </Button>
                )}
              </div>
            </WizardFooter>
          )}
        />
      )}

      <UnsavedChangesDialog
        open={guard.confirmOpen}
        onKeepEditing={guard.keepEditing}
        onDiscard={guard.discardChanges}
      />
    </AgentPageShell>
  );
}
