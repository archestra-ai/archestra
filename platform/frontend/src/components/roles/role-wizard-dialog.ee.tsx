// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
"use client";

import {
  getResourceNameFieldProblem,
  type Permissions,
  RESOURCE_NAME_RULES,
} from "@archestra/shared";
import { AlertCircle, ArrowLeft, ArrowRight, Check } from "lucide-react";
import {
  type ComponentProps,
  type FormEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { useForm } from "react-hook-form";
import { StandardFormDialog } from "@/components/standard-dialog";
import { Button } from "@/components/ui/button";
import { FieldDescription } from "@/components/ui/field-description";
import {
  Form,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
  useFormField,
} from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PermissionButton } from "@/components/ui/permission-button";
import { RolePicker } from "@/components/ui/role-picker";
import { Textarea } from "@/components/ui/textarea";
import { UnstyledButton } from "@/components/ui/unstyled-button";
import { mergeRoleSelectionPermissions } from "@/components/ui/use-role-picker";
import { DialogCancelButton } from "@/components/unsaved-changes-guard";
import { useAllPermissions } from "@/lib/auth/auth.query";
import { useSubmitLock } from "@/lib/hooks/use-submit-lock";
import { useRouter } from "@/lib/navigation";
import {
  RoleNameTakenError,
  useCreateRole,
  useRoles,
  useUpdateRole,
} from "@/lib/role.query";
import { cn } from "@/lib/utils/tailwind";
import { allPermissionRows, countGranted } from "./permission-list-model.ee";
import { PermissionList } from "./permission-list.ee";

/** What a role grants, as both the wizard dialog and the role's page explain it. */
export const ROLE_PERMISSIONS_INTRO =
  "A role grants permissions for every object of a type, such as all agents. Access to one specific object is set on that object itself.";

export type EditableRole = {
  id: string;
  name: string;
  description?: string | null;
  permission: Permissions;
};

type RoleFormValues = {
  name: string;
  description: string;
  permission: Permissions;
};

type StepId = "details" | "permissions";

interface RoleWizardStep {
  id: StepId;
  label: string;
  invalid?: boolean;
  status?: string;
}

const DEFAULT_VALUES: RoleFormValues = {
  name: "",
  description: "",
  permission: {},
};

function toFormValues(role: EditableRole | null): RoleFormValues {
  if (!role) return DEFAULT_VALUES;
  return {
    name: role.name,
    description: role.description ?? "",
    permission: role.permission,
  };
}

/**
 * Create or edit a custom role in a 2-step wizard dialog (`Details` ->
 * `Permissions`). Creating a role offers `RolePicker` under "Start from" to copy
 * permissions from built-in or custom roles, then opens the new role's detail
 * page; editing updates the role in place.
 */
