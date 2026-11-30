// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
"use client";

import {
  getResourceNameFieldProblem,
  type Permissions,
  RESOURCE_NAME_RULES,
} from "@archestra/shared";
import type { ComponentProps } from "react";
import type { UseFormReturn } from "react-hook-form";
import { SettingsSection } from "@/components/settings-section";
import {
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
  useFormField,
} from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { PermissionList } from "./permission-list.ee";

/** What a role grants, as both the edit form and the role's page explain it. */
export const ROLE_PERMISSIONS_INTRO =
  "A role grants permissions for every object of a type, such as all agents. Access to one specific object is set on that object itself.";

export type RoleFormValues = {
  name: string;
  description: string;
  permission: Permissions;
};

/** The name and description of a role, as the create and edit pages ask. */
export function RoleIdentitySection({
  form,
  disabled,
  storedName,
  existingRoles,
  editingId,
}: {
  form: UseFormReturn<RoleFormValues>;
  disabled?: boolean;
  storedName?: string;
  existingRoles?: readonly { id: string; name: string }[];
  editingId?: string;
}) {
  return (
    <SettingsSection
      title="Identity"
      description="Name and description shown to admins when assigning this role to users, teams, and invitations."
    >
      <FormField
        control={form.control}
        name="name"
        rules={{
          validate: (value) =>
            getResourceNameFieldProblem(value, {
              ...RESOURCE_NAME_RULES.role,
              storedName,
              rows: existingRoles,
              editingId,
            }) ?? true,
        }}
        render={({ field, fieldState }) => {
          const liveProblem =
            field.value.trim().length > 0
              ? getResourceNameFieldProblem(field.value, {
                  ...RESOURCE_NAME_RULES.role,
                  storedName,
                  rows: existingRoles,
                  editingId,
                })
              : null;
          const hasError = Boolean(fieldState.error || liveProblem);
          return (
            <FormItem>
              <FormLabel>Name</FormLabel>
              <RoleNameInput
                placeholder="e.g. Developer"
                disabled={disabled}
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
              disabled={disabled}
              className="min-h-[60px]"
              {...field}
            />
            <FormMessage />
          </FormItem>
        )}
      />
    </SettingsSection>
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

/**
 * The permissions a role grants, with the one sentence that keeps a role's
 * organization-wide grants apart from access to a particular object.
 */
export function RolePermissionsSection({
  form,
  grantable,
}: {
  form: UseFormReturn<RoleFormValues>;
  grantable: Permissions;
}) {
  return (
    <SettingsSection
      title="Permissions"
      description={ROLE_PERMISSIONS_INTRO}
      stickyLabel
    >
      <FormField
        control={form.control}
        name="permission"
        render={({ field }) => (
          <PermissionList
            permissions={field.value}
            onChange={field.onChange}
            grantable={grantable}
          />
        )}
      />
    </SettingsSection>
  );
}
