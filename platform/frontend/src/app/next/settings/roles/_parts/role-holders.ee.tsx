// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
"use client";

import type { archestraApiTypes } from "@archestra/shared";
import { Bot, UserRound, UsersRound } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Avatar } from "@/components/kit/avatar";
import { Card } from "@/components/kit/card";
import { Chip } from "@/components/kit/chip";
import { FilterBar } from "@/components/kit/filter-bar";
import { Pagination } from "@/components/kit/pagination";
import { RowList, RowListItem } from "@/components/kit/row-list";
import { SegmentedControl } from "@/components/kit/segmented-control";
import { Skeleton } from "@/components/kit/skeleton";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useMembersPaginated } from "@/lib/member.query";
import { useServiceAccounts } from "@/lib/service-account.query";
import { useTeams } from "@/lib/teams/team.query";

type Role = archestraApiTypes.GetRoleResponses["200"];
type Kind = "teams" | "users" | "accounts";

/**
 * Who holds the role: the teams that pass it to their members, the people
 * it is given to directly, and the service accounts that act with it. One
 * kind at a time, searched and paged, so the section stays a page of rows
 * however many hold it. People come from the server a page at a time: the
 * default role is held by nearly everyone.
 */
export function RoleHolders({ role }: { role: Role }) {
  const data = useHolders(role);
  const kinds = ORDER.filter((kind) => data[kind].readable);
  const [picked, setPicked] = useState<Kind | null>(null);
  // Until a kind is picked, open on the first one anyone holds it through.
  const settled = kinds.every((kind) => data[kind].loaded);
  useEffect(() => {
    if (picked !== null || !settled || kinds.length === 0) return;
    setPicked(kinds.find((kind) => data[kind].total > 0) ?? kinds[0]);
  }, [picked, settled, kinds, data]);
  const kind: Kind = picked ?? kinds[0] ?? "teams";
  const [local, setLocal] = useState<
    Record<"teams" | "accounts", { query: string; page: number }>
  >({ teams: { query: "", page: 0 }, accounts: { query: "", page: 0 } });

  if (kinds.length === 0)
    return (
      <Card className="text-sm text-muted-foreground">
        You can't see who holds this role.
      </Card>
    );

  const bucket = data[kind];
  let rows: Holder[];
  let total: number;
  let query: string;
  let page: number;
  if (kind === "users") {
    rows = data.users.items;
    total = data.users.matching;
    query = data.users.query;
    page = data.users.page;
  } else {
    query = local[kind].query;
    const needle = query.trim().toLowerCase();
    const matches = needle
      ? bucket.items.filter(
          (holder) =>
            holder.name.toLowerCase().includes(needle) ||
            holder.detail.toLowerCase().includes(needle),
        )
      : bucket.items;
    total = matches.length;
    const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));
    page = Math.min(local[kind].page, pageCount - 1);
    rows = matches.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
  }
  const setQuery = (next: string) => {
    if (kind === "users") data.users.setQuery(next);
    else setLocal((prev) => ({ ...prev, [kind]: { query: next, page: 0 } }));
  };
  const setPage = (next: number) => {
    if (kind === "users") data.users.setPage(next);
    else
      setLocal((prev) => ({ ...prev, [kind]: { ...prev[kind], page: next } }));
  };
  const meta = KINDS[kind];

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <SegmentedControl
          aria-label="Holders"
          value={kind}
          onValueChange={setPicked}
          options={kinds.map((each) => ({
            value: each,
            label: data[each].loaded
              ? `${KINDS[each].label} ${data[each].total}`
              : KINDS[each].label,
          }))}
        />
        {(bucket.total > 0 || query) && (
          <FilterBar
            className="min-w-0 flex-1"
            search={{
              value: query,
              onChange: setQuery,
              placeholder: meta.placeholder,
              loading: kind === "users" && data.users.pending,
            }}
            categories={[]}
          />
        )}
      </div>
      {!bucket.loaded ? (
        <Card className="space-y-3">
          <Skeleton className="h-4 w-48" />
          <Skeleton className="h-4 w-40" />
        </Card>
      ) : (
        <RowList
          aria-label={meta.label}
          empty={query ? `No ${meta.singular} matches "${query}".` : meta.empty}
        >
          {rows.map((holder) => (
            <RowListItem
              key={holder.id}
              href={holder.href}
              icon={
                kind === "users" ? (
                  <Avatar
                    size="sm"
                    src={holder.image}
                    alt=""
                    fallback={<UserRound aria-hidden className="size-3" />}
                  />
                ) : (
                  <meta.icon aria-hidden />
                )
              }
              title={holder.name}
              description={holder.detail || undefined}
              trailing={holder.disabled ? <Chip>Disabled</Chip> : null}
            />
          ))}
        </RowList>
      )}
      {total > PAGE_SIZE && (
        <Pagination
          total={total}
          pageIndex={page}
          pageSize={PAGE_SIZE}
          noun={`${meta.singular}s`}
          onChange={({ pageIndex }) => setPage(pageIndex)}
        />
      )}
    </div>
  );
}

