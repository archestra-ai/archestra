"use client";

import {
  ADMIN_ROLE_NAME,
  archestraApiSdk,
  type archestraApiTypes,
  DocsPage,
  getDocsUrl,
  getResourceNameFieldProblem,
  MEMBER_ROLE_NAME,
  RESOURCE_NAME_RULES,
} from "@archestra/shared";
import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import type { ColumnDef } from "@tanstack/react-table";
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  Check,
  Search,
  Trash2,
  UserPlus,
  Users,
  X,
} from "lucide-react";
import {
  type ComponentType,
  type Ref,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";
import { AdvancedLabelsSection } from "@/components/advanced-labels-section";
import { AdvancedSection } from "@/components/advanced-section";
import type { ProfileLabel, ProfileLabelsRef } from "@/components/agent-labels";
import { ExternalDocsLink } from "@/components/external-docs-link";
import Link from "@/components/link";
import { RoleAssignmentBlockedNotice } from "@/components/role-assignment-blocked-notice";
import { StandardFormDialog } from "@/components/standard-dialog";
import { TableRowActions } from "@/components/table-row-actions";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { DataTable } from "@/components/ui/data-table";
import { FieldDescription } from "@/components/ui/field-description";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { RoleSelect } from "@/components/ui/role-select";
import { SearchableSelect } from "@/components/ui/searchable-select";
import { TablePagination } from "@/components/ui/table-pagination";
import { Textarea } from "@/components/ui/textarea";
import { UnstyledButton } from "@/components/ui/unstyled-button";
import { DialogCancelButton } from "@/components/unsaved-changes-guard";
import { hasUnsavedChanges } from "@/components/unsaved-changes-guard-utils";
import {
  UserSearchableMultiSelect,
  type UserSelectOption,
} from "@/components/user-searchable-multi-select";
import { useHasPermissions, useSession } from "@/lib/auth/auth.query";
import { useEnterpriseFeature } from "@/lib/config/config.query";
import { useDebouncedValue } from "@/lib/hooks/use-debounced-value";
import { useSubmitLock } from "@/lib/hooks/use-submit-lock";
import { useMemberSearch } from "@/lib/member.query";
import {
  parseRoleAssignmentBlocked,
  RoleAssignmentBlockedError,
} from "@/lib/role-assignment-blocked";
import {
  formatTeamPath,
  getTeamDescendantIds,
} from "@/lib/teams/team-hierarchy";
import { useTeams } from "@/lib/teams/team.query";
import { throwOnApiError } from "@/lib/utils/api";
import { formatRoleName } from "@/lib/utils/role";
import { cn } from "@/lib/utils/tailwind";
import { EnterpriseLicenseRequired } from "../enterprise-license-required";
import { TeamMemberRoleSelect } from "./team-member-role-select";

type Team = archestraApiTypes.GetTeamResponses["200"];
type TeamListItem = archestraApiTypes.GetTeamsResponses["200"]["data"][number];
type TeamDialogSection = "team" | "members" | "team-sync";
type TeamMemberRole = typeof ADMIN_ROLE_NAME | typeof MEMBER_ROLE_NAME;

const MEMBERS_PAGE_SIZE = 20;

/**
 * Member edits staged in the dialog, keyed by userId. Nothing is sent to the
 * server until Save — the members list renders the server state with these
 * changes applied on top.
 */
type StagedMemberChange =
  | { type: "add"; role: TeamMemberRole; name?: string; email?: string }
  // `role` is set when the removed member is an admin, for the admin count.
  | { type: "remove"; role?: TeamMemberRole }
  | { type: "role"; role: TeamMemberRole };
type StagedMemberChanges = Map<string, StagedMemberChange>;
type StagedTeamSyncGroup = NonNullable<
  archestraApiTypes.AddTeamExternalGroupData["body"]
> & {
  stagedId: string;
};
type TeamSyncDraftHandle = {
  flushDraft: () => StagedTeamSyncGroup | null;
};
type TeamSyncSectionComponent = ComponentType<{
  open: boolean;
  team: Team | null;
  teamName?: string;
  readOnly?: boolean;
  stagedGroups?: StagedTeamSyncGroup[];
  onStagedGroupsChange?: (groups: StagedTeamSyncGroup[]) => void;
  draftRef?: Ref<TeamSyncDraftHandle>;
}>;

type TeamManagementDialogProps =
  | {
      mode: "create";
      open: boolean;
      onOpenChange: (open: boolean) => void;
    }
  | {
      mode?: "edit";
      open: boolean;
      onOpenChange: (open: boolean) => void;
      team: Team;
      /**
       * View-only access for callers who can read identity-provider
       * configuration but not manage the team: only the Team Sync section is
       * shown, without its mutation controls.
       */
      readOnly?: boolean;
    };

interface TeamWizardStep {
  id: TeamDialogSection;
  label: string;
  disabled: boolean;
  invalid?: boolean;
  status?: string;
}

export function TeamManagementDialog(props: TeamManagementDialogProps) {
  const { open, onOpenChange } = props;
  const mode = props.mode ?? "edit";
  const [createdTeam, setCreatedTeam] = useState<Team | null>(null);
  const editTeam = "team" in props ? props.team : null;
  const readOnly = "readOnly" in props && props.readOnly;
  const team = editTeam ?? createdTeam;
  const queryClient = useQueryClient();
  const [activeSection, setActiveSection] = useState<TeamDialogSection>("team");
  const [name, setName] = useState(team?.name ?? "");
  const [roles, setRoles] = useState((team?.roles ?? []).join(","));
  const [description, setDescription] = useState(team?.description ?? "");
  const [parentId, setParentId] = useState<string | null>(
    team?.parentId ?? null,
  );
  const [labels, setLabels] = useState<ProfileLabel[]>(team?.labels ?? []);
  // What stops the name from being saved, shown under the field.
  const [nameError, setNameError] = useState<string | null>(null);
  // A refused role, parent team, or member add, shown under the section.
  const [assignmentBlocked, setAssignmentBlocked] =
    useState<RoleAssignmentBlockedError | null>(null);
  const [memberChanges, setMemberChanges] = useState<StagedMemberChanges>(
    new Map(),
  );
  const [stagedSyncGroups, setStagedSyncGroups] = useState<
    StagedTeamSyncGroup[]
  >([]);
  const labelsRef = useRef<ProfileLabelsRef>(null);
  const syncDraftRef = useRef<TeamSyncDraftHandle>(null);
  const nameInputRef = useRef<HTMLInputElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const stepContentRef = useRef<HTMLDivElement>(null);
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  const syncAvailable = useEnterpriseFeature("core");
  const TeamSyncSection = useTeamSyncSection(syncAvailable);
  // SPDX-SnippetEnd

  const { data: canUpdateTeams = false } = useHasPermissions({
    team: ["update"],
  });
  const { data: organizationTeams = [] } = useTeams({
    includeRelations: false,
    enabled: open && (mode === "create" || canUpdateTeams),
  });

  const wizardSteps = useMemo<TeamWizardStep[]>(
    () => [
      {
        id: "team",
        label: "Team",
        disabled: Boolean(readOnly),
        invalid: Boolean(nameError),
        status: nameError ? "1 field to fix" : undefined,
      },
      {
        id: "members",
        label: "Members",
        disabled: Boolean(readOnly),
      },
      {
        id: "team-sync",
        label: "Team Sync",
        disabled: !syncAvailable,
        invalid: Boolean(team) && stagedSyncGroups.length > 0,
        status: !syncAvailable
          ? "Enterprise license required"
          : Boolean(team) && stagedSyncGroups.length > 0
            ? `${stagedSyncGroups.length} failed`
            : stagedSyncGroups.length > 0
              ? `${stagedSyncGroups.length} staged`
              : undefined,
      },
    ],
    [nameError, readOnly, stagedSyncGroups.length, syncAvailable, team],
  );
  const activeStepIndex = wizardSteps.findIndex(
    (step) => step.id === activeSection,
  );
  const prevStep =
    wizardSteps.slice(0, activeStepIndex).findLast((step) => !step.disabled) ??
    null;
  const nextStep =
    wizardSteps.slice(activeStepIndex + 1).find((step) => !step.disabled) ??
    null;

  const title =
    mode === "create" && !team
      ? "Create team"
      : readOnly
        ? "Team Sync"
        : "Edit team";
  const descriptionText = readOnly
    ? "View identity provider groups synced to this team."
    : mode === "create" && !team
      ? "Set up team details, then add members and configure Team Sync."
      : "Manage team details, members, and Team Sync.";
  const canEditDetails = mode === "create" || canUpdateTeams;

  const goToSection = (next: TeamDialogSection) => {
    if (activeSection === "team" && next !== "team" && canEditDetails) {
      const flushed = labelsRef.current?.saveUnsavedLabel();
      if (flushed) setLabels(flushed);
    }
    if (activeSection === "team-sync" && next !== "team-sync" && !team) {
      syncDraftRef.current?.flushDraft();
    }
    setActiveSection(next);
    if (bodyRef.current) bodyRef.current.scrollTop = 0;
  };

  useEffect(() => {
    if (!open) return;
    setActiveSection(readOnly ? "team-sync" : "team");
    setMemberChanges(new Map());
    setStagedSyncGroups([]);
    setAssignmentBlocked(null);
    setNameError(null);
    if (mode === "create") {
      setCreatedTeam(null);
      setName("");
      setDescription("");
      setRoles("");
      setParentId(null);
      setLabels([]);
      return;
    }

    setName(editTeam?.name ?? "");
    setDescription(editTeam?.description ?? "");
    setRoles((editTeam?.roles ?? []).join(","));
    setParentId(editTeam?.parentId ?? null);
    setLabels(editTeam?.labels ?? []);
  }, [editTeam, mode, open, readOnly]);

  useEffect(() => {
    const canShowActiveSection =
      (activeSection === "team" && !readOnly) ||
      (activeSection === "members" && !readOnly) ||
      (activeSection === "team-sync" && syncAvailable);

    if (!canShowActiveSection) {
      setActiveSection(readOnly ? "team-sync" : "team");
    }
  }, [activeSection, readOnly, syncAvailable]);

  const previousSectionRef = useRef(activeSection);
  useEffect(() => {
    if (!open) {
      previousSectionRef.current = activeSection;
      return;
    }
    if (previousSectionRef.current === activeSection) return;
    previousSectionRef.current = activeSection;
    if (bodyRef.current) bodyRef.current.scrollTop = 0;
    if (nameError) return;
    const heading = stepContentRef.current?.querySelector<HTMLElement>(
      ":scope > div:not([hidden]) h2, :scope > div:not([hidden]) h3",
    );
    if (heading) {
      heading.tabIndex = -1;
      heading.classList.add("outline-none");
      heading.focus({ preventScroll: true });
    }
  }, [activeSection, nameError, open]);

  const detailsDirty =
    canEditDetails &&
    hasUnsavedChanges(
      teamDetailsSnapshot({
        name: team?.name ?? "",
        description: team?.description ?? "",
        roles: (team?.roles ?? []).join(","),
        parentId: team?.parentId ?? null,
        labels: team?.labels ?? [],
      }),
      teamDetailsSnapshot({ name, description, roles, parentId, labels }),
    );

  // What closing the dialog now would lose: edited details, staged member
  // changes, or staged Team Sync links. The shell asks before Esc, an outside
  // click, the X or Cancel drops them.
  const isDirty =
    !readOnly &&
    (memberChanges.size > 0 || stagedSyncGroups.length > 0 || detailsDirty);

  const saveTeam = useMutation({
    mutationFn: async () => {
      const flushedSyncDraft = !team
        ? (syncDraftRef.current?.flushDraft() ?? null)
        : null;
      const syncGroupsToSave = flushedSyncDraft
        ? [...stagedSyncGroups, flushedSyncDraft]
        : stagedSyncGroups;

      const justCreated = mode === "create" && !team;
      let savedTeam = team;
      // Team details are only editable with org-level team management; a
      // team admin can still open the dialog to manage members, so skip the
      // details update they aren't allowed to make.
      if (
        canEditDetails &&
        (!team || detailsDirty || activeSection === "team")
      ) {
        // Flush any label typed into the picker but not yet committed.
        const finalLabels = labelsRef.current?.saveUnsavedLabel() ?? labels;
        const body = {
          name: name.trim(),
          description: description.trim() || undefined,
          roles: roles.split(",").filter(Boolean),
          parentId,
          labels: finalLabels.map(({ key, value }) => ({ key, value })),
        };
        const { data, error, response } = !team
          ? await archestraApiSdk.createTeam({ body })
          : await archestraApiSdk.updateTeam({
              path: { id: team.id },
              body,
            });
        if (error)
          throw (
            parseRoleAssignmentBlocked(error) ??
            (response?.status === TEAM_NAME_TAKEN_STATUS
              ? new TeamNameError(error.error.message)
              : new Error(error.error.message))
          );
        savedTeam = data as Team;
      }

      // Apply staged member changes — additions first so a newly added admin
      // lands before an existing admin is demoted or removed. Failed changes
      // stay staged so Save can be retried.
      const failedChanges: StagedMemberChanges = new Map();
      const memberErrors: string[] = [];
      let memberBlocked: RoleAssignmentBlockedError | null = null;
      if (savedTeam) {
        const orderedChanges = [...memberChanges.entries()].sort(
          ([, a], [, b]) =>
            memberChangeOrder(a.type) - memberChangeOrder(b.type),
        );
        for (const [userId, change] of orderedChanges) {
          try {
            if (change.type === "add") {
              if (justCreated && savedTeam.createdBy === userId) {
                if (change.role !== ADMIN_ROLE_NAME) {
                  const { error } = await archestraApiSdk.updateTeamMember({
                    path: { id: savedTeam.id, userId },
                    body: { role: change.role },
                  });
                  if (error) throw new Error(error.error.message);
                }
              } else {
                const { error } = await archestraApiSdk.addTeamMember({
                  path: { id: savedTeam.id },
                  body: { userId, role: change.role },
                });
                if (error)
                  throw (
                    parseRoleAssignmentBlocked(error) ??
                    new Error(error.error.message)
                  );
              }
            } else if (change.type === "remove") {
              const { error } = await archestraApiSdk.removeTeamMember({
                path: { id: savedTeam.id, userId },
              });
              if (error) throw new Error(error.error.message);
            } else {
              const { error } = await archestraApiSdk.updateTeamMember({
                path: { id: savedTeam.id, userId },
                body: { role: change.role },
              });
              if (error) throw new Error(error.error.message);
            }
          } catch (err) {
            failedChanges.set(userId, change);
            // Every refused add names the same team items: one notice
            // explains them all.
            if (err instanceof RoleAssignmentBlockedError)
              memberBlocked ??= err;
            else
              memberErrors.push(err instanceof Error ? err.message : `${err}`);
          }
        }
      }

      // Apply staged Team Sync group links on newly created teams.
      const failedSyncGroups: StagedTeamSyncGroup[] = [];
      const syncErrors: string[] = [];
      if (savedTeam && syncGroupsToSave.length > 0) {
        for (const group of syncGroupsToSave) {
          try {
            const { error } = await archestraApiSdk.addTeamExternalGroup({
              path: { id: savedTeam.id },
              body: {
                identityProviderId: group.identityProviderId,
                groupIdentifier: group.groupIdentifier,
                role: group.role,
              },
            });
            if (error) throw new Error(error.error.message);
          } catch (err) {
            failedSyncGroups.push(group);
            syncErrors.push(err instanceof Error ? err.message : `${err}`);
          }
        }
      }

      return {
        savedTeam,
        justCreated: justCreated && Boolean(savedTeam),
        failedChanges,
        memberErrors,
        memberBlocked,
        hadMemberChanges: memberChanges.size > 0,
        failedSyncGroups,
        syncErrors,
        hadSyncChanges: syncGroupsToSave.length > 0,
      };
    },
    onMutate: () => setAssignmentBlocked(null),
    onSuccess: ({
      savedTeam,
      justCreated,
      failedChanges,
      memberErrors,
      memberBlocked,
      hadMemberChanges,
      failedSyncGroups,
      syncErrors,
      hadSyncChanges,
    }) => {
      queryClient.invalidateQueries({ queryKey: ["auth"] });
      queryClient.invalidateQueries({ queryKey: ["teams"] });
      if (hadMemberChanges && savedTeam) {
        queryClient.invalidateQueries({
          queryKey: ["teamMembers", savedTeam.id],
        });
        queryClient.invalidateQueries({ queryKey: ["mcp-servers"] });
        queryClient.invalidateQueries({ queryKey: ["tools"] });
      }
      if (hadSyncChanges && savedTeam) {
        queryClient.invalidateQueries({
          queryKey: ["teamExternalGroups", savedTeam.id],
        });
      }
      setMemberChanges(failedChanges);
      setStagedSyncGroups(failedSyncGroups);

      const hasPostSaveFailure =
        Boolean(memberBlocked) ||
        memberErrors.length > 0 ||
        syncErrors.length > 0;

      if (justCreated && savedTeam && hasPostSaveFailure) {
        setCreatedTeam(savedTeam);
        setName(savedTeam.name);
        setDescription(savedTeam.description ?? "");
        setRoles((savedTeam.roles ?? []).join(","));
        setParentId(savedTeam.parentId ?? null);
        if (savedTeam.labels) setLabels(savedTeam.labels);
        setActiveSection(
          memberBlocked || memberErrors.length > 0 ? "members" : "team-sync",
        );
      }
      if (memberBlocked) {
        setAssignmentBlocked(memberBlocked);
        return;
      }
      if (memberErrors.length > 0) {
        toast.error(
          `Failed to apply ${memberErrors.length} member change${
            memberErrors.length === 1 ? "" : "s"
          }: ${memberErrors[0]}`,
        );
        // Keep the dialog open so the remaining staged changes can be retried.
        return;
      }
      if (syncErrors.length > 0) {
        toast.error(
          `Failed to link ${syncErrors.length} group${
            syncErrors.length === 1 ? "" : "s"
          }: ${syncErrors[0]}`,
        );
        return;
      }
      toast.success(justCreated ? "Team created" : "Team updated");
      onOpenChange(false);
    },
    onError: (error: Error) => {
      if (error instanceof RoleAssignmentBlockedError) {
        setAssignmentBlocked(error);
        return;
      }
      // A name the server refuses belongs under the name field, like one
      // the form refuses.
      if (error instanceof TeamNameError) {
        showNameError(error.message);
        return;
      }
      toast.error(
        error.message ||
          (mode === "create"
            ? "Failed to create team"
            : "Failed to update team"),
      );
    },
  });

  const submitOnce = useSubmitLock(saveTeam.isPending);

  const showNameError = (message: string) => {
    setNameError(message);
    setActiveSection("team");
    nameInputRef.current?.focus();
  };
  // The name field mounts with the Team section, so an error raised from
  // another section takes focus once the field is there.
  useEffect(() => {
    if (nameError) nameInputRef.current?.focus();
  }, [nameError]);

  const handleSubmit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    // A new name must be valid in every section: another section saves only
    // its own changes, but the dialog would close on "Team updated" and drop
    // a name that cannot be saved without a word. The name the team already
    // has is left alone, as the API leaves it, so a team saved before the
    // name rule (with a blank name) keeps its details and members editable.
    if (canEditDetails) {
      const problem = getResourceNameFieldProblem(name, {
        ...RESOURCE_NAME_RULES.team,
        storedName: team?.name,
        rows: organizationTeams,
        editingId: team?.id,
      });
      if (problem) {
        showNameError(problem);
        return;
      }
    }
    // A double click must not create the team twice. The mutation reports
    // its own outcome (onSuccess, onError), so nothing is left to catch here.
    submitOnce(() => saveTeam.mutateAsync().catch(() => undefined));
  };

  const isCreating = mode === "create" && !team;
  // A section with nothing of its own to save has one way out, not two.
  const sectionHasSave =
    !readOnly &&
    (isCreating ||
      (activeSection === "team" && canEditDetails) ||
      memberChanges.size > 0 ||
      stagedSyncGroups.length > 0 ||
      detailsDirty);

  return (
    <StandardFormDialog
      open={open}
      onOpenChange={onOpenChange}
      isDirty={isDirty}
      title={title}
      description={descriptionText}
      onSubmit={handleSubmit}
      className="h-[min(36rem,85dvh)] max-w-3xl"
      bodyRef={bodyRef}
      initialFocusRef={readOnly ? undefined : nameInputRef}
      beforeBody={
        <div className="shrink-0 border-b px-4 py-3">
          <TeamWizardStepper
            steps={wizardSteps}
            activeStep={activeSection}
            allUnlocked={!readOnly}
            onSelect={goToSection}
          />
        </div>
      }
      footer={
        <>
          {prevStep ? (
            <Button
              key="back"
              type="button"
              variant="ghost"
              className="mr-auto"
              onClick={() => goToSection(prevStep.id)}
            >
              <ArrowLeft />
              <span>Back</span>
            </Button>
          ) : null}
          {sectionHasSave ? (
            <>
              <DialogCancelButton key="cancel" variant="outline" />
              {nextStep ? (
                <Button
                  key="next-secondary"
                  type="button"
                  variant="outline"
                  onClick={() => goToSection(nextStep.id)}
                >
                  <span>Next</span>
                  <ArrowRight />
                </Button>
              ) : null}
              <Button key="submit" type="submit" disabled={saveTeam.isPending}>
                <span>
                  {saveTeam.isPending
                    ? isCreating
                      ? "Creating..."
                      : "Saving..."
                    : isCreating
                      ? "Create team"
                      : "Save changes"}
                </span>
              </Button>
            </>
          ) : nextStep ? (
            <>
              <DialogCancelButton key="close-secondary" variant="outline">
                <span>Close</span>
              </DialogCancelButton>
              <Button
                key="next-primary"
                type="button"
                onClick={() => goToSection(nextStep.id)}
              >
                <span>Next</span>
                <ArrowRight />
              </Button>
            </>
          ) : (
            // Asks first when another section holds unsaved edits.
            <DialogCancelButton key="close-primary" variant="default">
              <span>Close</span>
            </DialogCancelButton>
          )}
        </>
      }
    >
      <div ref={stepContentRef} className="space-y-4">
        {!readOnly && (
          <div
            hidden={activeSection !== "team"}
            inert={activeSection !== "team"}
          >
            <TeamSection
              team={team}
              name={name}
              description={description}
              roles={roles}
              onRolesChange={(value) => {
                setRoles(value);
                setAssignmentBlocked(null);
              }}
              parentId={parentId}
              organizationTeams={organizationTeams}
              canManageAllTeams={canUpdateTeams}
              labels={labels}
              labelsRef={labelsRef}
              nameError={nameError}
              nameInputRef={nameInputRef}
              onNameChange={(value) => {
                setName(value);
                setNameError(null);
              }}
              onDescriptionChange={setDescription}
              onParentIdChange={(value) => {
                setParentId(value);
                setAssignmentBlocked(null);
              }}
              onLabelsChange={setLabels}
              readOnlyDetails={!canEditDetails}
            />
          </div>
        )}
        {!readOnly && (
          <div
            hidden={activeSection !== "members"}
            inert={activeSection !== "members"}
          >
            <MembersSection
              open={open}
              team={team}
              changes={memberChanges}
              onChangesChange={(changes) => {
                setMemberChanges(changes);
                setAssignmentBlocked(null);
              }}
              onGoToTeamSync={
                syncAvailable ? () => goToSection("team-sync") : undefined
              }
            />
          </div>
        )}
        {(activeSection === "team" || activeSection === "members") && (
          <RoleAssignmentBlockedNotice
            error={assignmentBlocked}
            name={{
              role: formatRoleName(roles),
              team:
                activeSection === "members"
                  ? (team?.name ?? (name.trim() || undefined))
                  : organizationTeams.find(
                      (candidate) => candidate.id === parentId,
                    )?.name,
            }}
          />
        )}

        {(syncAvailable || (Boolean(team) && readOnly)) && (
          <div
            hidden={activeSection !== "team-sync"}
            inert={activeSection !== "team-sync"}
          >
            <TeamSyncSection
              open={open}
              team={team}
              teamName={name}
              readOnly={readOnly}
              stagedGroups={stagedSyncGroups}
              onStagedGroupsChange={setStagedSyncGroups}
              draftRef={syncDraftRef}
            />
          </div>
        )}
      </div>
    </StandardFormDialog>
  );
}

