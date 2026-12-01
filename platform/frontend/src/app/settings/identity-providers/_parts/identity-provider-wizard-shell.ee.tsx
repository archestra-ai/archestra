// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
"use client";

import {
  getIdentityProviderDialogNavButtonTestId,
  type IdentityProviderFormValues,
} from "@archestra/shared";
import { AlertCircle, ArrowLeft, ArrowRight, Check } from "lucide-react";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import {
  type SubmitHandler,
  type UseFormReturn,
  useFormState,
} from "react-hook-form";
import { StandardFormDialog } from "@/components/standard-dialog";
import { Button } from "@/components/ui/button";
import { Form } from "@/components/ui/form";
import { InlineNotice, InlineNoticeText } from "@/components/ui/inline-notice";
import { UnstyledButton } from "@/components/ui/unstyled-button";
import { DialogCancelButton } from "@/components/unsaved-changes-guard";
import { useWizardStepFocus } from "@/lib/hooks/use-wizard-step-focus";
import { cn } from "@/lib/utils/tailwind";
import { listIdentityProviderFormIssues } from "./identity-provider-form-validation.ee";

export type IdentityProviderDialogSection =
  | "general"
  | "service-provider-metadata"
  | "attribute-mapping"
  | "enterprise-managed-credentials"
  | "role-mapping"
  | "team-sync";

export interface IdentityProviderDialogNavItem {
  id: IdentityProviderDialogSection;
  label: string;
  status?: string;
}

interface MarkedIdentityProviderStep extends IdentityProviderDialogNavItem {
  invalid?: boolean;
}

interface IdentityProviderWizardShellProps {
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  title: ReactNode;
  titleAdornment?: ReactNode;
  description?: ReactNode;
  form: UseFormReturn<IdentityProviderFormValues>;
  activeSection: IdentityProviderDialogSection;
  navItems: IdentityProviderDialogNavItem[];
  onActiveSectionChange: (section: IdentityProviderDialogSection) => void;
  onSubmit: SubmitHandler<IdentityProviderFormValues>;
  children: ReactNode;
  primaryAction: ReactNode;
  secondaryLeftAction?: ReactNode;
  isDirty?: boolean;
  readOnly?: boolean;
  banner?: ReactNode;
}

export function IdentityProviderWizardShell({
  open = true,
  onOpenChange,
  title,
  titleAdornment,
  description,
  form,
  activeSection,
  navItems,
  onActiveSectionChange,
  onSubmit,
  children,
  primaryAction,
  secondaryLeftAction,
  isDirty,
  readOnly = false,
  banner,
}: IdentityProviderWizardShellProps) {
  const bodyRef = useRef<HTMLDivElement>(null);
  const stepContentRef = useRef<HTMLDivElement>(null);
  useWizardStepFocus(activeSection, stepContentRef);

  const { errors, isDirty: formIsDirty } = useFormState({
    control: form.control,
  });
  // A step that is not on screen can hold the field that stops the save, so
  // each step with a refused field is marked in the stepper.
  const sectionOf = (section: IdentityProviderDialogSection) =>
    navItems.some((item) => item.id === section) ? section : "general";
  const issues = listIdentityProviderFormIssues(errors).map((issue) => ({
    ...issue,
    section: sectionOf(issue.section),
  }));
  // The summary appears once a save is refused and then follows the fields:
  // it counts and names what is still wrong, and goes when nothing is.
  const [saveRefused, setSaveRefused] = useState(false);
  const firstIssue = saveRefused ? issues[0] : undefined;
  // The field a refused save moves to. Kept apart from the summary: focus
  // moves once per refusal, not each time a field is fixed.
  const [focusTarget, setFocusTarget] = useState<{
    path: (typeof issues)[number]["path"];
    section: IdentityProviderDialogSection;
  } | null>(null);
  const issueCountBySection = new Map<IdentityProviderDialogSection, number>();
  for (const { section } of issues) {
    issueCountBySection.set(
      section,
      (issueCountBySection.get(section) ?? 0) + 1,
    );
  }
  const markedSteps: MarkedIdentityProviderStep[] = navItems.map((item) => {
    const count = issueCountBySection.get(item.id) ?? 0;
    return count > 0
      ? {
          ...item,
          invalid: true,
          status: `${count} ${count === 1 ? "field" : "fields"} to fix`,
        }
      : item;
  });

  useEffect(() => {
    if (issues.length === 0) setSaveRefused(false);
  }, [issues.length]);

  useEffect(() => {
    if (focusTarget?.section === activeSection) {
      form.setFocus(focusTarget.path, { shouldSelect: true });
    }
  }, [focusTarget, activeSection, form]);

  const handleStepSelect = useCallback(
    (nextSection: IdentityProviderDialogSection) => {
      onActiveSectionChange(nextSection);
      bodyRef.current?.scrollTo({ top: 0 });
    },
    [onActiveSectionChange],
  );

  const handleSubmit = form.handleSubmit(
    (data, event) => {
      setSaveRefused(false);
      setFocusTarget(null);
      return onSubmit(data, event);
    },
    (submitErrors) => {
      const refused = listIdentityProviderFormIssues(submitErrors)[0];
      if (!refused) return;
      const section = sectionOf(refused.section);
      setSaveRefused(true);
      setFocusTarget({ path: refused.path, section });
      handleStepSelect(section);
    },
  );

  const issueSection =
    navItems.find((item) => item.id === firstIssue?.section)?.label ??
    "provider settings";
  const activeIndex = navItems.findIndex((item) => item.id === activeSection);
  const prevStep = activeIndex > 0 ? navItems[activeIndex - 1] : undefined;
  const nextStep =
    activeIndex >= 0 && activeIndex < navItems.length - 1
      ? navItems[activeIndex + 1]
      : undefined;

  const effectiveDirty = readOnly ? false : (isDirty ?? formIsDirty);

  return (
    <Form {...form}>
      <StandardFormDialog
        open={open}
        onOpenChange={onOpenChange ?? (() => {})}
        isDirty={effectiveDirty}
        title={title}
        titleAdornment={titleAdornment}
        description={description}
        size="large"
        className="h-[min(76rem,94dvh)] max-h-[94dvh] max-w-6xl"
        bodyRef={bodyRef}
        onSubmit={handleSubmit}
        beforeBody={
          <div className="shrink-0 border-b px-4 py-3">
            <IdentityProviderWizardStepper
              steps={markedSteps}
              activeStep={activeSection}
              onSelect={handleStepSelect}
            />
          </div>
        }
        footer={
          <>
            <div className="mr-auto flex items-center gap-2">
              {prevStep && (
                <Button
                  key="back"
                  type="button"
                  variant="ghost"
                  onClick={() => handleStepSelect(prevStep.id)}
                >
                  <ArrowLeft />
                  <span>Back</span>
                </Button>
              )}
              {secondaryLeftAction}
            </div>
            {readOnly ? (
              <DialogCancelButton key="close" variant="default">
                <span>Close</span>
              </DialogCancelButton>
            ) : (
              <>
                <DialogCancelButton key="cancel" variant="outline" />
                {nextStep && (
                  <Button
                    key="next"
                    type="button"
                    variant="outline"
                    onClick={() => handleStepSelect(nextStep.id)}
                  >
                    <span>Next</span>
                    <ArrowRight />
                  </Button>
                )}
                {primaryAction}
              </>
            )}
          </>
        }
      >
        <div ref={stepContentRef} className="space-y-4">
          {banner}

          {firstIssue && (
            <InlineNotice variant="error" role="alert" aria-live="polite">
              <AlertCircle />
              <span className="font-medium">Could not save provider.</span>
              <InlineNoticeText>
                {issues.length > 1
                  ? `${issues.length} fields need fixing. The first is in ${issueSection}: ${firstIssue.message}`
                  : `Fix the error in ${issueSection}: ${firstIssue.message}`}
              </InlineNoticeText>
            </InlineNotice>
          )}

          {readOnly ? (
            <fieldset disabled className="min-w-0">
              {children}
            </fieldset>
          ) : (
            children
          )}
        </div>
      </StandardFormDialog>
    </Form>
  );
}

