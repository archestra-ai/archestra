"use client";

import { archestraApiSdk, type archestraApiTypes } from "@archestra/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Lock, MoreHorizontal, Plus, Trash2, UsersRound } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { ResourceListActions } from "@/components/kit/access/resource-list-actions";
import { Button } from "@/components/kit/button";
import { Chip } from "@/components/kit/chip";
import { ConfirmDialog } from "@/components/kit/dialog";
import { EmptyCard } from "@/components/kit/empty-card";
import { FilterBar } from "@/components/kit/filter-bar";
import { LoadError } from "@/components/kit/load-error";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuTrigger,
} from "@/components/kit/menu";
import { PAGE_COLUMN_CLASS, PageBar } from "@/components/kit/page-header";
import { Pagination } from "@/components/kit/pagination";
import { SelectionAction, SelectionBar } from "@/components/kit/selection-bar";
import { Skeleton } from "@/components/kit/skeleton";
import {
  TABLE_ROW_ACTION_CLASS,
  Table,
  TableBody,
  TableCard,
  TableEmpty,
  TableHeader,
  TableRowSelect,
  TableSelectAll,
  Td,
  Th,
  Tr,
} from "@/components/kit/table";
import { Tooltip } from "@/components/kit/tooltip";
import { Truncate } from "@/components/kit/truncate";
import Link from "@/components/link";
import { useLabelsFilterCategory } from "@/components/list-filters/labels-filter";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { reportBulkOutcome, toBulkOutcome } from "@/lib/bulk-action";
import { useBulkSelection } from "@/lib/hooks/use-bulk-selection";
import { useDataTableQueryParams } from "@/lib/hooks/use-data-table-query-params";
import {
  iacManagedLockReason,
  useIacManagedLabel,
} from "@/lib/hooks/use-iac-managed-lock";
import { usePageTitle } from "@/lib/hooks/use-page-title";
import { useRouter } from "@/lib/navigation";
import { useTeamAccess } from "@/lib/teams/team-access";
import {
  useTeamLabelKeys,
  useTeamLabelValues,
  useTeams,
} from "@/lib/teams/team.query";
import { throwOnApiError } from "@/lib/utils/api";
import { formatRelativeTimeFromNow } from "@/lib/utils/date-time";
import { cn } from "@/lib/utils/tailwind";
import { TEAMS_HREF, teamHref } from "./_parts/links";

type Team = archestraApiTypes.GetTeamsResponses["200"]["data"][number];

const PAGE_SIZES = [10, 20, 50, 100];

/** Columns leave as the card narrows, least useful first. */
const COLUMN = {
  parent: "hidden @lg:table-cell w-[160px]",
  members: "hidden @[37rem]:table-cell w-[112px]",
  created: "hidden @[44rem]:table-cell w-[160px]",
};

/**
 * Teams: groups of people that share access, nested into a hierarchy. Each
 * row opens the team's page, where its details, members and synced groups
 * are edited in place.
 */
