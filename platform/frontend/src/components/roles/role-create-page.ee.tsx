// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
"use client";

import {
  getResourceNameFieldProblem,
  RESOURCE_NAME_RULES,
} from "@archestra/shared";
import { ArrowLeft, ArrowRight } from "lucide-react";
import {
  type FormEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useForm } from "react-hook-form";
import {
  useSetSettingsAction,
  useSetSettingsPageHeader,
} from "@/app/settings/layout";
import { PageBackLink } from "@/components/page-back-link";
import {
  SettingsSection,
  SettingsSectionGroup,
} from "@/components/settings-section";
import { Button } from "@/components/ui/button";
import { Form } from "@/components/ui/form";
import { PermissionButton } from "@/components/ui/permission-button";
import {
  UnsavedChangesDialog,
  usePageUnsavedChangesGuard,
} from "@/components/unsaved-changes-guard";
import { WizardFooter } from "@/components/wizard-footer";
import { WizardStepper } from "@/components/wizard-stepper";
import { useAllPermissions } from "@/lib/auth/auth.query";
import { useSubmitLock } from "@/lib/hooks/use-submit-lock";
import { useWizardStepFocus } from "@/lib/hooks/use-wizard-step-focus";
import { useSearchParams } from "@/lib/navigation";
import { RoleNameTakenError, useCreateRole, useRoles } from "@/lib/role.query";
import { allPermissionRows, countGranted } from "./permission-list-model.ee";
import {
  type RoleFormValues,
  RoleIdentitySection,
  RolePermissionsSection,
} from "./role-form.ee";
import { BLANK_START, RoleStartFrom } from "./role-start-from.ee";

type StepId = "details" | "permissions";
const steps = [
  { id: "details" as const, title: "Details" },
  { id: "permissions" as const, title: "Permissions" },
];

/**
 * Two steps: the name, description and which role to start from, then the
 * permissions. `?from=<role id>` preselects the role to copy, which is how a
 * role's page offers "New role from this one".
 */
