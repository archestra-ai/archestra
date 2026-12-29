"use client";

import { archestraApiSdk, type archestraApiTypes } from "@archestra/shared";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { UserRound } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { Avatar } from "@/components/kit/avatar";
import { Chip } from "@/components/kit/chip";
import { FilterBar, FilterSearchList } from "@/components/kit/filter-bar";
import { Pagination } from "@/components/kit/pagination";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/kit/popover";
import { RowList, RowListAdd, RowListItem } from "@/components/kit/row-list";
import { Skeleton } from "@/components/kit/skeleton";
import type { UserSelectOption } from "@/components/user-select-option";
import { useMemberSearch } from "@/lib/member.query";
import { throwOnApiError } from "@/lib/utils/api";

type Team = archestraApiTypes.GetTeamResponses["200"];

/**
 * Member edits staged on the page, by user id. Nothing reaches the server
 * until Save; the list shows the saved members with these applied.
 */
export type StagedMemberChange =
  | { type: "add"; name?: string; email?: string }
  | { type: "remove" };
export type StagedMemberChanges = Map<string, StagedMemberChange>;

const MEMBERS_PAGE_SIZE = 20;

/**
 * A team's members, searched and paged on the server (a team can have
 * thousands). People added or removed here wait for the page's Save.
 */
export function MembersTab({
  team,
  changes,
  readOnly,
  onChangesChange,
}: {
  team: Team;
  changes: StagedMemberChanges;
  readOnly: boolean;
  onChangesChange: (changes: StagedMemberChanges) => void;
}) {
  const [search, setSearch] = useState("");
  const [pageIndex, setPageIndex] = useState(0);
  const page = useQuery({
    queryKey: ["teamMembers", team.id, "page", { search, pageIndex }],
    queryFn: async () => {
      const { data, error } = await archestraApiSdk.getTeamMembersPage({
        path: { id: team.id },
        query: {
          limit: MEMBERS_PAGE_SIZE,
          offset: pageIndex * MEMBERS_PAGE_SIZE,
          ...(search ? { search } : {}),
        },
      });
      throwOnApiError(error, { toastOnError: false });
      return data ?? null;
    },
    placeholderData: keepPreviousData,
  });
  const pageMembers = page.data?.data ?? [];
  const pageTotal = page.data?.pagination.total ?? 0;

  const stagedAdds = [...changes.entries()].filter(
    (entry): entry is [string, Extract<StagedMemberChange, { type: "add" }>] =>
      entry[1].type === "add",
  );
  const stageRemove = (userId: string) => {
    const next = new Map(changes);
    if (next.get(userId)?.type === "add") next.delete(userId);
    else next.set(userId, { type: "remove" });
    onChangesChange(next);
  };

  const rows = [
    ...stagedAdds.map(([userId, change]) => ({
      userId,
      name: change.name || change.email || userId,
      email: change.email ?? "",
      image: null as string | null,
      staged: true,
    })),
    ...pageMembers
      .filter((member) => changes.get(member.userId)?.type !== "remove")
      .map((member) => ({
        userId: member.userId,
        name: member.name || member.email || member.userId,
        email: member.name ? member.email : "",
        image: (member as { image?: string | null }).image ?? null,
        staged: false,
      })),
  ];
  const showSearch = search !== "" || pageTotal > MEMBERS_PAGE_SIZE;

  return (
    <div className="space-y-3">
      {showSearch && (
        <FilterBar
          search={{
            value: search,
            onChange: (value) => {
              setSearch(value.trim());
              setPageIndex(0);
            },
            placeholder: "Search members",
            loading: page.isFetching,
          }}
          categories={[]}
        />
      )}
      <RowList
        aria-label="Members"
        aria-busy={page.isPending || undefined}
        empty={
          page.isPending ? (
            <Skeleton className="h-4 w-40" />
          ) : search ? (
            "No members match your search."
          ) : undefined
        }
        add={
          !readOnly && (
            <AddMembers
              team={team}
              changes={changes}
              onChangesChange={onChangesChange}
            />
          )
        }
      >
        {rows.map((row) => (
          <RowListItem
            key={row.userId}
            icon={
              <Avatar
                size="sm"
                src={row.image}
                alt=""
                fallback={<UserRound aria-hidden className="size-3" />}
              />
            }
            title={row.name}
            description={row.email || undefined}
            trailing={row.staged ? <Chip tone="info">Not saved</Chip> : null}
            onRemove={readOnly ? undefined : () => stageRemove(row.userId)}
            removeLabel={`Remove ${row.name} from the team`}
          />
        ))}
      </RowList>
      {pageTotal > MEMBERS_PAGE_SIZE && (
        <Pagination
          total={pageTotal}
          pageIndex={pageIndex}
          pageSize={MEMBERS_PAGE_SIZE}
          noun="members"
          onChange={({ pageIndex: next }) => setPageIndex(next)}
        />
      )}
    </div>
  );
}