export default function NextTeamsPage() {
  usePageTitle("Teams");
  const router = useRouter();
  const queryClient = useQueryClient();
  const { data: canCreate } = useHasPermissions({ team: ["create"] });
  const teamAccess = useTeamAccess();
  const iacManagedLabel = useIacManagedLabel();
  const {
    searchParams,
    pageIndex,
    pageSize,
    updateQueryParams,
    setPagination,
  } = useDataTableQueryParams({ defaultPageSize: 20 });

  // Old links opened a team in a dialog (`?team=<id>&section=team-sync`).
  const linkedTeam = searchParams.get("team");
  const linkedSection = searchParams.get("section");
  useEffect(() => {
    if (!linkedTeam) return;
    router.replace(
      teamHref(
        linkedTeam,
        linkedSection === "members" || linkedSection === "team-sync"
          ? linkedSection
          : undefined,
      ),
    );
  }, [linkedTeam, linkedSection, router]);

  const search = searchParams.get("search") ?? "";
  const labels = searchParams.get("labels") || undefined;
  const query = useTeams({ name: search, labels, includeMembers: false });
  const teams = useMemo(() => query.data ?? [], [query.data]);
  // A filtered list can leave a row's parent out; this names it.
  const { data: allTeams = [] } = useTeams({
    includeRelations: false,
    enabled: Boolean(search || labels),
  });
  const filtered = Boolean(search.trim() || labels);

  const selection = useBulkSelection({
    rows: teams,
    getId: (team) => team.id,
    filterSignature: `${search}|${labels ?? ""}`,
    matchDescription: filtered ? "match these filters" : "exist",
  });
  const pageCount = Math.max(1, Math.ceil(teams.length / pageSize));
  const shownPage = Math.min(pageIndex, pageCount - 1);
  const pageRows = teams.slice(
    shownPage * pageSize,
    (shownPage + 1) * pageSize,
  );
  const pageRowIds = pageRows.map((row) => row.id).join(",");
  const { onPageRowIdsChange } = selection;
  useEffect(() => {
    onPageRowIdsChange(pageRowIds ? pageRowIds.split(",") : []);
  }, [pageRowIds, onPageRowIdsChange]);
  const anySelected = selection.selected.length > 0;
  const pageAllSelected =
    pageRows.length > 0 &&
    pageRows.every((row) => selection.rowSelection[row.id]);
  const select = (ids: string[], on: boolean) =>
    selection.setRowSelection((current) => {
      const next = { ...current };
      for (const id of ids) {
        if (on) next[id] = true;
        else delete next[id];
      }
      return next;
    });
  const selected = selection.selected;
  const canDeleteSelected = selected.every(
    (team) =>
      teamAccess.canDelete(team.id) &&
      !iacManagedLockReason(team.labels, iacManagedLabel),
  );

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ["auth"] });
    void queryClient.invalidateQueries({ queryKey: ["teams"] });
    void queryClient.invalidateQueries({ queryKey: ["tokens"] });
  };
  const deleteTeam = useMutation({
    mutationFn: async (team: Team) => {
      const { error } = await archestraApiSdk.deleteTeam({
        path: { id: team.id },
      });
      throwOnApiError(error);
    },
    onSuccess: () => {
      invalidate();
      toast.success("Team deleted");
    },
  });
  const bulkDelete = useMutation({
    mutationFn: async (teams: readonly Team[]) => {
      const { data, error } = await archestraApiSdk.bulkDeleteTeams({
        body: { ids: teams.map((team) => team.id) },
      });
      throwOnApiError(error, { toastOnError: false });
      return toBulkOutcome(data ?? { succeeded: [], failed: [] });
    },
    onSettled: invalidate,
  });
  const [deleting, setDeleting] = useState<Team | null>(null);
  const [bulkDeleting, setBulkDeleting] = useState(false);

  const labelsCategory = useLabelsFilterCategory({
    labelsParam: labels,
    onChange: (value) => updateQueryParams({ labels: value, page: null }),
    useLabelKeys: useTeamLabelKeys,
    useLabelValues: useTeamLabelValues,
  });
  const clearFilters = () =>
    updateQueryParams({ search: null, labels: null, page: null });

  const createButton = (
    <Tooltip
      content={
        canCreate === false ? "You don't have permission to create teams" : null
      }
    >
      <Button
        type="button"
        variant="primary"
        aria-disabled={canCreate === false || undefined}
        onClick={() => {
          if (canCreate !== false) router.push(`${TEAMS_HREF}/new`);
        }}
      >
        <Plus aria-hidden />
        Create team
      </Button>
    </Tooltip>
  );

  const loading = query.isPending;
  const parentName = (id: string) =>
    [...teams, ...allTeams].find((team) => team.id === id)?.name;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageBar
        title="Teams"
        actions={
          <>
            <ResourceListActions resource="team" />
            {createButton}
          </>
        }
      />
      <div className={cn(PAGE_COLUMN_CLASS, "space-y-3")}>
        {query.isLoadingError ? (
          <LoadError
            title="Couldn't load teams"
            error={query.error}
            onRetry={() => void query.refetch()}
          />
        ) : !loading && teams.length === 0 && !filtered ? (
          <EmptyCard
            icon={UsersRound}
            title="Create your first team"
            description="A group of people that share access to agents, servers and keys."
            action={createButton}
          />
        ) : (
          <>
            <FilterBar
              search={{
                value: search,
                onChange: (value) =>
                  updateQueryParams({ search: value || null, page: null }),
                placeholder: "Search teams",
                loading: query.isFetching,
              }}
              categories={[labelsCategory]}
              trailing={
                <SelectionBar
                  count={selected.length}
                  onClear={selection.clearSelection}
                  selectAllMatching={selection.selectAllMatching}
                >
                  <SelectionAction
                    destructive
                    disabled={!canDeleteSelected || bulkDelete.isPending}
                    onClick={() => setBulkDeleting(true)}
                  >
                    <Trash2 aria-hidden />
                    <span>Delete</span>
                  </SelectionAction>
                </SelectionBar>
              }
            />
            <TableCard aria-busy={loading || undefined}>
              {!loading && teams.length === 0 ? (
                <TableEmpty
                  title="No teams match your filters"
                  description="Try another search or filter."
                  action={
                    <Button type="button" onClick={clearFilters}>
                      Clear filters
                    </Button>
                  }
                />
              ) : (
                <Table>
                  <TableHeader>
                    <Th>
                      <div className="flex items-center gap-2">
                        <TableSelectAll
                          label="Select all teams on this page"
                          checked={pageAllSelected}
                          anySelected={anySelected}
                          onCheckedChange={(on) =>
                            select(
                              pageRows.map((row) => row.id),
                              on,
                            )
                          }
                        />
                        <span>Name</span>
                      </div>
                    </Th>
                    <Th className={COLUMN.parent}>Parent team</Th>
                    <Th className={COLUMN.members}>Members</Th>
                    <Th className={COLUMN.created}>Created</Th>
                    <Th className="w-[56px]">
                      <span className="sr-only">Actions</span>
                    </Th>
                  </TableHeader>
                  <TableBody>
                    {loading
                      ? [0, 1, 2].map((index) => (
                          <Tr key={index}>
                            <Td>
                              <div className="flex items-center gap-2">
                                <Skeleton className="size-7" />
                                <Skeleton className="h-4 w-40" />
                              </div>
                            </Td>
                            <Td className={COLUMN.parent} />
                            <Td className={COLUMN.members} />
                            <Td className={COLUMN.created} />
                            <Td />
                          </Tr>
                        ))
                      : pageRows.map((team) => (
                          <TeamRow
                            key={team.id}
                            team={team}
                            parentName={
                              team.parentId
                                ? (parentName(team.parentId) ?? "Nested team")
                                : null
                            }
                            checked={!!selection.rowSelection[team.id]}
                            anySelected={anySelected}
                            onCheck={(on) => select([team.id], on)}
                            deleteRefusal={
                              iacManagedLockReason(
                                team.labels,
                                iacManagedLabel,
                              ) ??
                              (teamAccess.canDelete(team.id)
                                ? null
                                : "You need full access to this team to delete it")
                            }
                            onDelete={() => setDeleting(team)}
                          />
                        ))}
                  </TableBody>
                </Table>
              )}
              <Pagination
                total={teams.length}
                pageIndex={shownPage}
                pageSize={pageSize}
                pageSizes={PAGE_SIZES}
                noun="teams"
                onChange={setPagination}
              />
            </TableCard>
          </>
        )}
      </div>

      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(open) => !open && setDeleting(null)}
        title={`Delete ${deleting?.name ?? "team"}?`}
        description="Members stay in the organization; what was shared with the team stops reaching them through it."
        confirmLabel="Delete"
        pendingLabel="Deleting…"
        isPending={deleteTeam.isPending}
        onConfirm={async () => {
          if (!deleting) return;
          try {
            await deleteTeam.mutateAsync(deleting);
            setDeleting(null);
          } catch {
            // The request already said what went wrong.
          }
        }}
      />
      <ConfirmDialog
        open={bulkDeleting}
        onOpenChange={setBulkDeleting}
        title={`Delete ${selected.length === 1 ? "1 team" : `${selected.length} teams`}?`}
        description="Members stay in the organization; only the teams go."
        confirmLabel="Delete"
        pendingLabel="Deleting…"
        isPending={bulkDelete.isPending}
        onConfirm={() =>
          bulkDelete.mutate(selected, {
            onSuccess: (outcome) => {
              reportBulkOutcome({
                outcome,
                verb: "Deleted",
                failureVerb: "delete",
                noun: "team",
              });
              setBulkDeleting(false);
              if (outcome.failed.length === 0) selection.clearSelection();
            },
          })
        }
      />
    </div>
  );
}