export function RoleWizardDialog({
  open,
  onOpenChange,
  role = null,
  initialFromRoleId = null,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Custom role to edit; null creates a new custom role. */
  role?: EditableRole | null;
  /** Optional role ID or role slug to preselect in "Start from" when creating. */
  initialFromRoleId?: string | null;
}) {
  const router = useRouter();
  const isEdit = role !== null;
  const { data: grantable } = useAllPermissions();
  const { data: roles } = useRoles();
  const createMutation = useCreateRole();
  const updateMutation = useUpdateRole();
  const isPending = createMutation.isPending || updateMutation.isPending;
  const submitOnce = useSubmitLock(isPending);

  const [step, setStep] = useState<StepId>("details");
  const [startFrom, setStartFrom] = useState("");
  const [seededKey, setSeededKey] = useState<string | null>(null);
  const bodyRef = useRef<HTMLDivElement>(null);

  const form = useForm<RoleFormValues>({
    mode: "onTouched",
    defaultValues: DEFAULT_VALUES,
    values: toFormValues(role),
    resetOptions: { keepDirtyValues: true },
  });

  // Reset wizard state cleanly whenever the dialog opens on a new subject.
  const openTargetKey = open
    ? isEdit
      ? `edit:${role.id}`
      : `create:${initialFromRoleId ?? ""}`
    : null;
  const prevTargetKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (openTargetKey === prevTargetKeyRef.current) return;
    prevTargetKeyRef.current = openTargetKey;
    if (!openTargetKey) return;
    setStep("details");
    setStartFrom("");
    setSeededKey(null);
    form.reset(toFormValues(role), { keepDirtyValues: false });
  }, [openTargetKey, role, form]);

  // Seed `Start from` when opened via "New role from this one" (`initialFromRoleId`)
  // once `roles` are available, unless the user already edited permissions.
  useEffect(() => {
    if (!open || isEdit || !initialFromRoleId || !roles) return;
    const seedSignature = `${initialFromRoleId}:${roles.length}`;
    if (seededKey === seedSignature) return;
    setSeededKey(seedSignature);
    if (form.formState.isDirty) return;

    const match = roles.find(
      (entry) =>
        entry.id === initialFromRoleId || entry.role === initialFromRoleId,
    );
    const pickerValue = match ? match.role : initialFromRoleId;
    const copied = match
      ? match.permission
      : (mergeRoleSelectionPermissions(pickerValue, roles) as Permissions);
    if (match || Object.keys(copied).length > 0) {
      setStartFrom(pickerValue);
      form.setValue("permission", copied, { shouldDirty: false });
    }
  }, [open, isEdit, initialFromRoleId, roles, seededKey, form]);

  const permission = form.watch("permission");
  const currentName = form.watch("name");
  const isDirty = form.formState.isDirty;
  const selected = countGranted(permission, allPermissionRows);

  const nameProblem = getResourceNameFieldProblem(currentName, {
    ...RESOURCE_NAME_RULES.role,
    storedName: role?.name,
    rows: roles,
    editingId: role?.id,
  });
  const formGap =
    nameProblem ?? (selected === 0 ? "Select at least one permission." : null);

  const hasNameError = Boolean(
    form.formState.errors.name ||
    (currentName.trim().length > 0 && nameProblem),
  );

  const wizardSteps: RoleWizardStep[] = [
    {
      id: "details",
      label: "Details",
      invalid: hasNameError,
      status: hasNameError ? "1 field to fix" : undefined,
    },
    {
      id: "permissions",
      label: "Permissions",
      status: `${selected} selected`,
    },
  ];

  const closeDialog = useCallback(
    (nextOpen: boolean) => {
      if (!nextOpen) {
        form.reset(toFormValues(role), { keepDirtyValues: false });
        setStep("details");
        setStartFrom("");
        setSeededKey(null);
      }
      onOpenChange(nextOpen);
    },
    [form, onOpenChange, role],
  );

  // Check the name on every move to `permissions` (Next, Enter, or the stepper)
  // so an invalid or blank name is never hidden off-screen.
  const goToStep = useCallback(
    async (target: StepId) => {
      if (target === step) return;
      if (target === "permissions" && !(await form.trigger("name"))) {
        form.setFocus("name");
        return;
      }
      setStep(target);
      bodyRef.current?.scrollTo({ top: 0 });
    },
    [form, step],
  );

  const onStartFromChange = (nextValue: string) => {
    setStartFrom(nextValue);
    const copied = mergeRoleSelectionPermissions(
      nextValue,
      roles ?? [],
    ) as Permissions;
    form.setValue("permission", copied, { shouldDirty: true });
  };

  const submitForm = form.handleSubmit((values) => {
    const trimmedName = values.name.trim();
    const trimmedDescription = values.description.trim();

    if (isEdit) {
      submitOnce(() =>
        updateMutation.mutate(
          {
            roleId: role.id,
            data: {
              name: trimmedName,
              description: trimmedDescription,
              permission: values.permission,
            },
          } as Parameters<typeof updateMutation.mutate>[0],
          {
            onSuccess: () => {
              closeDialog(false);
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
      return;
    }

    submitOnce(() =>
      createMutation.mutate(
        {
          name: trimmedName,
          description: trimmedDescription || undefined,
          permission: values.permission,
        } as Parameters<typeof createMutation.mutate>[0],
        {
          onSuccess: (created) => {
            closeDialog(false);
            if (created?.id) {
              router.push(`/settings/roles/${created.id}`);
            }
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

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    // When creating, pressing Enter on Step 1 advances to Step 2 instead of
    // submitting prematurely before permissions are reviewed.
    if (!isEdit && step === "details") {
      event.preventDefault();
      void goToStep("permissions");
      return;
    }
    void submitForm(event);
  };

  return (
    <Form {...form}>
      <StandardFormDialog
        open={open}
        onOpenChange={closeDialog}
        isDirty={isDirty}
        title={isEdit ? "Edit custom role" : "Create custom role"}
        description={
          isEdit
            ? "Update this custom role's name, description, and organization-wide permissions."
            : "Name the role, optionally copy permissions from an existing role, and choose what it grants."
        }
        size="large"
        className="h-[min(44rem,88dvh)] max-w-3xl"
        bodyRef={bodyRef}
        onSubmit={handleSubmit}
        beforeBody={
          <div className="shrink-0 border-b px-4 py-3">
            <RoleWizardStepper
              steps={wizardSteps}
              activeStep={step}
              allUnlocked={isEdit}
              onSelect={(target) => void goToStep(target)}
            />
          </div>
        }
        footer={
          <>
            <div className="mr-auto flex items-center gap-2">
              {step === "permissions" ? (
                <Button
                  key="back"
                  type="button"
                  variant="ghost"
                  onClick={() => void goToStep("details")}
                >
                  <ArrowLeft />
                  <span>Back</span>
                </Button>
              ) : null}
              <span className="text-xs text-muted-foreground tabular-nums">
                {selected} {selected === 1 ? "permission" : "permissions"}{" "}
                selected
              </span>
            </div>
            <DialogCancelButton key="cancel" variant="outline" />
            {step === "details" ? (
              isEdit ? (
                <>
                  <Button
                    key="next-edit"
                    type="button"
                    variant="outline"
                    onClick={() => void goToStep("permissions")}
                  >
                    <span>Next</span>
                    <ArrowRight />
                  </Button>
                  <PermissionButton
                    key="save"
                    permissions={{ ac: ["update"] }}
                    type="submit"
                    disabled={
                      !isDirty || formGap !== null || updateMutation.isPending
                    }
                    tooltip={
                      isDirty && !updateMutation.isPending
                        ? (formGap ?? undefined)
                        : undefined
                    }
                  >
                    <span>
                      {updateMutation.isPending ? "Saving..." : "Save changes"}
                    </span>
                  </PermissionButton>
                </>
              ) : (
                <Button
                  key="next-create"
                  type="button"
                  onClick={() => void goToStep("permissions")}
                >
                  <span>Next</span>
                  <ArrowRight />
                </Button>
              )
            ) : isEdit ? (
              <PermissionButton
                key="save"
                permissions={{ ac: ["update"] }}
                type="submit"
                disabled={
                  !isDirty || formGap !== null || updateMutation.isPending
                }
                tooltip={
                  isDirty && !updateMutation.isPending
                    ? (formGap ?? undefined)
                    : undefined
                }
              >
                <span>
                  {updateMutation.isPending ? "Saving..." : "Save changes"}
                </span>
              </PermissionButton>
            ) : (
              <PermissionButton
                key="create"
                permissions={{ ac: ["create"] }}
                type="submit"
                disabled={formGap !== null || createMutation.isPending}
                tooltip={
                  !createMutation.isPending ? (formGap ?? undefined) : undefined
                }
              >
                <span>
                  {createMutation.isPending ? "Creating..." : "Create role"}
                </span>
              </PermissionButton>
            )}
          </>
        }
      >
        <div
          hidden={step !== "details"}
          inert={step !== "details"}
          className="space-y-4"
        >
          <FormField
            control={form.control}
            name="name"
            rules={{
              validate: (value) =>
                getResourceNameFieldProblem(value, {
                  ...RESOURCE_NAME_RULES.role,
                  storedName: role?.name,
                  rows: roles,
                  editingId: role?.id,
                }) ?? true,
            }}
            render={({ field, fieldState }) => {
              const liveProblem =
                field.value.trim().length > 0
                  ? getResourceNameFieldProblem(field.value, {
                      ...RESOURCE_NAME_RULES.role,
                      storedName: role?.name,
                      rows: roles,
                      editingId: role?.id,
                    })
                  : null;
              const hasError = Boolean(fieldState.error || liveProblem);
              return (
                <FormItem>
                  <FormLabel>Name</FormLabel>
                  <RoleNameInput
                    placeholder="e.g. Developer"
                    autoComplete="off"
                    hasError={hasError}
                    {...field}
                    onChange={(event) => {
                      if (fieldState.error) form.clearErrors("name");
                      field.onChange(event);
                    }}
                  />
                  <FormMessage>{liveProblem}</FormMessage>
                </FormItem>
              );
            }}
          />

          <FormField
            control={form.control}
            name="description"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Description</FormLabel>
                <RoleDescriptionTextarea
                  placeholder="Who this role is for and what it lets them do"
                  className="min-h-[72px]"
                  {...field}
                />
                <FieldDescription>
                  Shown to admins when assigning this role to users, teams,
                  service accounts, and invitations.
                </FieldDescription>
                <FormMessage />
              </FormItem>
            )}
          />

          {!isEdit && (
            <div className="space-y-2 pt-1">
              <div className="space-y-1">
                <Label htmlFor="role-start-from">Start from</Label>
                <FieldDescription id="role-start-from-description">
                  Copy another role&apos;s permissions as the starting point.
                  You can adjust every permission on the next step.
                </FieldDescription>
              </div>
              <RolePicker
                id="role-start-from"
                ariaLabel="Start from"
                aria-describedby="role-start-from-description"
                minSelected={0}
                restrictToGrantable={false}
                placeholder="Start blank (no permissions)"
                value={startFrom}
                onValueChange={onStartFromChange}
              />
              <p aria-live="polite" className="text-xs text-muted-foreground">
                {selected === 0 ? (
                  <span>
                    Starts blank — pick every permission on the next step.
                  </span>
                ) : (
                  <span>
                    {selected} of {allPermissionRows.length} permissions copied
                    as the starting point.
                  </span>
                )}
              </p>
            </div>
          )}
        </div>

        <div
          hidden={step !== "permissions"}
          inert={step !== "permissions"}
          className="space-y-4"
        >
          <p className="text-sm text-muted-foreground">
            {ROLE_PERMISSIONS_INTRO}
          </p>
          <FormField
            control={form.control}
            name="permission"
            render={({ field }) => (
              <PermissionList
                permissions={field.value}
                onChange={field.onChange}
                grantable={grantable ?? {}}
              />
            )}
          />
        </div>
      </StandardFormDialog>
    </Form>
  );
}

function RoleWizardStepper({
  steps,
  activeStep,
  allUnlocked,
  onSelect,
}: {
  steps: ReadonlyArray<RoleWizardStep>;
  activeStep: StepId;
  allUnlocked: boolean;
  onSelect: (step: StepId) => void;
}) {
  const activeIndex = steps.findIndex((step) => step.id === activeStep);

  return (
    <nav aria-label="Progress">
      <ol className="grid grid-cols-2 gap-3">
        {steps.map((step, index) => {
          const isActive = index === activeIndex;
          const isComplete = !step.invalid && index < activeIndex;
          const isReachable = allUnlocked || index > activeIndex;

          return (
            <li key={step.id} className="min-w-0">
              <UnstyledButton
                type="button"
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
                          : isReachable
                            ? "bg-primary/25 group-hover:bg-primary/45"
                            : "bg-border",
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
                        "ml-auto shrink-0 truncate text-[11px] font-normal tabular-nums",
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

function RoleNameInput({
  hasError,
  ...props
}: ComponentProps<typeof Input> & { hasError: boolean }) {
  const { formItemId, formDescriptionId, formMessageId } = useFormField();
  return (
    <Input
      id={formItemId}
      aria-invalid={hasError}
      aria-describedby={
        hasError ? `${formDescriptionId} ${formMessageId}` : formDescriptionId
      }
      {...props}
    />
  );
}

function RoleDescriptionTextarea(props: ComponentProps<typeof Textarea>) {
  const { error, formItemId, formDescriptionId, formMessageId } =
    useFormField();
  return (
    <Textarea
      id={formItemId}
      aria-invalid={!!error}
      aria-describedby={
        error ? `${formDescriptionId} ${formMessageId}` : formDescriptionId
      }
      {...props}
    />
  );
}
