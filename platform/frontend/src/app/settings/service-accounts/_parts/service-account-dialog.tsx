"use client";

import {
  getResourceNameFieldProblem,
  RESOURCE_NAME_RULES,
} from "@archestra/shared";
import { Loader2 } from "lucide-react";
import { type ComponentProps, useRef } from "react";
import { useForm } from "react-hook-form";
import { AdvancedSection } from "@/components/advanced-section";
import {
  type ProfileLabel,
  ProfileLabels,
  type ProfileLabelsRef,
} from "@/components/agent-labels";
import { FormDialog } from "@/components/form-dialog";
import { IdentityFields } from "@/components/identity-fields";
import { RoleAssignmentBlockedNotice } from "@/components/role-assignment-blocked-notice";
import {
  DialogBody,
  DialogForm,
  DialogStickyFooter,
} from "@/components/ui/dialog";
import { FieldDescription } from "@/components/ui/field-description";
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
  useFormField,
} from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PermissionButton } from "@/components/ui/permission-button";
import { RoleSelect } from "@/components/ui/role-select";
import { Textarea } from "@/components/ui/textarea";
import { DialogCancelButton } from "@/components/unsaved-changes-guard";
import { useSubmitLock } from "@/lib/hooks/use-submit-lock";
import { useRouter } from "@/lib/navigation";
import {
  type ServiceAccount,
  ServiceAccountNameTakenError,
  useCreateServiceAccount,
  useServiceAccounts,
  useUpdateServiceAccount,
} from "@/lib/service-account.query";
import { formatRoleName } from "@/lib/utils/role";
import { ServiceAccountTeamSelect } from "./service-account-team-select";

export type EditableServiceAccount = Pick<
  ServiceAccount,
  "id" | "name" | "description" | "icon" | "role" | "teamId" | "labels"
>;

export type ServiceAccountFormValues = {
  name: string;
  description: string;
  icon: string | null;
  role: string;
  teamId: string | null;
  labels: ProfileLabel[];
};

const DEFAULT_VALUES: ServiceAccountFormValues = {
  name: "",
  description: "",
  icon: null,
  role: "member",
  teamId: null,
  labels: [],
};

function toFormValues(
  account: EditableServiceAccount | null,
): ServiceAccountFormValues {
  if (!account) return DEFAULT_VALUES;
  return {
    name: account.name,
    description: account.description ?? "",
    icon: account.icon ?? null,
    role: account.role,
    teamId: account.teamId,
    labels: account.labels,
  };
}

/**
 * Create or edit a service account in a dialog. Creating an account opens its
 * detail page afterwards, where API keys and federated credentials live;
 * editing updates the account in place.
 */