// === Internal helpers

function TeamRow({
  team,
  parentName,
  checked,
  anySelected,
  onCheck,
  deleteRefusal,
  onDelete,
}: {
  team: Team;
  parentName: string | null;
  checked: boolean;
  anySelected: boolean;
  onCheck: (on: boolean) => void;
  deleteRefusal: string | null;
  onDelete: () => void;
}) {
  // During a rolling update an older backend can answer without
  // `memberCount`, and it ignores `includeMembers=false`.
  const members = team.memberCount ?? team.members?.length ?? 0;
  const labels = team.labels ?? [];
  return (
    <Tr selected={checked}>
      <Td>
        <div className="flex min-w-0 items-center gap-2">
          <TableRowSelect
            icon={<UsersRound aria-hidden className="size-4" />}
            label={`Select ${team.name}`}
            checked={checked}
            anySelected={anySelected}
            onCheckedChange={onCheck}
          />
          <Link
            href={teamHref(team.id)}
            className="min-w-0 rounded-sm outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/60"
          >
            <Truncate className="font-medium text-strong">{team.name}</Truncate>
            {team.description && (
              <Truncate className="text-xs text-muted-foreground">
                {team.description}
              </Truncate>
            )}
          </Link>
          {labels.length > 0 && (
            <div className="hidden shrink-0 items-center gap-1 @lg:flex">
              <Chip>{`${labels[0].key}: ${labels[0].value}`}</Chip>
              {labels.length > 1 && <Chip>{`+${labels.length - 1}`}</Chip>}
            </div>
          )}
        </div>
      </Td>
      <Td className={cn(COLUMN.parent, "text-muted-foreground")}>
        <Truncate>{parentName ?? "None"}</Truncate>
      </Td>
      <Td className={cn(COLUMN.members, "text-muted-foreground")}>
        {members === 1 ? "1 member" : `${members} members`}
      </Td>
      <Td className={cn(COLUMN.created, "text-muted-foreground")}>
        <Truncate>
          {team.createdAt ? formatRelativeTimeFromNow(team.createdAt) : "–"}
        </Truncate>
      </Td>
      <Td actions className="pr-4">
        <div className={cn("flex justify-end", TABLE_ROW_ACTION_CLASS)}>
          <Menu>
            <MenuTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                icon
                aria-label={`Actions for ${team.name}`}
              >
                <MoreHorizontal />
              </Button>
            </MenuTrigger>
            <MenuContent align="end">
              <MenuItem
                destructive
                icon={deleteRefusal ? <Lock /> : <Trash2 />}
                reason={deleteRefusal}
                onSelect={onDelete}
              >
                Delete
              </MenuItem>
            </MenuContent>
          </Menu>
        </div>
      </Td>
    </Tr>
  );
}
