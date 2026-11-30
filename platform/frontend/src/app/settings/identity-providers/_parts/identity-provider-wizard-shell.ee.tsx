// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
"use client";

import {
  getIdentityProviderDialogNavButtonTestId,
  type IdentityProviderFormValues,
} from "@archestra/shared";
import { AlertCircle, ArrowLeft, ArrowRight, Check } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import {
  type SubmitHandler,
  type UseFormReturn,
  useFormState,
} from "react-hook-form";
import { Button } from "@/components/ui/button";
import { Form } from "@/components/ui/form";
import { InlineNotice, InlineNoticeText } from "@/components/ui/inline-notice";
import { UnstyledButton } from "@/components/ui/unstyled-button";
import { WizardFooter } from "@/components/wizard-footer";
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
  form: UseFormReturn<IdentityProviderFormValues>;
  activeSection: IdentityProviderDialogSection;
  navItems: IdentityProviderDialogNavItem[];
  onActiveSectionChange: (section: IdentityProviderDialogSection) => void;
  onSubmit: SubmitHandler<IdentityProviderFormValues>;
  children: ReactNode;
  primaryAction: ReactNode;
  secondaryLeftAction?: ReactNode;
  onCancel?: () => void;
  hideFooter?: boolean;
  readOnly?: boolean;
  banner?: ReactNode;
}

export function IdentityProviderWizardShell({
  form,
  activeSection,
  navItems,
  onActiveSectionChange,
  onSubmit,
  children,
  primaryAction,
  secondaryLeftAction,
  onCancel,
  hideFooter = false,
  readOnly = false,
  banner,
}: IdentityProviderWizardShellProps) {
  const formRef = useRef<HTMLFormElement>(null);
  useWizardStepFocus(activeSection, formRef);

  const { errors } = useFormState({ control: form.control });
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
      onActiveSectionChange(section);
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

  return (
    <Form {...form}>
      <form ref={formRef} onSubmit={handleSubmit} className="space-y-6">
        {banner}

        <IdentityProviderWizardStepper
          steps={markedSteps}
          activeStep={activeSection}
          onSelect={onActiveSectionChange}
        />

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

        <div className="rounded-lg border bg-card p-6">
          {readOnly ? (
            <fieldset disabled className="min-w-0">
              {children}
            </fieldset>
          ) : (
            children
          )}
        </div>

        {!hideFooter && (
          <WizardFooter>
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              {prevStep && (
                <Button
                  key="back"
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => onActiveSectionChange(prevStep.id)}
                >
                  <ArrowLeft className="h-4 w-4" />
                  <span>Back</span>
                </Button>
              )}
              {secondaryLeftAction}
            </div>
            <div className="flex items-center gap-2">
              {onCancel && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={onCancel}
                >
                  <span>Cancel</span>
                </Button>
              )}
              {nextStep && (
                <Button
                  key="next"
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => onActiveSectionChange(nextStep.id)}
                >
                  <span>Next</span>
                  <ArrowRight className="h-4 w-4" />
                </Button>
              )}
              {primaryAction}
            </div>
          </WizardFooter>
        )}
      </form>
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
                  <span aria-hidden="true" className="inline-flex shrink-0">
                    {step.invalid ? (
                      <AlertCircle className="size-3 text-destructive" />
                    ) : isComplete ? (
                      <Check className="size-3 text-primary" />
                    ) : (
                      <span className="tabular-nums">{index + 1}</span>
                    )}
                  </span>
                  <span className="truncate">{step.label}</span>
                </span>
                {step.status && (
                  <span
                    aria-hidden="true"
                    className={cn(
                      "block truncate text-[11px] font-normal",
                      step.invalid
                        ? "text-destructive"
                        : "text-muted-foreground",
                    )}
                  >
                    {step.status}
                  </span>
                )}
              </UnstyledButton>
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
