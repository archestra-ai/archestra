"use client";

import {
  getResourceNameFieldProblem,
  RESOURCE_NAME_RULES,
} from "@archestra/shared";
import { Loader2 } from "lucide-react";
import { useForm } from "react-hook-form";
import { FormDialog } from "@/components/form-dialog";
import { IdentityFields } from "@/components/identity-fields";
import { RoleAssignmentBlockedNotice } from "@/components/role-assignment-blocked-notice";
import {
  DialogBody,
  DialogForm,
  DialogStickyFooter,
} from "@/components/ui/dialog";
import { FieldDescription } from "@/components/ui/field-description";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PermissionButton } from "@/components/ui/permission-button";
import { RoleSelect } from "@/components/ui/role-select";
import { Textarea } from "@/components/ui/textarea";
import { DialogCancelButton } from "@/components/unsaved-changes-guard";
import { useSubmitLock } from "@/lib/hooks/use-submit-lock";
import { useRouter } from "@/lib/navigation";
import {
  ServiceAccountNameTakenError,
  useCreateServiceAccount,
  useServiceAccounts,
} from "@/lib/service-account.query";
import { formatRoleName } from "@/lib/utils/role";
import { ServiceAccountTeamSelect } from "./service-account-team-select";

/**
 * Creating a service account takes only a name, a description, its roles and
 * a team, so it
 * is a dialog. It then opens the account's page, where its API keys and
 * federated credentials are added. Labels are set later on the edit page.
 */
export function CreateServiceAccountDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const router = useRouter();
  const createMutation = useCreateServiceAccount();
  const { data: existingAccounts } = useServiceAccounts({ enabled: open });
  const submitOnce = useSubmitLock(createMutation.isPending);
  const form = useForm<CreateValues>({
    mode: "onTouched",
    defaultValues: DEFAULT_VALUES,
  });
  const name = form.watch("name");
  const role = form.watch("role");
  const liveNameProblem =
    name.trim().length > 0
      ? getResourceNameFieldProblem(name, {
          ...RESOURCE_NAME_RULES.serviceAccount,
          rows: existingAccounts,
        })
      : null;
  const nameError = form.formState.errors.name?.message ?? liveNameProblem;
  const fullNameProblem = getResourceNameFieldProblem(name, {
    ...RESOURCE_NAME_RULES.serviceAccount,
    rows: existingAccounts,
  });
  const createGap =
    fullNameProblem ?? (!role ? "Select at least one role." : null);

  const close = (next: boolean) => {
    if (!next) {
      form.reset(DEFAULT_VALUES);
      createMutation.reset();
    }
    onOpenChange(next);
  };

  const submit = form.handleSubmit((values) =>
    submitOnce(async () => {
      const account = await createMutation
        .mutateAsync({
          name: values.name.trim(),
          description: values.description.trim() || null,
          icon: values.icon,
          role: values.role,
          ...(values.teamId ? { teamId: values.teamId } : {}),
        })
        // A refused role or taken name is explained in the form; anything else toasts.
        .catch((mutationError: unknown) => {
          if (mutationError instanceof ServiceAccountNameTakenError) {
            form.setError(
              "name",
              { type: "server", message: mutationError.message },
              { shouldFocus: true },
            );
          }
          return null;
        });
      if (!account) return;
      close(false);
      router.push(`/settings/service-accounts/${account.id}`);
    }),
  );

  const nameRegister = form.register("name", {
    validate: (value) =>
      getResourceNameFieldProblem(value, {
        ...RESOURCE_NAME_RULES.serviceAccount,
        rows: existingAccounts,
      }) ?? true,
    onChange: () => {
      if (form.formState.errors.name) form.clearErrors("name");
    },
  });

  return (
    <FormDialog
      open={open}
      onOpenChange={close}
      title="Create service account"
      description="You add its credentials next, on the account's page."
      size="medium"
      isDirty={form.formState.isDirty}
    >
      <DialogForm className="flex min-h-0 flex-1 flex-col" onSubmit={submit}>
        <DialogBody className="space-y-4">
          <IdentityFields
            icon={form.watch("icon")}
            onIconChange={(icon) =>
              form.setValue("icon", icon, { shouldDirty: true })
            }
            showLogos
            label={<Label htmlFor="service-account-name">Display name</Label>}
          >
            <Input
              id="service-account-name"
              placeholder="Automation service account"
              maxLength={RESOURCE_NAME_RULES.serviceAccount.maxLength}
              autoComplete="off"
              aria-invalid={Boolean(nameError)}
              aria-describedby={
                nameError ? "service-account-name-error" : undefined
              }
              {...nameRegister}
            />
            {nameError && (
              <p
                id="service-account-name-error"
                className="text-xs text-destructive"
              >
                {nameError}
              </p>
            )}
          </IdentityFields>
          <div className="space-y-2">
            <Label htmlFor="service-account-description">
              Description{" "}
              <span className="text-muted-foreground">(optional)</span>
            </Label>
            <Textarea
              id="service-account-description"
              placeholder="What this account is for, and who runs it"
              rows={2}
              maxLength={1000}
              {...form.register("description")}
            />
          </div>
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
              }}
              placeholder="Select a role"
              className="w-full"
            />
          </div>
          <RoleAssignmentBlockedNotice
            error={createMutation.error}
            name={formatRoleName(role)}
          />
          <ServiceAccountTeamSelect
            id="service-account-team"
            value={form.watch("teamId")}
            onChange={(teamId) =>
              form.setValue("teamId", teamId, { shouldDirty: true })
            }
          />
        </DialogBody>
        <DialogStickyFooter>
          <DialogCancelButton disabled={createMutation.isPending} />
          <PermissionButton
            permissions={{ serviceAccount: ["create"] }}
            type="submit"
            disabled={createGap !== null || createMutation.isPending}
            tooltip={
              form.formState.isDirty && !createMutation.isPending
                ? (createGap ?? undefined)
                : undefined
            }
          >
            {createMutation.isPending && (
              <Loader2 className="h-4 w-4 animate-spin" />
            )}
            <span>Create</span>
          </PermissionButton>
        </DialogStickyFooter>
      </DialogForm>
    </FormDialog>
  );
}

// === Internal helpers

type CreateValues = {
  name: string;
  description: string;
  icon: string | null;
  role: string;
  teamId: string | null;
};

const DEFAULT_VALUES: CreateValues = {
  name: "",
  description: "",
  icon: null,
  role: "member",
  teamId: null,
};
