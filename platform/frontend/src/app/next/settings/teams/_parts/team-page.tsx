"use client";

import {
  archestraApiSdk,
  type archestraApiTypes,
  DocsPage,
  getDocsUrl,
} from "@archestra/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { MoreHorizontal, Pencil, Trash2 } from "lucide-react";
import { type ComponentType, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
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
import { Select } from "@/components/kit/select";
import { Skeleton } from "@/components/kit/skeleton";
import { UnsavedPageGuard } from "@/components/kit/unsaved-page-guard";
import Link from "@/components/link";
import { ResourceAccessSection } from "@/components/resource-access-section";
import { RoleAssignmentBlockedNotice } from "@/components/role-assignment-blocked-notice";
import { KitRoleSelect } from "@/components/roles/kit-role-select";
import { useEnterpriseFeature } from "@/lib/config/config.query";
import { useIacManagedLockReason } from "@/lib/hooks/use-iac-managed-lock";
import { usePageTitle } from "@/lib/hooks/use-page-title";
import { useRouter, useSearchParams } from "@/lib/navigation";
import {
  parseRoleAssignmentBlocked,
  type RoleAssignmentBlockedError,
} from "@/lib/role-assignment-blocked";
import { useTeamAccess } from "@/lib/teams/team-access";
import {
  formatTeamPath,
  getTeamDescendantIds,
} from "@/lib/teams/team-hierarchy";
import { useTeams } from "@/lib/teams/team.query";
import { throwOnApiError } from "@/lib/utils/api";
import { formatRelativeTimeFromNow } from "@/lib/utils/date-time";
import { formatRoleName } from "@/lib/utils/role";
import { cn } from "@/lib/utils/tailwind";
import { TEAMS_HREF, type TeamTab, teamHref } from "./links";
import { MembersTab, type StagedMemberChanges } from "./members-tab";

type Team = archestraApiTypes.GetTeamResponses["200"];
type Tab = "overview" | TeamTab;

/**
 * One page for a team, the same while it is created and once it exists.
 * Its details are edited in place, its members on their own tab (staged
 * until Save), and its synced identity-provider groups on a third. One bar
 * at the bottom saves the details, members and permissions together.
 */
export function TeamPage({ team }: { team?: Team }) {
  const isNew = !team;
  const router = useRouter();
  const queryClient = useQueryClient();
  const tabParam = useSearchParams().get("tab");
  const tab: Tab =
    !isNew && (tabParam === "members" || tabParam === "team-sync")
      ? tabParam
      : "overview";
  usePageTitle(team?.name ?? "New team");

  const teamAccess = useTeamAccess();
  // A team managed as code changes only through that code.
  const lockedReason = useIacManagedLockReason(team?.labels);
  const canManage = isNew || (!!team && teamAccess.canManage(team.id));
  const editable = isNew || (canManage && !lockedReason);
  const canViewPermissions = !!team && teamAccess.canViewPermissions(team.id);
  const canDelete = !!team && teamAccess.canDelete(team.id) && !lockedReason;
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  const syncAvailable = useEnterpriseFeature("core");
  // SPDX-SnippetEnd
  const { data: organizationTeams = [] } = useTeams({
    includeRelations: false,
  });

  // ===== The draft: only what was changed, over what is saved =====
  const saved = savedDraft(team);
  const [edits, setEdits] = useState<Partial<Draft>>({});
  const draft: Draft = { ...saved, ...edits };
  const patch = (next: Partial<Draft>) => {
    if (editable) setEdits((current) => ({ ...current, ...next }));
  };
  const [members, setMembers] = useState<StagedMemberChanges>(new Map());
  const [permissionsDirty, setPermissionsDirty] = useState(false);
  const permissionsSave = useRef<(() => Promise<void>) | null>(null);
  const labelsRef = useRef<ProfileLabelsRef>(null);
  const [labelsOpen, setLabelsOpen] = useState(false);
  const [parentOpen, setParentOpen] = useState(false);
  // Bumped by Discard and Save, so the parts that keep their own edits
  // (access, labels) start over from what is saved.
  const [revision, setRevision] = useState(0);
  const [tried, setTried] = useState(false);
  const [saving, setSaving] = useState(false);
  const [blocked, setBlocked] = useState<RoleAssignmentBlockedError | null>(
    null,
  );
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const nameInput = useRef<HTMLInputElement>(null);
  const renameRequested = useRef(false);

  const changed = (field: keyof Draft) =>
    JSON.stringify(draft[field]) !== JSON.stringify(saved[field]);
  const detailsChanged = (
    ["name", "description", "roles", "parentId", "labels"] as const
  ).some(changed);
  const changes = isNew
    ? []
    : [
        ...(changed("name") ? ["Name"] : []),
        ...(changed("description") ? ["Description"] : []),
        ...(changed("roles") ? ["Inherited roles"] : []),
        ...(changed("parentId") ? ["Parent team"] : []),
        ...(permissionsDirty ? ["Permissions"] : []),
        ...(changed("labels") ? ["Labels"] : []),
        ...(members.size > 0 ? ["Members"] : []),
      ];
  const problem = draft.name.trim() ? null : "Enter a name.";

  const invalidate = (teamId?: string) => {
    void queryClient.invalidateQueries({ queryKey: ["auth"] });
    void queryClient.invalidateQueries({ queryKey: ["teams"] });
    if (teamId) {
      void queryClient.invalidateQueries({
        queryKey: ["teamMembers", teamId],
      });
      void queryClient.invalidateQueries({ queryKey: ["mcp-servers"] });
      void queryClient.invalidateQueries({ queryKey: ["tools"] });
    }
  };

  /** The details' request body: roles and parent only when they changed. */
  const detailsBody = () => {
    const labels = labelsRef.current?.saveUnsavedLabel() ?? draft.labels;
    return {
      name: draft.name.trim(),
      description: draft.description.trim() || undefined,
      // Inherited roles and the parent are checked against what the caller
      // may hand out, so an edit that leaves them alone doesn't send them.
      ...(isNew || changed("roles")
        ? { roles: draft.roles.split(",").filter(Boolean) }
        : {}),
      ...(isNew || changed("parentId") ? { parentId: draft.parentId } : {}),
      labels: labels.map(({ key, value }) => ({ key, value })),
    };
  };

  const handleCreate = async () => {
    setTried(true);
    if (problem || saving) return;
    setSaving(true);
    setBlocked(null);
    try {
      const { data, error } = await archestraApiSdk.createTeam({
        body: detailsBody(),
      });
      if (error) {
        const refusal = parseRoleAssignmentBlocked(error);
        if (refusal) setBlocked(refusal);
        else toast.error(error.error.message || "Couldn't create the team");
        return;
      }
      invalidate();
      toast.success("Team created");
      // Its members come next.
      if (data) router.push(teamHref(data.id, "members"));
    } finally {
      setSaving(false);
    }
  };

  const handleSave = async () => {
    setTried(true);
    if (!team || problem || saving || changes.length === 0) return;
    setSaving(true);
    setBlocked(null);
    try {
      if (detailsChanged) {
        const { error } = await archestraApiSdk.updateTeam({
          path: { id: team.id },
          body: detailsBody(),
        });
        if (error) {
          const refusal = parseRoleAssignmentBlocked(error);
          if (refusal) setBlocked(refusal);
          else toast.error(error.error.message || "Couldn't save the team");
          return;
        }
        setEdits({});
      }
      if (permissionsDirty && permissionsSave.current) {
        await permissionsSave.current();
        setPermissionsDirty(false);
      }
      // Members one at a time; failed changes stay staged for another Save.
      const failed: StagedMemberChanges = new Map();
      const errors: string[] = [];
      let memberRefusal: RoleAssignmentBlockedError | null = null;
      for (const [userId, change] of members) {
        const { error } =
          change.type === "add"
            ? await archestraApiSdk.addTeamMember({
                path: { id: team.id },
                body: { userId },
              })
            : await archestraApiSdk.removeTeamMember({
                path: { id: team.id, userId },
              });
        if (!error) continue;
        failed.set(userId, change);
        const refusal =
          change.type === "add" ? parseRoleAssignmentBlocked(error) : null;
        if (refusal) memberRefusal ??= refusal;
        else errors.push(error.error.message);
      }
      invalidate(members.size > 0 ? team.id : undefined);
      setMembers(failed);
      setRevision((current) => current + 1);
      if (memberRefusal) setBlocked(memberRefusal);
      if (errors.length > 0)
        toast.error(
          `Couldn't apply ${errors.length === 1 ? "1 member change" : `${errors.length} member changes`}: ${errors[0]}`,
        );
      if (failed.size === 0) {
        toast.success("Team saved");
        setTried(false);
      }
    } catch {
      // The request's own toast says what failed; the edits stay.
    } finally {
      setSaving(false);
    }
  };

  const discard = () => {
    setEdits({});
    setMembers(new Map());
    setRevision((current) => current + 1);
    setPermissionsDirty(false);
    setTried(false);
    setBlocked(null);
  };

  const refusal =
    lockedReason ??
    (canManage ? null : "You need edit access to this team to change it");
  const memberCount = useMemberTotal(team?.id);
  const tabs = team
    ? {
        "aria-label": team.name,
        value: tab,
        onValueChange: (value: string) =>
          router.replace(
            teamHref(
              team.id,
              value === "overview" ? undefined : (value as TeamTab),
            ),
          ),
        items: [
          { value: "overview", label: "Overview" },
          {
            value: "members",
            label: "Members",
            ...(memberCount !== undefined ? { count: memberCount } : {}),
          },
          { value: "team-sync", label: "Team sync" },
        ],
      }
    : undefined;

  const descendantIds = new Set(
    team ? getTeamDescendantIds(organizationTeams, team.id) : [],
  );
  const parentOptions = organizationTeams.filter(
    (candidate) =>
      candidate.id !== team?.id &&
      !descendantIds.has(candidate.id) &&
      teamAccess.canManage(candidate.id),
  );
  const savedParent = organizationTeams.find((t) => t.id === saved.parentId);
  // Moving an existing team is for people who manage every team.
  const canMove = editable && (isNew || teamAccess.canUpdateTeams);
  const parentName = (id: string | null) =>
    id ? formatTeamPath(organizationTeams, id) : null;

  return (
    <>
      <PageBar
        back={{ label: "Teams", href: TEAMS_HREF }}
        tabs={tabs}
        actions={
          team && (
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
                {tab === "overview" && (
                  <>
                    <MenuItem
                      icon={<Pencil />}
                      reason={refusal}
                      onSelect={() => {
                        renameRequested.current = true;
                      }}
                    >
                      Rename
                    </MenuItem>
                    <MenuSeparator />
                  </>
                )}
                <MenuItem
                  destructive
                  icon={<Trash2 />}
                  reason={
                    lockedReason ??
                    (canDelete
                      ? null
                      : "You need full access to this team to delete it")
                  }
                  onSelect={() => setConfirmDelete(true)}
                >
                  Delete
                </MenuItem>
              </MenuContent>
            </Menu>
          )
        }
      />
      <div className={cn(PAGE_COLUMN_CLASS, "pt-8")}>
        <UnsavedPageGuard
          changes={changes}
          onSave={() => void (isNew ? handleCreate() : handleSave())}
        />
        <PageTitle
          title={
            editable && tab === "overview" ? (
              <TitleInput
                ref={nameInput}
                value={draft.name}
                onChange={(name) => patch({ name })}
                placeholder="Team name"
                invalid={tried && !!problem}
              />
            ) : (
              <h1 className="truncate text-2xl leading-8 font-medium text-strong">
                {draft.name || team?.name}
              </h1>
            )
          }
          error={tried ? problem : null}
          chips={
            team && (
              <>
                {savedParent && (
                  <Chip>{`Under ${parentName(savedParent.id)}`}</Chip>
                )}
                {team.createdAt && (
                  <Chip>{`Created ${formatRelativeTimeFromNow(team.createdAt)}`}</Chip>
                )}
              </>
            )
          }
        />

        {team && refusal && tab !== "team-sync" && (
          <div className="pt-8">
            <Notice tone="info" title="You can view this team">
              {refusal}.
            </Notice>
          </div>
        )}

        {tab === "overview" && (
          <div className="pt-12 pb-16">
            <SectionStack>
              <Section title="Description">
                <Card>
                  <Textarea
                    aria-label="Description"
                    value={draft.description}
                    onChange={(event) =>
                      patch({ description: event.target.value })
                    }
                    readOnly={!editable}
                    placeholder="Who is on this team, and what it's for"
                    rows={2}
                  />
                </Card>
              </Section>

              <Section title="Inherited roles">
                <Card className="space-y-2">
                  <KitRoleSelect
                    aria-label="Inherited roles"
                    minSelected={0}
                    value={draft.roles}
                    disabled={!editable}
                    onValueChange={(roles) => {
                      patch({ roles });
                      setBlocked(null);
                    }}
                  />
                  <p className="text-xs text-muted-foreground">
                    Members of this team and the teams under it get these roles.
                    You can also give roles to{" "}
                    <Link href="/settings/users" className="text-link">
                      people
                    </Link>{" "}
                    directly.
                  </p>
                </Card>
              </Section>

              <Section
                title="Parent team"
                open={parentOpen || !!draft.parentId}
                action={canMove ? "Put under another team" : undefined}
                onOpen={() => setParentOpen(true)}
                summary="A top-level team."
              >
                <Card className="space-y-2">
                  <Select
                    aria-label="Parent team"
                    options={[
                      { value: NO_PARENT, label: "No parent team" },
                      ...parentOptions.map((candidate) => ({
                        value: candidate.id,
                        label: parentName(candidate.id) ?? candidate.name,
                      })),
                      // The saved parent stays nameable even when the
                      // reader can't pick it.
                      ...(savedParent &&
                      !parentOptions.some((t) => t.id === savedParent.id)
                        ? [
                            {
                              value: savedParent.id,
                              label:
                                parentName(savedParent.id) ?? savedParent.name,
                            },
                          ]
                        : []),
                    ]}
                    value={draft.parentId ?? NO_PARENT}
                    onValueChange={(value) => {
                      patch({ parentId: value === NO_PARENT ? null : value });
                      setBlocked(null);
                    }}
                    searchPlaceholder="Search teams"
                    disabled={!canMove}
                  />
                  <p className="text-xs text-muted-foreground">
                    Access shared with a team reaches the teams under it;
                    permissions on a team don't.{" "}
                    <a
                      href={getDocsUrl(
                        DocsPage.PlatformAccessControl,
                        "team-hierarchies",
                      )}
                      target="_blank"
                      rel="noreferrer"
                      className="text-link"
                    >
                      How inheritance works
                    </a>
                  </p>
                </Card>
              </Section>

              <RoleAssignmentBlockedNotice
                error={blocked}
                name={{
                  role: formatRoleName(draft.roles),
                  team:
                    blocked?.details.subjectType === "team" && members.size > 0
                      ? team?.name
                      : (parentName(draft.parentId) ?? undefined),
                }}
              />

              {/* SPDX-SnippetBegin
                  SPDX-SnippetCopyrightText: 2026 Archestra Inc.
                  SPDX-License-Identifier: LicenseRef-Archestra-Enterprise */}
              {team && canViewPermissions && (
                <ResourceAccessSection
                  key={`access-${revision}`}
                  resource="team"
                  id={team.id}
                  labels={team.labels}
                  registerSave={(save) => {
                    permissionsSave.current = save;
                  }}
                  onDirtyChange={setPermissionsDirty}
                  variant="kit"
                />
              )}
              {/* SPDX-SnippetEnd */}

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
                      key={`labels-${revision}`}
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
            </SectionStack>
          </div>
        )}

        {team && tab === "members" && (
          <div className="space-y-3 pt-12 pb-16">
            <MembersTab
              team={team}
              changes={members}
              readOnly={!editable}
              onChangesChange={(next) => {
                setMembers(next);
                setBlocked(null);
              }}
            />
            <RoleAssignmentBlockedNotice
              error={blocked}
              name={{ team: team.name, role: formatRoleName(draft.roles) }}
            />
          </div>
        )}

        {/* SPDX-SnippetBegin
            SPDX-SnippetCopyrightText: 2026 Archestra Inc.
            SPDX-License-Identifier: LicenseRef-Archestra-Enterprise */}
        {team && tab === "team-sync" && (
          <div className="pt-12 pb-16">
            {syncAvailable ? (
              <TeamSyncTab team={team} readOnly={!editable} />
            ) : (
              <Notice tone="info" title="Enterprise license required">
                Activate an Enterprise license to sync this team with groups
                from your identity provider.
              </Notice>
            )}
          </div>
        )}
        {/* SPDX-SnippetEnd */}

        {(isNew || tab !== "team-sync") &&
          (isNew ? (
            <SaveBar
              create={{ label: "Create team", cancelHref: TEAMS_HREF }}
              problem={tried ? problem : null}
              saving={saving}
              onSave={() => void handleCreate()}
            />
          ) : (
            <SaveBar
              changes={changes}
              problem={tried ? problem : null}
              saving={saving}
              onDiscard={discard}
              onSave={() => void handleSave()}
            />
          ))}
      </div>

      {team && (
        <ConfirmDialog
          open={confirmDelete}
          onOpenChange={setConfirmDelete}
          title={`Delete ${team.name}?`}
          description="Members stay in the organization; what was shared with the team stops reaching them through it."
          confirmLabel="Delete"
          pendingLabel="Deleting…"
          isPending={deleting}
          onConfirm={async () => {
            setDeleting(true);
            try {
              const { error } = await archestraApiSdk.deleteTeam({
                path: { id: team.id },
              });
              if (error) {
                toast.error(error.error.message || "Couldn't delete the team");
                return;
              }
              invalidate();
              void queryClient.invalidateQueries({ queryKey: ["tokens"] });
              toast.success("Team deleted");
              router.push(TEAMS_HREF);
            } finally {
              setDeleting(false);
            }
          }}
        />
      )}
    </>
  );
}

// === Internal helpers

type Draft = {
  name: string;
  description: string;
  /** Comma-separated, as roles are stored. */
  roles: string;
  parentId: string | null;
  labels: ProfileLabel[];
};

const NO_PARENT = "\u0000none";

function savedDraft(team: Team | undefined): Draft {
  return {
    name: team?.name ?? "",
    description: team?.description ?? "",
    roles: (team?.roles ?? []).join(","),
    parentId: team?.parentId ?? null,
    labels: team?.labels ?? [],
  };
}

/** The team's saved member count, for its tab. */
function useMemberTotal(teamId: string | undefined) {
  const { data } = useQuery({
    queryKey: ["teamMembers", teamId, "totals"],
    queryFn: async () => {
      if (!teamId) return 0;
      const { data, error } = await archestraApiSdk.getTeamMembersPage({
        path: { id: teamId },
        query: { limit: 1 },
      });
      throwOnApiError(error, { toastOnError: false });
      return data?.pagination.total ?? 0;
    },
    enabled: !!teamId,
  });
  return data;
}

type TeamSyncComponent = ComponentType<{
  open: boolean;
  team: Team;
  readOnly?: boolean;
}>;

// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
/** The identity-provider groups synced into the team, loaded on demand. */
function TeamSyncTab({ team, readOnly }: { team: Team; readOnly: boolean }) {
  const [Section, setSection] = useState<TeamSyncComponent | null>(null);
  useEffect(() => {
    let cancelled = false;
    // oxlint-disable-next-line no-restricted-imports -- dual-licensed, loaded only with the license
    void import("@/components/teams/team-sync-section.ee").then((module) => {
      if (!cancelled) setSection(() => module.TeamSyncSection);
    });
    return () => {
      cancelled = true;
    };
  }, []);
  if (!Section) return <Skeleton className="h-40 w-full" />;
  return <Section open team={team} readOnly={readOnly} />;
}
// SPDX-SnippetEnd