function TeamWizardStepper({
  steps,
  activeStep,
  allUnlocked,
  onSelect,
}: {
  steps: ReadonlyArray<TeamWizardStep>;
  activeStep: TeamDialogSection;
  allUnlocked: boolean;
  onSelect: (step: TeamDialogSection) => void;
}) {
  const activeIndex = steps.findIndex((step) => step.id === activeStep);

  return (
    <nav aria-label="Progress">
      <ol
        className="grid gap-2"
        style={{
          gridTemplateColumns: `repeat(${steps.length}, minmax(0, 1fr))`,
        }}
      >
        {steps.map((step, index) => {
          const isActive = index === activeIndex;
          const isComplete =
            !step.disabled && !step.invalid && index < activeIndex;
          const isReachable = !step.disabled && (allUnlocked || isComplete);

          return (
            <li key={step.id} className="min-w-0">
              <UnstyledButton
                type="button"
                disabled={step.disabled}
                aria-current={isActive ? "step" : undefined}
                aria-description={step.status}
                onClick={() => onSelect(step.id)}
                className="group block w-full min-w-0 space-y-1.5 rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60"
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
                      : "text-muted-foreground",
                    !step.disabled &&
                      !isActive &&
                      "group-hover:text-foreground",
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

function TeamSection(props: {
  team: Team | null;
  name: string;
  description: string;
  roles: string;
  onRolesChange: (roles: string) => void;
  parentId: string | null;
  organizationTeams: TeamListItem[];
  canManageAllTeams: boolean;
  labels: ProfileLabel[];
  labelsRef: React.Ref<ProfileLabelsRef>;
  nameError: string | null;
  nameInputRef: React.Ref<HTMLInputElement>;
  onNameChange: (value: string) => void;
  onDescriptionChange: (value: string) => void;
  onParentIdChange: (value: string | null) => void;
  onLabelsChange: (labels: ProfileLabel[]) => void;
  readOnlyDetails: boolean;
}) {
  const descendantIds = new Set(
    props.team
      ? getTeamDescendantIds(props.organizationTeams, props.team.id)
      : [],
  );
  const parentOptions = props.organizationTeams.filter(
    (candidate) =>
      candidate.id !== props.team?.id &&
      !descendantIds.has(candidate.id) &&
      (props.canManageAllTeams || candidate.myRole === ADMIN_ROLE_NAME),
  );

  const isUnnamed =
    !!props.team &&
    !props.readOnlyDetails &&
    !props.team.name.trim() &&
    !props.name.trim();

  return (
    <div className="space-y-6">
      <h3 className="sr-only">Team details</h3>
      <div className="grid gap-4">
        <div className="space-y-2">
          <Label htmlFor="team-name">Team name</Label>
          <Input
            id="team-name"
            ref={props.nameInputRef}
            value={props.name}
            onChange={(event) => props.onNameChange(event.target.value)}
            disabled={props.readOnlyDetails}
            maxLength={RESOURCE_NAME_RULES.team.maxLength}
            aria-required
            aria-invalid={props.nameError ? true : undefined}
            aria-describedby={
              props.nameError
                ? "team-name-error"
                : isUnnamed
                  ? "team-name-hint"
                  : undefined
            }
          />
          {props.nameError && (
            <p id="team-name-error" className="text-xs text-destructive">
              {props.nameError}
            </p>
          )}
          {/* Saved before names were required: the other fields save as
              they are, and the field asks for a name. */}
          {!props.nameError && isUnnamed && (
            <p id="team-name-hint" className="text-xs text-muted-foreground">
              This team has no name. Enter one to tell it apart in lists.
            </p>
          )}
        </div>
        <div className="space-y-2">
          <Label htmlFor="team-description">Description</Label>
          <Textarea
            id="team-description"
            value={props.description}
            onChange={(event) => props.onDescriptionChange(event.target.value)}
            disabled={props.readOnlyDetails}
          />
        </div>
        <div className="space-y-2">
          <Label htmlFor="team-roles">Inherited roles</Label>
          <FieldDescription id="team-roles-description">
            Members of this team and its descendant teams inherit these
            permissions. Alternatively, assign roles directly to{" "}
            <Link
              href="/settings/users"
              className="underline underline-offset-4"
            >
              users
            </Link>
            .
          </FieldDescription>
          <RoleSelect
            multiple
            allowEmpty
            id="team-roles"
            ariaLabel="Inherited roles"
            aria-describedby="team-roles-description"
            value={props.roles}
            onValueChange={props.onRolesChange}
            disabled={props.readOnlyDetails}
          />
        </div>
        <AdvancedSection keepMounted>
          <div className="space-y-2">
            <Label htmlFor="team-parent">Parent team</Label>
            <FieldDescription id="team-parent-description">
              Nest this team in your organization hierarchy. Resource access is
              inherited through the hierarchy; team administration is not.{" "}
              <ExternalDocsLink
                href={getDocsUrl(
                  DocsPage.PlatformAccessControl,
                  "team-hierarchies",
                )}
              >
                Learn about inherited access
              </ExternalDocsLink>
              .
            </FieldDescription>
            <SearchableSelect
              id="team-parent"
              ariaLabel="Parent team"
              aria-describedby="team-parent-description"
              value={props.parentId ?? "root"}
              onValueChange={(value) =>
                props.onParentIdChange(value === "root" ? null : value)
              }
              disabled={props.readOnlyDetails}
              className="w-full"
              placeholder="No parent team"
              searchPlaceholder="Search teams..."
              emptyMessage="No matching teams found."
              pinnedItems={[{ value: "root", label: "No parent team" }]}
              items={parentOptions.map((candidate) => ({
                value: candidate.id,
                label: formatTeamPath(props.organizationTeams, candidate.id),
                description: candidate.description ?? undefined,
              }))}
            />
          </div>
          {props.readOnlyDetails ? (
            <ReadOnlyLabels labels={props.labels} />
          ) : (
            <AdvancedLabelsSection
              attributionSource="billingTeam"
              ref={props.labelsRef}
              labels={props.labels}
              onLabelsChange={props.onLabelsChange}
            />
          )}
        </AdvancedSection>
      </div>
    </div>
  );
}

function ReadOnlyLabels({ labels }: { labels: ProfileLabel[] }) {
  return (
    <div className="space-y-2">
      <Label>Labels</Label>
      <div className="flex flex-wrap gap-2">
        {labels.length === 0 ? (
          <span className="text-sm text-muted-foreground">No labels</span>
        ) : (
          labels.map((label) => (
            <Badge
              key={label.key}
              variant="secondary"
              className="flex items-center gap-1"
            >
              <span className="font-semibold">{label.key}:</span>
              <span>{label.value}</span>
            </Badge>
          ))
        )}
      </div>
    </div>
  );
}

function MembersSection({
  open,
  team,
  changes,
  onChangesChange,
  onGoToTeamSync,
}: {
  open: boolean;
  team: Team | null;
  changes: StagedMemberChanges;
  onChangesChange: (changes: StagedMemberChanges) => void;
  onGoToTeamSync?: () => void;
}) {
  const sessionUser = useSession()?.data?.user ?? null;
  const initialCreatorMembers = useMemo(
    () =>
      !team && sessionUser
        ? [
            {
              userId: sessionUser.id,
              name: sessionUser.name ?? null,
              email: sessionUser.email ?? null,
              role: ADMIN_ROLE_NAME,
            },
          ]
        : [],
    [sessionUser, team],
  );
  const {
    users: userOptions,
    onSearchQueryChange: setCandidateSearch,
    emptyMessage: candidatesEmptyMessage,
  } = useMemberSearch({ limit: 20, enabled: open });
  const [adding, setAdding] = useState(false);

  // A team can have thousands of members, so they are searched and paged on
  // the server; staged changes are kept per user across pages.
  const [memberSearch, setMemberListSearch] = useState("");
  const debouncedMemberSearch = useDebouncedValue(memberSearch.trim(), 300);
  const [pageIndex, setPageIndex] = useState(0);
  const {
    data: memberPage,
    isPending: isMemberPagePending,
    isPlaceholderData: isMemberPageStale,
  } = useQuery({
    queryKey: [
      "teamMembers",
      team?.id,
      "page",
      { search: debouncedMemberSearch, pageIndex },
    ],
    queryFn: async () => {
      if (!team) return null;
      const { data, error } = await archestraApiSdk.getTeamMembersPage({
        path: { id: team.id },
        query: {
          limit: MEMBERS_PAGE_SIZE,
          offset: pageIndex * MEMBERS_PAGE_SIZE,
          ...(debouncedMemberSearch ? { search: debouncedMemberSearch } : {}),
        },
      });
      throwOnApiError(error, { toastOnError: false });
      // Tagged with its search so the summary describes the rows on screen
      // while a newer search is still loading.
      return data ? { ...data, search: debouncedMemberSearch } : null;
    },
    enabled: open && Boolean(team),
    placeholderData: keepPreviousData,
  });
  const isMemberPageLoading = Boolean(team) && isMemberPagePending;
  const pageMembers = team ? (memberPage?.data ?? []) : initialCreatorMembers;
  const pageTotal = team
    ? (memberPage?.pagination.total ?? 0)
    : initialCreatorMembers.length;

  // Team-wide totals for the summary line, independent of the search.
  const { data: savedTotals } = useQuery({
    queryKey: ["teamMembers", team?.id, "totals"],
    queryFn: async () => {
      if (!team) return { members: 0, admins: 0 };
      const [all, admins] = await Promise.all([
        archestraApiSdk.getTeamMembersPage({
          path: { id: team.id },
          query: { limit: 1 },
        }),
        archestraApiSdk.getTeamMembersPage({
          path: { id: team.id },
          query: { limit: 1, role: ADMIN_ROLE_NAME },
        }),
      ]);
      throwOnApiError(all.error, { toastOnError: false });
      throwOnApiError(admins.error, { toastOnError: false });
      return {
        members: all.data?.pagination.total ?? 0,
        admins: admins.data?.pagination.total ?? 0,
      };
    },
    enabled: open && Boolean(team),
  });

  // Which of the users offered for adding are already members, wherever they
  // sit in the paged list.
  const optionUserIds = useMemo(
    () => userOptions.map((option) => option.userId).sort(),
    [userOptions],
  );
  const { data: queriedMembersAmongOptions = [] } = useQuery({
    queryKey: ["teamMembers", team?.id, "among", optionUserIds],
    queryFn: async () => {
      if (!team) return [];
      const { data, error } = await archestraApiSdk.getTeamMembersPage({
        path: { id: team.id },
        query: { userIds: optionUserIds, limit: optionUserIds.length },
      });
      throwOnApiError(error, { toastOnError: false });
      return data?.data ?? [];
    },
    enabled: open && Boolean(team) && optionUserIds.length > 0,
    placeholderData: keepPreviousData,
  });
  const membersAmongOptions = useMemo(
    () =>
      team
        ? queriedMembersAmongOptions
        : initialCreatorMembers.filter((member) =>
            optionUserIds.includes(member.userId),
          ),
    [initialCreatorMembers, optionUserIds, queriedMembersAmongOptions, team],
  );

  // Users picked in the add strip may scroll out of the current search
  // results before they are added; keep their names for the staged rows.
  const seenUsers = useRef(new Map<string, UserSelectOption>());
  for (const option of userOptions) {
    seenUsers.current.set(option.userId, option);
  }

  const setChange = (userId: string, change: StagedMemberChange | null) => {
    const next = new Map(changes);
    if (change) {
      next.set(userId, change);
    } else {
      next.delete(userId);
    }
    onChangesChange(next);
  };

  const stageAdds = (userIds: string[], role: TeamMemberRole) => {
    const next = new Map(changes);
    for (const userId of userIds) {
      if (next.get(userId)?.type === "remove") {
        // Re-adding an existing member just cancels a staged removal.
        next.delete(userId);
      } else if (
        !membersAmongOptions.some((member) => member.userId === userId)
      ) {
        const user = seenUsers.current.get(userId);
        next.set(userId, {
          type: "add",
          role,
          name: user?.name ?? undefined,
          email: user?.email ?? undefined,
        });
      }
    }
    onChangesChange(next);
    setCandidateSearch("");
  };

  const stageRemove = (userId: string, originalRole: string | null) => {
    if (changes.get(userId)?.type === "add") {
      setChange(userId, null);
    } else {
      setChange(userId, {
        type: "remove",
        role: originalRole === ADMIN_ROLE_NAME ? ADMIN_ROLE_NAME : undefined,
      });
    }
  };

  const stageRole = (params: {
    userId: string;
    role: TeamMemberRole;
    originalRole: string | null;
  }) => {
    const change = changes.get(params.userId);
    if (change?.type === "add") {
      setChange(params.userId, { ...change, role: params.role });
      return;
    }
    setChange(
      params.userId,
      params.originalRole === params.role
        ? null
        : { type: "role", role: params.role },
    );
  };

  const stagedAdds = [...changes.entries()].filter(
    (entry): entry is [string, Extract<StagedMemberChange, { type: "add" }>] =>
      entry[1].type === "add",
  );

  // Staged additions first, then this page of server members with staged
  // removals hidden and staged role changes applied.
  const unlockedMemberRows: Omit<MemberRow, "lastAdmin">[] = [
    ...stagedAdds.map(([userId, change]) => ({
      userId,
      displayName: change.name || change.email || userId,
      displayEmail: change.email || userId,
      role: change.role as string,
      originalRole: null,
      staged: "added" as const,
    })),
    ...pageMembers
      .filter((member) => changes.get(member.userId)?.type !== "remove")
      .map((member) => {
        const change = changes.get(member.userId);
        return {
          userId: member.userId,
          displayName: member.name || member.email || member.userId,
          displayEmail: member.email || member.userId,
          role: change?.type === "role" ? change.role : member.role,
          originalRole: member.role,
          staged: change?.type === "role" ? ("changed" as const) : null,
        };
      }),
  ];

  const disabledUserIds = new Set([
    ...stagedAdds.map(([userId]) => userId),
    ...membersAmongOptions
      .map((member) => member.userId)
      .filter((userId) => changes.get(userId)?.type !== "remove"),
  ]);

  // Saved totals with the staged changes applied.
  const fallbackMembers = team
    ? (team.members?.length ?? 0)
    : initialCreatorMembers.length;
  const fallbackAdmins = team
    ? (team.members?.filter((member) => member.role === ADMIN_ROLE_NAME)
        .length ?? 0)
    : initialCreatorMembers.length;
  let memberCount = team
    ? (savedTotals?.members ?? fallbackMembers)
    : fallbackMembers;
  let adminCount = team
    ? (savedTotals?.admins ?? fallbackAdmins)
    : fallbackAdmins;
  const countsPending =
    Boolean(team) &&
    savedTotals === undefined &&
    isMemberPageLoading &&
    fallbackMembers === 0;
  for (const change of changes.values()) {
    if (change.type === "add") {
      memberCount += 1;
      if (change.role === ADMIN_ROLE_NAME) adminCount += 1;
    } else if (change.type === "remove") {
      memberCount -= 1;
      if (change.role === ADMIN_ROLE_NAME) adminCount -= 1;
    } else {
      adminCount += change.role === ADMIN_ROLE_NAME ? 1 : -1;
    }
  }
  // The server refuses to leave a team without an admin, so the last one can
  // be neither removed nor made a member: say so on the row instead of
  // failing on Save. Until the totals load nothing is held back.
  const lastAdminLocked =
    (team ? savedTotals !== undefined : Boolean(sessionUser)) &&
    adminCount <= 1;
  const memberRows = unlockedMemberRows.map((row) => ({
    ...row,
    lastAdmin: lastAdminLocked && row.role === ADMIN_ROLE_NAME,
  }));
  const searchedFor = memberPage?.search ?? "";
  const showMemberSearch = memberSearch !== "" || pageTotal > MEMBERS_PAGE_SIZE;

  // Cells read the latest handlers through a ref so the columns, and the
  // controls inside them, stay mounted across renders.
  const handlers = useRef({ stageRole, stageRemove });
  handlers.current = { stageRole, stageRemove };
  const columns = useMemo<ColumnDef<MemberRow>[]>(
    () => [
      {
        id: "name",
        header: "Name",
        cell: ({ row }) => <MemberNameCell row={row.original} />,
      },
      {
        id: "role",
        header: "Team role",
        size: 136,
        cell: ({ row }) => (
          <TeamMemberRoleSelect
            size="sm"
            className="w-[7.5rem]"
            value={row.original.role as TeamMemberRole}
            disabled={row.original.lastAdmin}
            ariaLabel={
              row.original.lastAdmin
                ? `Team role for ${row.original.displayName}. ${LAST_ADMIN_REASON}`
                : `Team role for ${row.original.displayName}`
            }
            onChange={(role) =>
              handlers.current.stageRole({
                userId: row.original.userId,
                role,
                originalRole: row.original.originalRole,
              })
            }
          />
        ),
      },
      {
        id: "actions",
        header: "Actions",
        size: 72,
        cell: ({ row }) => (
          <TableRowActions
            itemName={row.original.displayName}
            actions={[
              {
                label: "Remove from team",
                icon: <Trash2 className="h-4 w-4" />,
                variant: "destructive",
                disabled: row.original.lastAdmin,
                disabledTooltip: LAST_ADMIN_REASON,
                onClick: () =>
                  handlers.current.stageRemove(
                    row.original.userId,
                    row.original.originalRole,
                  ),
              },
            ]}
          />
        ),
      },
    ],
    [],
  );

  const unsaved =
    changes.size > 0 ? (
      <UnsavedMemberChanges
        count={changes.size}
        onDiscard={() => onChangesChange(new Map())}
      />
    ) : null;

  return (
    <div className="space-y-3">
      <h3 className="sr-only">Team members</h3>
      <div className="space-y-2">
        <div className="flex min-h-8 flex-wrap items-center gap-x-3 gap-y-2">
          <p
            className={cn(
              "flex min-w-0 items-center gap-1.5 truncate text-sm text-muted-foreground",
              countsPending && "invisible",
            )}
          >
            <MemberCount value={memberCount} noun="member" />
            <span aria-hidden>·</span>
            <MemberCount value={adminCount} noun="admin" />
            {onGoToTeamSync && (
              <>
                <span aria-hidden>·</span>
                <Button
                  type="button"
                  variant="link"
                  size="sm"
                  className="h-auto gap-1 p-0 text-sm text-muted-foreground hover:text-foreground"
                  onClick={onGoToTeamSync}
                >
                  <span>Synced groups</span>
                  <ArrowRight className="size-3.5" />
                </Button>
              </>
            )}
          </p>
          <div className="ml-auto flex shrink-0 items-center gap-2">
            {showMemberSearch && (
              <search className="relative w-52">
                <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
                <Input
                  value={memberSearch}
                  onChange={(event) => {
                    setMemberListSearch(event.target.value);
                    setPageIndex(0);
                  }}
                  onKeyDown={(event) => {
                    // Enter would submit the dialog's form.
                    if (event.key === "Enter") event.preventDefault();
                  }}
                  placeholder="Search members"
                  aria-label="Search members"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  data-filter-input=""
                  className={cn("h-8 pl-8", memberSearch.length > 0 && "pr-7")}
                />
                {memberSearch.length > 0 && (
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    aria-label="Clear search"
                    onClick={() => {
                      setMemberListSearch("");
                      setPageIndex(0);
                    }}
                    className="absolute top-1/2 right-1 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                  >
                    <X />
                  </Button>
                )}
              </search>
            )}
            <Button
              type="button"
              variant={adding ? "secondary" : "outline"}
              size="sm"
              aria-expanded={adding}
              onClick={() => setAdding((current) => !current)}
            >
              <UserPlus className="h-4 w-4" />
              <span>Add members</span>
            </Button>
          </div>
        </div>
        {adding && (
          <MemberAddStrip
            users={userOptions}
            disabledUserIds={disabledUserIds}
            onSearchQueryChange={setCandidateSearch}
            emptyMessage={candidatesEmptyMessage}
            onAdd={(userIds, role) => {
              stageAdds(userIds, role);
              setAdding(false);
            }}
            onCancel={() => setAdding(false)}
          />
        )}
      </div>

      <div
        className={cn(
          "transition-opacity duration-200 motion-reduce:duration-0",
          isMemberPageStale && "opacity-60 delay-150",
        )}
      >
        <DataTable
          columns={columns}
          data={memberRows}
          getRowId={(row) => row.userId}
          manualPagination
          isLoading={isMemberPageLoading}
          getRowClassName={(row) => (row.staged ? "bg-muted/30" : undefined)}
          fixedWidthColumnIds={["role", "actions"]}
          flexibleColumnIds={["name"]}
          emptyIcon={Users}
          emptyMessage="No members yet"
          emptyDescription="Add people to give them this team's resources."
          hasActiveFilters={searchedFor !== ""}
          filteredEmptyMessage="No members match your search"
          onClearFilters={() => {
            setMemberListSearch("");
            setPageIndex(0);
          }}
        />
      </div>

      {pageTotal > MEMBERS_PAGE_SIZE ? (
        <TablePagination
          compact
          pageIndex={pageIndex}
          pageSize={MEMBERS_PAGE_SIZE}
          total={pageTotal}
          onPaginationChange={({ pageIndex: next }) => setPageIndex(next)}
          leftContent={unsaved}
        />
      ) : (
        unsaved && <div className="flex h-8 items-center">{unsaved}</div>
      )}
    </div>
  );
}

type MemberRow = {
  userId: string;
  displayName: string;
  displayEmail: string;
  role: string;
  originalRole: string | null;
  staged: "added" | "changed" | null;
  /** The team's only admin, counting staged changes. */
  lastAdmin: boolean;
};

const LAST_ADMIN_REASON =
  "A team needs at least one admin. Make someone else an admin first.";

function MemberAddStrip({
  users,
  disabledUserIds,
  onSearchQueryChange,
  emptyMessage,
  onAdd,
  onCancel,
}: {
  users: UserSelectOption[];
  disabledUserIds: Set<string>;
  onSearchQueryChange: (value: string) => void;
  emptyMessage: string;
  onAdd: (userIds: string[], role: TeamMemberRole) => void;
  onCancel: () => void;
}) {
  const [userIds, setUserIds] = useState<string[]>([]);
  const [role, setRole] = useState<TeamMemberRole>(MEMBER_ROLE_NAME);

  return (
    <div className="flex items-center gap-2 rounded-md border bg-muted/30 p-2 animate-in fade-in-0 slide-in-from-top-1 duration-150">
      <UserSearchableMultiSelect
        value={userIds}
        onValueChange={setUserIds}
        users={users}
        disabledUserIds={disabledUserIds}
        onSearchQueryChange={onSearchQueryChange}
        emptyMessage={emptyMessage}
        placeholder="Choose people to add"
        searchPlaceholder="Search users by name or email"
        maxBadgeDisplay={2}
        className="min-w-0 flex-1"
      />
      <TeamMemberRoleSelect
        value={role}
        onChange={setRole}
        ariaLabel="Team role for new members"
        className="w-32 bg-background"
      />
      <Button
        type="button"
        disabled={userIds.length === 0}
        onClick={() => onAdd(userIds, role)}
      >
        {userIds.length > 1 ? `Add ${userIds.length}` : "Add"}
      </Button>
      <Button type="button" variant="ghost" onClick={onCancel}>
        Cancel
      </Button>
    </div>
  );
}

function MemberNameCell({ row }: { row: MemberRow }) {
  return (
    <div className="min-w-0 leading-tight">
      <div className="flex min-w-0 items-center gap-1.5">
        <span className="truncate text-sm font-medium">{row.displayName}</span>
        {row.staged && (
          <Badge
            variant="outline"
            className="border-primary/30 px-1.5 py-0 text-[11px] text-primary"
          >
            {row.staged === "added" ? "New" : "Changed"}
          </Badge>
        )}
      </div>
      <div className="truncate text-xs text-muted-foreground">
        {row.displayEmail}
      </div>
    </div>
  );
}

function MemberCount({ value, noun }: { value: number; noun: string }) {
  return (
    <span className="whitespace-nowrap">
      <span className="font-medium text-foreground tabular-nums">{value}</span>
      <span> {value === 1 ? noun : `${noun}s`}</span>
    </span>
  );
}

function UnsavedMemberChanges({
  count,
  onDiscard,
}: {
  count: number;
  onDiscard: () => void;
}) {
  return (
    <span className="inline-flex items-center gap-1.5 text-sm text-muted-foreground">
      <span aria-hidden className="size-1.5 rounded-full bg-primary" />
      <span>
        {count} unsaved {count === 1 ? "change" : "changes"}
      </span>
      <span aria-hidden>·</span>
      <Button
        type="button"
        variant="link"
        size="sm"
        className="h-auto p-0 text-sm text-muted-foreground hover:text-foreground"
        onClick={onDiscard}
      >
        Discard
      </Button>
    </span>
  );
}

function TeamSyncSectionUnavailable() {
  return <EnterpriseLicenseRequired featureName="Team Sync" />;
}

// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
function useTeamSyncSection(syncAvailable: boolean): TeamSyncSectionComponent {
  const [Section, setSection] = useState<TeamSyncSectionComponent>(
    () => TeamSyncSectionUnavailable,
  );

  useEffect(() => {
    if (!syncAvailable) return;

    let cancelled = false;

    async function loadEnterpriseSection() {
      // oxlint-disable-next-line no-restricted-imports -- conditional ee component with team sync
      const module = await import("./team-sync-section.ee");
      if (!cancelled) {
        setSection(() => module.TeamSyncSection);
      }
    }

    loadEnterpriseSection();

    return () => {
      cancelled = true;
    };
  }, [syncAvailable]);

  return syncAvailable ? Section : TeamSyncSectionUnavailable;
}
// SPDX-SnippetEnd

function memberChangeOrder(type: StagedMemberChange["type"]) {
  if (type === "add") return 0;
  if (type === "role") return 1;
  return 2;
}

/** A team name the server refused because another team has it. */
class TeamNameError extends Error {}

/**
 * How the create and update routes answer a name that is already in use; it
 * is their only conflict. The form applies the name rule itself before it
 * sends anything (the rule is shared with the API), so "taken" is the one
 * thing about a name only the server can say, and the status says it without
 * the form reading the message's wording.
 */
const TEAM_NAME_TAKEN_STATUS = 409;

/**
 * The team details as the server would store them, so the form compares
 * equal to the team it was filled from: trimmed text, and labels as plain
 * key/value pairs (saved labels carry ids the form's own rows do not).
 */
function teamDetailsSnapshot(details: {
  name: string;
  description: string;
  roles: string;
  parentId: string | null;
  labels: ProfileLabel[];
}) {
  return {
    name: details.name.trim(),
    description: details.description.trim(),
    roles: details.roles,
    parentId: details.parentId,
    labels: details.labels.map(({ key, value }) => `${key}=${value}`).sort(),
  };
}