// === Internal helpers

const PAGE_SIZE = 20;
const ORDER: Kind[] = ["teams", "users", "accounts"];

const KINDS = {
  teams: {
    label: "Teams",
    singular: "team",
    icon: UsersRound,
    empty: "No team passes this role on.",
    placeholder: "Search teams",
  },
  users: {
    label: "People",
    singular: "person",
    icon: UserRound,
    empty: "Nobody holds this role directly.",
    placeholder: "Search people",
  },
  accounts: {
    label: "Service accounts",
    singular: "service account",
    icon: Bot,
    empty: "No service account acts with this role.",
    placeholder: "Search service accounts",
  },
} as const;

type Holder = {
  id: string;
  name: string;
  /** A team's description, a person's email. */
  detail: string;
  image?: string | null;
  disabled?: boolean;
  href: string;
};

type Bucket = {
  items: Holder[];
  total: number;
  /** The first answer came, so counts and rows mean something. */
  loaded: boolean;
  /** The reader may list this kind at all. */
  readable: boolean;
};

function useHolders(role: Role) {
  const [page, setPage] = useState(0);
  const [query, setQuery] = useState("");
  // Each list has its own read permission; a role page needs none of them.
  const { data: canReadTeams } = useHasPermissions({ team: ["read"] });
  const { data: canReadMembers } = useHasPermissions({ member: ["read"] });
  const { data: canReadAccounts } = useHasPermissions({
    serviceAccount: ["read"],
  });
  const teams = useTeams({
    includeRelations: false,
    enabled: canReadTeams === true,
  });
  const accounts = useServiceAccounts();
  const members = useMembersPaginated(
    {
      limit: PAGE_SIZE,
      offset: page * PAGE_SIZE,
      role: role.role,
      name: query || undefined,
    },
    { enabled: canReadMembers === true },
  );
  // A list that answered stays on screen while a search reloads it.
  const loaded = useRef({ teams: false, users: false, accounts: false });
  if (canReadTeams && !teams.isPending) loaded.current.teams = true;
  if (canReadMembers && !members.isPending) loaded.current.users = true;
  if (canReadAccounts && !accounts.isPending) loaded.current.accounts = true;
  // The server counts only people matching the search; the count shown
  // is the one without it, remembered from the last plain answer.
  const allUsers = useRef(0);
  if (!query && members.data) allUsers.current = members.data.pagination.total;

  const teamHolders: Holder[] = (teams.data ?? [])
    .filter((team) => team.roles?.includes(role.role))
    .map((team) => ({
      id: team.id,
      name: team.name,
      detail: team.description || "",
      href: `/next/settings/teams/${team.id}`,
    }));
  const accountHolders: Holder[] = (accounts.data ?? [])
    .filter((account) => account.role.split(",").includes(role.role))
    .map((account) => ({
      id: account.id,
      name: account.name,
      detail: "",
      disabled: account.disabled,
      href: `/next/settings/service-accounts/${account.id}`,
    }));
  return {
    teams: {
      items: teamHolders,
      total: teamHolders.length,
      loaded: loaded.current.teams,
      readable: canReadTeams === true,
    } satisfies Bucket,
    users: {
      items: (members.data?.data ?? []).map((member) => ({
        id: member.id,
        name: member.name || member.email,
        detail: member.name ? member.email : "",
        image: member.image,
        href: `/next/settings/users?search=${encodeURIComponent(member.email)}`,
      })),
      total: allUsers.current,
      matching: members.data?.pagination.total ?? 0,
      pending: members.isFetching,
      loaded: loaded.current.users,
      readable: canReadMembers === true,
      page,
      setPage,
      query,
      setQuery: (next: string) => {
        setQuery(next);
        setPage(0);
      },
    },
    accounts: {
      items: accountHolders,
      total: accountHolders.length,
      loaded: loaded.current.accounts,
      readable: canReadAccounts === true,
    } satisfies Bucket,
  };
}
