// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
"use client";

import { type PredefinedRoleName, roleDescriptions } from "@archestra/shared";
import {
  Copy,
  Download,
  FileX,
  MoreHorizontal,
  Pencil,
  Trash2,
} from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import {
  useSetSettingsAction,
  useSetSettingsPageHeader,
} from "@/app/settings/layout";
import Link from "@/components/link";
import { PageBackLink } from "@/components/page-back-link";
import { QueryLoadError } from "@/components/query-load-error";
import { RoleTypeIcon } from "@/components/role-type-icon";
import {
  SettingsSection,
  SettingsSectionGroup,
} from "@/components/settings-section";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { PermissionButton } from "@/components/ui/permission-button";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useRouter } from "@/lib/navigation";
import { useRole } from "@/lib/role.query";
import { PermissionList } from "./permission-list.ee";
import { RoleDeleteDialog } from "./role-delete-dialog.ee";
import { downloadRoleAsJson } from "./role-export";
import { ROLE_PERMISSIONS_INTRO } from "./role-form.ee";
import { RoleUsage } from "./role-usage.ee";

/**
 * A role, read-only: its permissions, and who holds it. Editing is a page of
 * its own; a built-in role has none, so its Edit is disabled and the way to
 * change it is a new role started from it.
 */
export function RoleDetailPage({ roleId }: { roleId: string }) {
  const router = useRouter();
  const setPageHeader = useSetSettingsPageHeader();
  const setActionButton = useSetSettingsAction();
  const {
    data: role,
    isPending,
    isLoadingError,
    error,
    refetch,
  } = useRole(roleId, { withUsage: true });
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [isLeavingAfterDelete, setIsLeavingAfterDelete] = useState(false);
  const heldRoleRef = useRef<typeof role>(null);
  if (heldRoleRef.current && heldRoleRef.current.id !== roleId) {
    heldRoleRef.current = null;
  }
  if (role) heldRoleRef.current = role;
  const displayedRole = isLeavingAfterDelete
    ? (role ?? heldRoleRef.current)
    : role;
  const { data: canCreate } = useHasPermissions({ ac: ["create"] });
  const { data: canDelete } = useHasPermissions({ ac: ["delete"] });
  const href = `/settings/roles/${roleId}`;

  useLayoutEffect(() => {
    setPageHeader({
      title: displayedRole ? (
        <span className="block min-w-0 truncate">{displayedRole.name}</span>
      ) : (
        "Role"
      ),
      documentTitle: displayedRole?.name ?? "Role",
      description: displayedRole
        ? displayedRole.description ||
          roleDescriptions[displayedRole.name as PredefinedRoleName]
        : undefined,
      icon: displayedRole ? (
        <RoleTypeIcon predefined={displayedRole.predefined} withTooltip />
      ) : undefined,
      backLink: (
        <PageBackLink href="/settings/roles">Back to roles</PageBackLink>
      ),
    });
    return () => setPageHeader(null);
  }, [setPageHeader, displayedRole, roleId]);

  useLayoutEffect(() => {
    if (!displayedRole) {
      setActionButton(null);
      return;
    }
    setActionButton(
      <div className="flex shrink-0 items-center gap-2">
        {displayedRole.predefined ? (
          <Tooltip>
            <TooltipTrigger asChild>
              <span>
                <Button size="sm" disabled>
                  <Pencil className="size-4" />
                  <span className="max-sm:sr-only">Edit</span>
                </Button>
              </span>
            </TooltipTrigger>
            <TooltipContent>
              Built-in roles can&apos;t be changed. Start a new role from this
              one instead.
            </TooltipContent>
          </Tooltip>
        ) : (
          <PermissionButton
            permissions={{ ac: ["update"] }}
            size="sm"
            onClick={() => router.push(`${href}/edit`)}
          >
            <Pencil className="size-4" />
            <span className="max-sm:sr-only">Edit</span>
          </PermissionButton>
        )}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="outline" size="icon-sm">
              <MoreHorizontal className="size-4" />
              <span className="sr-only">More actions</span>
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {canCreate && (
              <DropdownMenuItem asChild>
                <Link href={`/settings/roles/new?from=${displayedRole.id}`}>
                  <Copy className="size-4" />
                  New role from this one
                </Link>
              </DropdownMenuItem>
            )}
            <DropdownMenuItem onClick={() => downloadRoleAsJson(displayedRole)}>
              <Download className="size-4" />
              Export as JSON
            </DropdownMenuItem>
            {!displayedRole.predefined && canDelete && (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  variant="destructive"
                  onClick={() => setDeleteOpen(true)}
                >
                  <Trash2 className="size-4" />
                  Delete role
                </DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>,
    );
    return () => setActionButton(null);
  }, [setActionButton, displayedRole, router, href, canCreate, canDelete]);

  if (isLoadingError) {
    return (
      <QueryLoadError
        title="Couldn't load the role"
        error={error}
        onRetry={() => refetch()}
      />
    );
  }
  if (isPending && !displayedRole) {
    return <Skeleton className="h-64 w-full" />;
  }
  if (!displayedRole) {
    return (
      <Empty className="border">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <FileX />
          </EmptyMedia>
          <EmptyTitle>Role not found</EmptyTitle>
          <EmptyDescription>
            This role doesn&apos;t exist, or was deleted.
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  }
  return (
    <>
      <SettingsSectionGroup>
        <SettingsSection
          title="Usage"
          description="Who holds this role. Assign it from a user's row in Users, a team's inherited roles, or a service account."
        >
          <RoleUsage role={displayedRole} />
        </SettingsSection>
        <SettingsSection
          title="Permissions"
          description={ROLE_PERMISSIONS_INTRO}
          stickyLabel
        >
          <PermissionList permissions={displayedRole.permission} />
        </SettingsSection>
      </SettingsSectionGroup>
      {/* The Usage section above lists the holders, so no link to them. */}
      <RoleDeleteDialog
        role={deleteOpen ? displayedRole : null}
        onOpenChange={setDeleteOpen}
        onDeleted={() => {
          setIsLeavingAfterDelete(true);
          router.push("/settings/roles");
        }}
      />
    </>
  );
}
