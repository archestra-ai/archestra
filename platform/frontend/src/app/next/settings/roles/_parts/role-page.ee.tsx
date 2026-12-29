// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
"use client";

import {
  type archestraApiTypes,
  type Permissions,
  type PredefinedRoleName,
  roleDescriptions,
} from "@archestra/shared";
import { Copy, Download, MoreHorizontal, Pencil, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  type ProfileLabel,
  ProfileLabels,
  type ProfileLabelsRef,
} from "@/components/agent-labels";
import { Button } from "@/components/kit/button";
import { Card } from "@/components/kit/card";
import { Chip } from "@/components/kit/chip";
import { ConfirmDialog } from "@/components/kit/dialog";
import { Textarea } from "@/components/kit/field";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
} from "@/components/kit/menu";
import { Notice } from "@/components/kit/notice";
import {
  PAGE_COLUMN_CLASS,
  PageBar,
  PageTitle,
  TitleInput,
} from "@/components/kit/page-header";
import { SaveBar } from "@/components/kit/save-bar";
import { Section, SectionStack } from "@/components/kit/section";
import { UnsavedPageGuard } from "@/components/kit/unsaved-page-guard";
import {
  allPermissionRows,
  countGranted,
} from "@/components/roles/permission-list-model.ee";
import { downloadRoleAsJson } from "@/components/roles/role-export";
import { useAllPermissions, useHasPermissions } from "@/lib/auth/auth.query";
import { useIacManagedLockReason } from "@/lib/hooks/use-iac-managed-lock";
import { usePageTitle } from "@/lib/hooks/use-page-title";
import { useRouter, useSearchParams } from "@/lib/navigation";
import {
  useCreateRole,
  useDeleteRole,
  useRoles,
  useUpdateRole,
} from "@/lib/role.query";
import { formatRelativeTimeFromNow } from "@/lib/utils/date-time";
import { cn } from "@/lib/utils/tailwind";
import { ROLES_HREF, roleHref } from "./links";
import { PermissionList } from "./permission-list.ee";
import { RoleHolders } from "./role-holders.ee";
import { BLANK_START, StartFrom } from "./start-from.ee";

type Role = archestraApiTypes.GetRoleResponses["200"];

/**
 * One page for a role, the same while it is created and once it exists. A
 * custom role's name, description and permissions are edited in place and
 * saved from one bar; a built-in role is read-only and can only be copied.
 * A new role picks where its permissions start, `?from=<id>` preselecting
 * the role to copy.
 */