function IdentityProviderWizardStepper({
  steps,
  activeStep,
  onSelect,
}: {
  steps: ReadonlyArray<MarkedIdentityProviderStep>;
  activeStep: IdentityProviderDialogSection;
  onSelect: (step: IdentityProviderDialogSection) => void;
}) {
  const activeIndex = steps.findIndex((step) => step.id === activeStep);

  return (
    <nav aria-label="Progress">
      <ol
        className={cn(
          "grid grid-cols-2 gap-3",
          steps.length === 5
            ? "sm:grid-cols-5"
            : steps.length === 4
              ? "sm:grid-cols-4"
              : "sm:grid-cols-3",
        )}
      >
        {steps.map((step, index) => {
          const isActive = index === activeIndex;
          const isComplete = !step.invalid && index < activeIndex;

          return (
            <li key={step.id} className="min-w-0">
              <UnstyledButton
                type="button"
                data-testid={getIdentityProviderDialogNavButtonTestId(step.id)}
                aria-current={isActive ? "step" : undefined}
                aria-description={step.status}
                onClick={() => onSelect(step.id)}
                className="group block w-full min-w-0 space-y-1.5 rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    "block h-1 w-full rounded-full transition-colors duration-300",
                    step.invalid
                      ? isActive
                        ? "bg-destructive"
                        : "bg-destructive/75 group-hover:bg-destructive"
                      : isActive
                        ? "bg-primary"
                        : isComplete
                          ? "bg-primary/65"
                          : "bg-primary/25 group-hover:bg-primary/45",
                  )}
                />
                <span
                  className={cn(
                    "flex items-center gap-1.5 text-xs transition-colors",
                    isActive
                      ? "font-medium text-foreground"
                      : "text-muted-foreground group-hover:text-foreground",
                  )}
                >
                  <span
                    aria-hidden="true"
                    className="inline-flex size-3.5 shrink-0 items-center justify-center"
                  >
                    {step.invalid ? (
                      <AlertCircle className="size-3 text-destructive" />
                    ) : isComplete ? (
                      <Check className="size-3 text-primary" />
                    ) : (
                      <span className="tabular-nums">{index + 1}</span>
                    )}
                  </span>
                  <span className="truncate">{step.label}</span>
                  {step.status && (
                    <span
                      aria-hidden="true"
                      className={cn(
                        "ml-auto shrink-0 truncate text-[11px] font-normal",
                        step.invalid
                          ? "text-destructive"
                          : "text-muted-foreground",
                      )}
                    >
                      {step.status}
                    </span>
                  )}
                </span>
              </UnstyledButton>
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
