// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
"use client";

import { useEffect, useRef, useState } from "react";
import { useForm } from "react-hook-form";
import {
  useSetSettingsAction,
  useSetSettingsPageHeader,
} from "@/app/settings/layout";
import type { ProfileLabelsRef } from "@/components/agent-labels";
import { PageBackLink } from "@/components/page-back-link";
import {
  SettingsSection,
  SettingsSectionGroup,
} from "@/components/settings-section";
import { Button } from "@/components/ui/button";
import { Form } from "@/components/ui/form";
import { WizardFooter } from "@/components/wizard-footer";
import { useAllPermissions } from "@/lib/auth/auth.query";
import { useRouter, useSearchParams } from "@/lib/navigation";
import { useCreateRole, useRoles } from "@/lib/role.query";
import { allPermissionRows, countGranted } from "./permission-list-model.ee";
import {
  type RoleFormValues,
  RoleIdentitySection,
  RoleLabelsSection,
  RolePermissionsSection,
} from "./role-form.ee";
import { BLANK_START, RoleStartFrom } from "./role-start-from.ee";

/**
 * A new custom role on one page, with the sections its edit page has: the
 * name and description, then the permissions. Between them, which role to
 * start from. `?from=<role id>` preselects the role to copy, which is how a
 * role's page offers "New role from this one".
 */
export function RoleCreatePage() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const setPageHeader = useSetSettingsPageHeader();
  const setActionButton = useSetSettingsAction();
  const { data: grantable } = useAllPermissions();
  const { data: roles } = useRoles();
  const createMutation = useCreateRole();
  const [from, setFrom] = useState(searchParams.get("from") ?? BLANK_START);
  const form = useForm<RoleFormValues>({
    defaultValues: { name: "", description: "", permission: {}, labels: [] },
  });
  const labelsRef = useRef<ProfileLabelsRef>(null);
  const selected = countGranted(form.watch("permission"), allPermissionRows);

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

  useEffect(() => {
    setPageHeader({
      title: "New role",
      documentTitle: "New role",
      backLink: (
        <PageBackLink href="/settings/roles">Back to roles</PageBackLink>
      ),
      breadcrumb: [{ label: "New role" }],
    });
    return () => setPageHeader(null);
  }, [setPageHeader]);

  // The list page's Create button would otherwise stay in the header.
  useEffect(() => {
    setActionButton(null);
  }, [setActionButton]);

  const submit = form.handleSubmit((values) => {
    createMutation.mutate(
      {
        name: values.name.trim(),
        description: values.description.trim() || undefined,
        permission: values.permission,
        labels: labelsRef.current?.saveUnsavedLabel() ?? values.labels,
      } as Parameters<typeof createMutation.mutate>[0],
      {
        onSuccess: (created) => {
          router.push(
            created ? `/settings/roles/${created.id}` : "/settings/roles",
          );
        },
      },
    );
  });

  const onStartFromChange = (value: string) => {
    setFrom(value);
    form.setValue(
      "permission",
      roles?.find((role) => role.id === value)?.permission ?? {},
    );
  };

  return (
    <Form {...form}>
      <form onSubmit={submit} className="space-y-4">
        <SettingsSectionGroup>
          <RoleIdentitySection form={form} />
          <SettingsSection
            title="Start from"
            description="Copy another role's permissions as the starting point. You change them under Permissions."
          >
            <RoleStartFrom
              roles={roles ?? []}
              value={from}
              onChange={onStartFromChange}
            />
          </SettingsSection>
          <RolePermissionsSection form={form} grantable={grantable ?? {}} />
          <RoleLabelsSection ref={labelsRef} form={form} />
        </SettingsSectionGroup>
        <WizardFooter>
          <span className="text-xs text-muted-foreground">
            {selected} permissions selected
          </span>
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              type="button"
              variant="outline"
              onClick={() => router.push("/settings/roles")}
            >
              Cancel
            </Button>
            {/* A missing name is said on the field when Create is pressed,
                as on the edit page. */}
            <Button
              size="sm"
              type="submit"
              disabled={selected === 0 || createMutation.isPending}
            >
              <span>
                {createMutation.isPending ? "Creating..." : "Create role"}
              </span>
            </Button>
          </div>
        </WizardFooter>
      </form>
    </Form>
  );
}