export function RoleCreatePage() {
  const searchParams = useSearchParams();
  const setPageHeader = useSetSettingsPageHeader();
  const setActionButton = useSetSettingsAction();
  const { data: grantable } = useAllPermissions();
  const { data: roles } = useRoles();
  const createMutation = useCreateRole();
  const runSubmit = useSubmitLock(createMutation.isPending);
  const [step, setStep] = useState<StepId>("details");
  const formRef = useRef<HTMLFormElement>(null);
  useWizardStepFocus(step, formRef);
  const [from, setFrom] = useState(searchParams.get("from") ?? BLANK_START);
  const form = useForm<RoleFormValues>({
    mode: "onTouched",
    defaultValues: { name: "", description: "", permission: {} },
  });
  const permission = form.watch("permission");
  const name = form.watch("name");
  const selected = countGranted(permission, allPermissionRows);
  const nameProblem = getResourceNameFieldProblem(name, {
    ...RESOURCE_NAME_RULES.role,
    rows: roles,
  });
  const createGap =
    nameProblem ?? (selected === 0 ? "Select at least one permission." : null);

  // A deep-linked `?from=` lands before the roles have loaded; copy its
  // permissions once they have, unless the author already picked something.
  const [seeded, setSeeded] = useState(false);
  useEffect(() => {
    if (seeded || !roles) return;
    setSeeded(true);
    const role = roles.find((entry) => entry.id === from);
    if (role) form.setValue("permission", role.permission);
    else setFrom(BLANK_START);
  }, [seeded, roles, from, form]);

  useLayoutEffect(() => {
    setPageHeader({
      title: "New role",
      documentTitle: "New role",
      backLink: (
        <PageBackLink href="/settings/roles">Back to roles</PageBackLink>
      ),
    });
    return () => setPageHeader(null);
  }, [setPageHeader]);

  // The name is checked on every way to the permissions step, the step bar
  // included: on that step the name field is not on screen to show a problem,
  // and Create would send it to the server unchecked.
  const goToStep = useCallback(
    async (target: StepId) => {
      if (target === "permissions" && !(await form.trigger("name"))) {
        form.setFocus("name");
        return;
      }
      setStep(target);
    },
    [form],
  );

  useLayoutEffect(() => {
    setActionButton(
      <WizardStepper
        variant="progress"
        steps={steps}
        activeStep={step}
        onStepClick={goToStep}
      />,
    );
    return () => setActionButton(null);
  }, [setActionButton, step, goToStep]);

  // Leaving a started role asks first: Cancel, the back link and the sidebar
  // all go through the same confirmation.
  const guard = usePageUnsavedChangesGuard(form.formState.isDirty);

  const index = steps.findIndex((entry) => entry.id === step);
  const prev = steps[index - 1];
  const next = steps[index + 1];

  const create = form.handleSubmit((values) => {
    runSubmit(() =>
      createMutation.mutate(
        {
          name: values.name.trim(),
          description: values.description.trim() || undefined,
          permission: values.permission,
        } as Parameters<typeof createMutation.mutate>[0],
        {
          onSuccess: (created) => {
            guard.leaveWithoutAsking(
              created ? `/settings/roles/${created.id}` : "/settings/roles",
            );
          },
          onError: (mutationError) => {
            if (mutationError instanceof RoleNameTakenError) {
              setStep("details");
              requestAnimationFrame(() =>
                form.setError(
                  "name",
                  { type: "server", message: mutationError.message },
                  { shouldFocus: true },
                ),
              );
            }
          },
        },
      ),
    );
  });

  // The form creates the role only from its last step. Submitting it earlier
  // (Enter in the name field) moves on, as the step's own button does.
  const submit = (event: FormEvent<HTMLFormElement>) => {
    if (next) {
      event.preventDefault();
      void goToStep(next.id);
      return;
    }
    void create(event);
  };

  const onStartFromChange = (value: string) => {
    setFrom(value);
    form.setValue(
      "permission",
      roles?.find((role) => role.id === value)?.permission ?? {},
      { shouldDirty: true },
    );
  };

  return (
    <Form {...form}>
      <form ref={formRef} onSubmit={submit} className="space-y-4">
        {step === "details" && (
          <SettingsSectionGroup>
            <RoleIdentitySection form={form} existingRoles={roles} />
            <SettingsSection
              title="Start from"
              description="Copy another role's permissions as the starting point. You change them on the next step."
            >
              <RoleStartFrom
                roles={roles ?? []}
                value={from}
                onChange={onStartFromChange}
              />
            </SettingsSection>
          </SettingsSectionGroup>
        )}
        {step === "permissions" && (
          <SettingsSectionGroup>
            <RolePermissionsSection form={form} grantable={grantable ?? {}} />
          </SettingsSectionGroup>
        )}
        <WizardFooter>
          <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
            {prev && (
              <Button
                size="sm"
                type="button"
                variant="outline"
                onClick={() => setStep(prev.id)}
              >
                <ArrowLeft className="h-4 w-4" />
                <span>{prev.title}</span>
              </Button>
            )}
            <span className="order-first text-center text-xs text-muted-foreground sm:order-none sm:text-left">
              {selected} permissions selected
            </span>
          </div>
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              type="button"
              variant="outline"
              onClick={() => guard.requestNavigate("/settings/roles")}
            >
              Cancel
            </Button>
            {/* The keys make these two separate buttons in the page. Without
                them React turns the step button into the submit button in
                place, and the browser then submits the form as the default
                action of the very click that moved to this step: the role
                was created before its permissions were shown. */}
            {next ? (
              <Button
                key="next"
                size="sm"
                type="button"
                onClick={() => goToStep(next.id)}
              >
                <span>{next.title}</span>
                <ArrowRight className="h-4 w-4" />
              </Button>
            ) : (
              <PermissionButton
                key="create"
                permissions={{ ac: ["create"] }}
                size="sm"
                type="submit"
                disabled={createGap !== null || createMutation.isPending}
                tooltip={
                  !createMutation.isPending
                    ? (nameProblem ?? undefined)
                    : undefined
                }
              >
                <span>
                  {createMutation.isPending ? "Creating..." : "Create role"}
                </span>
              </PermissionButton>
            )}
          </div>
        </WizardFooter>
      </form>
      <UnsavedChangesDialog
        open={guard.confirmOpen}
        onKeepEditing={guard.keepEditing}
        onDiscard={guard.discardChanges}
      />
    </Form>
  );
}