export function RolePage({ role }: { role?: Role }) {
  const isNew = !role;
  const router = useRouter();
  const searchParams = useSearchParams();
  usePageTitle(role?.name ?? "New role");
  const { data: grantable = {} } = useAllPermissions();
  const { data: canCreate } = useHasPermissions({ ac: ["create"] });
  const { data: canUpdate } = useHasPermissions({ ac: ["update"] });
  const { data: canDelete } = useHasPermissions({ ac: ["delete"] });
  const { data: roles } = useRoles();
  const create = useCreateRole();
  const update = useUpdateRole();
  const remove = useDeleteRole();

  const builtIn = !!role?.predefined;
  const lockedReason = useIacManagedLockReason(role?.labels);
  const editable = isNew
    ? canCreate !== false
    : !builtIn && !!canUpdate && !lockedReason;
  const refusal = builtIn
    ? "Built-in roles can't be changed. Start a new role from this one instead."
    : lockedReason
      ? `${lockedReason}.`
      : !editable
        ? "You don't have permission to change roles."
        : null;

  // ===== The draft: only what was changed, over what is saved =====
  const saved: Draft = {
    name: role?.name ?? "",
    description: role?.description ?? "",
    permission: role?.permission ?? {},
    labels: (role?.labels ?? []).map(({ key, value }) => ({ key, value })),
  };
  const [edits, setEdits] = useState<Partial<Draft>>({});
  const draft: Draft = { ...saved, ...edits };
  const patch = (next: Partial<Draft>) => {
    if (editable) setEdits((current) => ({ ...current, ...next }));
  };
  const [from, setFrom] = useState(searchParams.get("from") ?? BLANK_START);
  // A deep-linked `?from=` lands before the roles have loaded; copy its
  // permissions once they have, unless the author already picked one.
  const seeded = useRef(!isNew);
  useEffect(() => {
    if (seeded.current || !roles) return;
    seeded.current = true;
    const source = roles.find((entry) => entry.id === from);
    if (source)
      setEdits((current) => ({ ...current, permission: source.permission }));
    else setFrom(BLANK_START);
  }, [roles, from]);

  const [tried, setTried] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const nameInput = useRef<HTMLInputElement>(null);
  const renameRequested = useRef(false);

  const changed = (field: keyof Draft) =>
    JSON.stringify(draft[field]) !== JSON.stringify(saved[field]);
  const changes = isNew
    ? []
    : [
        ...(changed("name") ? ["Name"] : []),
        ...(changed("description") ? ["Description"] : []),
        ...(changed("permission") ? ["Permissions"] : []),
        ...(changed("labels") ? ["Labels"] : []),
      ];
  const granted = countGranted(draft.permission, allPermissionRows);
  const problem = !draft.name.trim()
    ? "Enter a name."
    : granted === 0
      ? "Grant at least one permission."
      : null;
  const saving = create.isPending || update.isPending;

  const labelsRef = useRef<ProfileLabelsRef>(null);
  const [labelsOpen, setLabelsOpen] = useState(false);

  const handleSave = () => {
    setTried(true);
    if (problem || saving) return;
    const labels = labelsRef.current?.saveUnsavedLabel() ?? draft.labels;
    const body = {
      name: draft.name.trim(),
      description: draft.description.trim() || undefined,
      permission: draft.permission,
      labels,
    } as archestraApiTypes.CreateRoleData["body"];
    if (!role) {
      create.mutate(body, {
        onSuccess: (created) =>
          router.push(created ? roleHref(created.id) : ROLES_HREF),
      });
      return;
    }
    if (changes.length === 0) return;
    update.mutate(
      {
        roleId: role.id,
        data: body as archestraApiTypes.UpdateRoleData["body"],
      },
      {
        onSuccess: () => {
          setEdits({});
          setTried(false);
        },
      },
    );
  };

  const description =
    role &&
    (role.description ||
      (builtIn ? roleDescriptions[role.role as PredefinedRoleName] : null));

  return (
    <>
      <PageBar
        back={{ label: "Roles", href: ROLES_HREF }}
        actions={
          role && (
            <Menu>
              <MenuTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  icon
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
                {!builtIn && (
                  <MenuItem
                    icon={<Pencil />}
                    reason={refusal}
                    onSelect={() => {
                      renameRequested.current = true;
                    }}
                  >
                    Rename
                  </MenuItem>
                )}
                <MenuItem
                  icon={<Copy />}
                  reason={
                    canCreate === false
                      ? "You don't have permission to create roles"
                      : null
                  }
                  onSelect={() =>
                    router.push(
                      `${ROLES_HREF}/new?from=${encodeURIComponent(role.id)}`,
                    )
                  }
                >
                  New role from this one
                </MenuItem>
                <MenuItem
                  icon={<Download />}
                  onSelect={() => downloadRoleAsJson(role)}
                >
                  Export as JSON
                </MenuItem>
                {!builtIn && (
                  <>
                    <MenuSeparator />
                    <MenuItem
                      destructive
                      icon={<Trash2 />}
                      reason={
                        lockedReason ??
                        (canDelete
                          ? null
                          : "You don't have permission to delete roles")
                      }
                      onSelect={() => setConfirmDelete(true)}
                    >
                      Delete
                    </MenuItem>
                  </>
                )}
              </MenuContent>
            </Menu>
          )
        }
      />
      <div className={cn(PAGE_COLUMN_CLASS, "pt-8")}>
        <UnsavedPageGuard changes={changes} onSave={handleSave} />
        <PageTitle
          title={
            editable ? (
              <TitleInput
                ref={nameInput}
                value={draft.name}
                onChange={(name) => patch({ name })}
                placeholder="Role name"
                invalid={tried && !draft.name.trim()}
              />
            ) : (
              <h1 className="truncate text-2xl leading-8 font-medium text-strong">
                {role?.name}
              </h1>
            )
          }
          error={tried && !draft.name.trim() ? "Enter a name." : null}
          chips={
            role && (
              <>
                {builtIn && <Chip>Built-in</Chip>}
                {!builtIn && (
                  <Chip>{`Created ${formatRelativeTimeFromNow(role.createdAt)}`}</Chip>
                )}
              </>
            )
          }
        />

        {role && refusal && (
          <div className="pt-8">
            <Notice tone="info" title="You can view this role">
              {refusal}
            </Notice>
          </div>
        )}

        <div className="pt-12 pb-16">
          <SectionStack>
            {editable ? (
              <Section title="Description">
                <Card>
                  <Textarea
                    aria-label="Description"
                    value={draft.description}
                    onChange={(event) =>
                      patch({ description: event.target.value })
                    }
                    placeholder="Who should hold this role"
                    rows={2}
                  />
                </Card>
              </Section>
            ) : (
              description && (
                <Section title="Description">
                  <Card className="text-sm">{description}</Card>
                </Section>
              )
            )}

            {isNew && (
              <Section title="Start from">
                <StartFrom
                  roles={roles ?? []}
                  value={from}
                  onChange={(value) => {
                    setFrom(value);
                    patch({
                      permission:
                        roles?.find((entry) => entry.id === value)
                          ?.permission ?? {},
                    });
                  }}
                />
              </Section>
            )}

            {role && (
              <Section title="Held by">
                <RoleHolders role={role} />
              </Section>
            )}

            <Section
              title="Permissions"
              aside={
                <span className="text-xs text-muted-foreground tabular-nums">
                  {`${granted} of ${allPermissionRows.length} ${editable ? "selected" : "granted"}`}
                </span>
              }
              error={
                tried && granted === 0
                  ? "Grant at least one permission."
                  : undefined
              }
            >
              <PermissionList
                permissions={draft.permission}
                grantable={grantable}
                onChange={
                  editable
                    ? (permission: Permissions) => patch({ permission })
                    : undefined
                }
              />
            </Section>

            {!builtIn && (
              <Section
                title="Labels"
                action={editable ? "Add label" : undefined}
                open={labelsOpen || draft.labels.length > 0}
                onOpen={() => setLabelsOpen(true)}
                summary="No labels."
              >
                <Card>
                  {editable ? (
                    <ProfileLabels
                      ref={labelsRef}
                      showLabel={false}
                      labels={draft.labels}
                      onLabelsChange={(labels) => patch({ labels })}
                    />
                  ) : (
                    <div className="flex flex-wrap gap-2">
                      {draft.labels.map((label) => (
                        <Chip key={label.key}>
                          {`${label.key}: ${label.value}`}
                        </Chip>
                      ))}
                    </div>
                  )}
                </Card>
              </Section>
            )}
          </SectionStack>
        </div>

        {isNew ? (
          <SaveBar
            create={{ label: "Create role", cancelHref: ROLES_HREF }}
            problem={tried ? problem : null}
            saving={saving}
            onSave={handleSave}
          />
        ) : (
          editable && (
            <SaveBar
              changes={changes}
              problem={tried ? problem : null}
              saving={saving}
              onDiscard={() => {
                setEdits({});
                setTried(false);
              }}
              onSave={handleSave}
            />
          )
        )}
      </div>

      {role && !builtIn && (
        <ConfirmDialog
          open={confirmDelete}
          onOpenChange={setConfirmDelete}
          title={`Delete ${role.name}?`}
          description="People holding it fall back to the default role."
          confirmLabel="Delete"
          pendingLabel="Deleting…"
          isPending={remove.isPending}
          onConfirm={() =>
            remove.mutate(role.id, {
              onSuccess: (deleted) => {
                if (deleted) router.push(ROLES_HREF);
              },
            })
          }
        />
      )}
    </>
  );
}

// === Internal helpers

type Draft = {
  name: string;
  description: string;
  permission: Permissions;
  labels: ProfileLabel[];
};