export function ServiceAccountDialog({
  open,
  onOpenChange,
  account = null,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The service account being edited; null creates a new one. */
  account?: EditableServiceAccount | null;
}) {
  const router = useRouter();
  const createMutation = useCreateServiceAccount();
  const updateMutation = useUpdateServiceAccount();
  const { data: existingAccounts } = useServiceAccounts({ enabled: open });
  const isPending = createMutation.isPending || updateMutation.isPending;
  const submitOnce = useSubmitLock(isPending);
  const labelsRef = useRef<ProfileLabelsRef>(null);

  const form = useForm<ServiceAccountFormValues>({
    mode: "onTouched",
    defaultValues: DEFAULT_VALUES,
    values: toFormValues(account),
    // A background refetch must not wipe edits in progress.
    resetOptions: { keepDirtyValues: true },
  });

  const isEditing = account !== null;
  const isDirty = form.formState.isDirty;
  const name = form.watch("name");
  const role = form.watch("role");
  const labels = form.watch("labels");
  const mutationError = isEditing ? updateMutation.error : createMutation.error;

  const fullNameProblem = getResourceNameFieldProblem(name, {
    ...RESOURCE_NAME_RULES.serviceAccount,
    storedName: account?.name,
    rows: existingAccounts,
    editingId: account?.id,
  });
  const draftGap =
    fullNameProblem ?? (!role ? "Select at least one role." : null);

  const close = (next: boolean) => {
    if (!next) {
      form.reset(toFormValues(account));
      createMutation.reset();
      updateMutation.reset();
    }
    onOpenChange(next);
  };

  const submit = form.handleSubmit((values) =>
    submitOnce(async () => {
      const nextLabels = labelsRef.current?.saveUnsavedLabel() ?? values.labels;
      if (account) {
        const saved = await updateMutation
          .mutateAsync({
            id: account.id,
            body: {
              name: values.name.trim(),
              description: values.description.trim() || null,
              icon: values.icon,
              role: values.role,
              // Only when changed: linking is checked against team admin rights,
              // which someone editing just the name may not hold.
              ...(values.teamId !== account.teamId
                ? { teamId: values.teamId }
                : {}),
              labels: nextLabels,
            },
          })
          .catch((error: unknown) => {
            if (error instanceof ServiceAccountNameTakenError) {
              form.setError(
                "name",
                { type: "server", message: error.message },
                { shouldFocus: true },
              );
            }
            return null;
          });
        if (!saved) return;
        form.reset({ ...values, labels: nextLabels });
        close(false);
        return;
      }

      const created = await createMutation
        .mutateAsync({
          name: values.name.trim(),
          description: values.description.trim() || null,
          icon: values.icon,
          role: values.role,
          ...(values.teamId ? { teamId: values.teamId } : {}),
          ...(nextLabels.length > 0 ? { labels: nextLabels } : {}),
        })
        // A refused role or taken name is explained in the form; anything else toasts.
        .catch((error: unknown) => {
          if (error instanceof ServiceAccountNameTakenError) {
            form.setError(
              "name",
              { type: "server", message: error.message },
              { shouldFocus: true },
            );
          }
          return null;
        });
      if (!created) return;
      close(false);
      router.push(`/settings/service-accounts/${created.id}`);
    }),
  );

  return (
    <FormDialog
      open={open}
      onOpenChange={close}
      title={isEditing ? "Edit service account" : "Create service account"}
      description={
        isEditing
          ? "How the account appears in lists and logs, and what it can do."
          : "You add its credentials next, on the account's page."
      }
      size="medium"
      isDirty={isDirty}
    >
      <Form {...form}>
        <DialogForm className="flex min-h-0 flex-1 flex-col" onSubmit={submit}>
          <DialogBody className="space-y-4">
            <FormField
              control={form.control}
              name="name"
              rules={{
                validate: (value) =>
                  getResourceNameFieldProblem(value, {
                    ...RESOURCE_NAME_RULES.serviceAccount,
                    storedName: account?.name,
                    rows: existingAccounts,
                    editingId: account?.id,
                  }) ?? true,
              }}
              render={({ field, fieldState }) => {
                const liveProblem =
                  field.value.trim().length > 0
                    ? getResourceNameFieldProblem(field.value, {
                        ...RESOURCE_NAME_RULES.serviceAccount,
                        storedName: account?.name,
                        rows: existingAccounts,
                        editingId: account?.id,
                      })
                    : null;
                const hasError = Boolean(fieldState.error || liveProblem);
                return (
                  <FormItem>
                    <IdentityFields
                      icon={form.watch("icon")}
                      onIconChange={(icon) =>
                        form.setValue("icon", icon, { shouldDirty: true })
                      }
                      showLogos
                      label={<FormLabel>Display name</FormLabel>}
                    >
                      <ServiceAccountNameInput
                        placeholder="Automation service account"
                        maxLength={RESOURCE_NAME_RULES.serviceAccount.maxLength}
                        autoComplete="off"
                        hasError={hasError}
                        {...field}
                        onChange={(event) => {
                          if (fieldState.error) form.clearErrors("name");
                          field.onChange(event);
                        }}
                      />
                      <FormMessage>{liveProblem}</FormMessage>
                    </IdentityFields>
                  </FormItem>
                );
              }}
            />
            <FormField
              control={form.control}
              name="description"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>
                    Description{" "}
                    <span className="text-muted-foreground">(optional)</span>
                  </FormLabel>
                  <FormControl>
                    <Textarea
                      placeholder="What this account is for, and who runs it"
                      rows={2}
                      maxLength={1000}
                      {...field}
                    />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
            <div className="space-y-2">
              <Label htmlFor="service-account-role">Roles</Label>
              <FieldDescription id="service-account-role-description">
                Roles decide what the account can do.
              </FieldDescription>
              <RoleSelect
                multiple
                id="service-account-role"
                aria-describedby="service-account-role-description"
                value={role}
                onValueChange={(value) => {
                  form.setValue("role", value, { shouldDirty: true });
                  createMutation.reset();
                  updateMutation.reset();
                }}
                placeholder="Select a role"
                className="w-full"
              />
            </div>
            <RoleAssignmentBlockedNotice
              error={mutationError}
              name={formatRoleName(role)}
            />
            <ServiceAccountTeamSelect
              id="service-account-team"
              value={form.watch("teamId")}
              onChange={(teamId) =>
                form.setValue("teamId", teamId, { shouldDirty: true })
              }
            />
            <AdvancedSection
              key={`${open}-${account?.id ?? "new"}`}
              keepMounted
              defaultOpen={labels.length > 0}
            >
              <ProfileLabels
                ref={labelsRef}
                labels={labels}
                onLabelsChange={(next) =>
                  form.setValue("labels", next, { shouldDirty: true })
                }
              />
            </AdvancedSection>
          </DialogBody>
          <DialogStickyFooter>
            <DialogCancelButton disabled={isPending} />
            {account ? (
              <PermissionButton
                permissions={{ serviceAccount: ["update"] }}
                permissionScope={account.id}
                type="submit"
                disabled={!isDirty || draftGap !== null || isPending}
                tooltip={
                  isDirty && !isPending ? (draftGap ?? undefined) : undefined
                }
              >
                {isPending && <Loader2 className="h-4 w-4 animate-spin" />}
                <span>{isPending ? "Saving..." : "Save changes"}</span>
              </PermissionButton>
            ) : (
              <PermissionButton
                permissions={{ serviceAccount: ["create"] }}
                type="submit"
                disabled={draftGap !== null || isPending}
                tooltip={
                  isDirty && !isPending ? (draftGap ?? undefined) : undefined
                }
              >
                {isPending && <Loader2 className="h-4 w-4 animate-spin" />}
                <span>Create</span>
              </PermissionButton>
            )}
          </DialogStickyFooter>
        </DialogForm>
      </Form>
    </FormDialog>
  );
}

function ServiceAccountNameInput({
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