// === Internal helpers

/**
 * "+ Add members" at the list's foot: a search over the organization's
 * people. Ticking someone stages them; ticking a staged one undoes it.
 * People already on the team are listed, ticked and fixed.
 */
function AddMembers({
  team,
  changes,
  onChangesChange,
}: {
  team: Team;
  changes: StagedMemberChanges;
  onChangesChange: (changes: StagedMemberChanges) => void;
}) {
  const [open, setOpen] = useState(false);
  const candidates = useMemberSearch({ limit: 20, enabled: open });
  const optionIds = useMemo(
    () => candidates.users.map((user) => user.userId).sort(),
    [candidates.users],
  );
  // Which of the people offered are already members, wherever they are in
  // the paged list.
  const { data: alreadyMembers = [] } = useQuery({
    queryKey: ["teamMembers", team.id, "among", optionIds],
    queryFn: async () => {
      const { data, error } = await archestraApiSdk.getTeamMembersPage({
        path: { id: team.id },
        query: { userIds: optionIds, limit: optionIds.length },
      });
      throwOnApiError(error, { toastOnError: false });
      return data?.data ?? [];
    },
    enabled: open && optionIds.length > 0,
    placeholderData: keepPreviousData,
  });
  const memberIds = new Set(
    alreadyMembers
      .map((member) => member.userId)
      .filter((userId) => changes.get(userId)?.type !== "remove"),
  );
  // People picked under an earlier search keep their names.
  const seen = useRef(new Map<string, UserSelectOption>());
  for (const user of candidates.users) seen.current.set(user.userId, user);

  const toggle = (userId: string) => {
    const next = new Map(changes);
    const staged = next.get(userId);
    if (staged?.type === "add") next.delete(userId);
    else if (staged?.type === "remove") next.delete(userId);
    else if (memberIds.has(userId)) return;
    else {
      const user = seen.current.get(userId);
      next.set(userId, {
        type: "add",
        name: user?.name ?? undefined,
        email: user?.email ?? undefined,
      });
    }
    onChangesChange(next);
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <RowListAdd aria-expanded={open}>Add members</RowListAdd>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        className="w-[var(--radix-popover-trigger-width)] max-w-[min(var(--radix-popover-content-available-width),28rem)] p-0"
      >
        <FilterSearchList
          placeholder="Search people by name or email"
          options={candidates.users.map((user) => ({
            value: user.userId,
            label: user.name || user.email || user.userId,
            description: (user.name && user.email) || undefined,
            hint: memberIds.has(user.userId) ? "Member" : undefined,
          }))}
          values={[
            ...memberIds,
            ...[...changes.entries()]
              .filter(([, change]) => change.type === "add")
              .map(([userId]) => userId),
          ]}
          onSelect={toggle}
          onSearchChange={candidates.onSearchQueryChange}
          loading={candidates.isSearching}
          emptyText="No one matches."
        />
      </PopoverContent>
    </Popover>
  );
}
