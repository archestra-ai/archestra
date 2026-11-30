"use client";

import type { Permissions, ScopedResource } from "@archestra/shared";
import {
  AlertTriangle,
  AppWindow,
  ArrowRight,
  Bot,
  ChevronRight,
  ExternalLink,
  Globe,
  Loader2,
  Network,
  Puzzle,
  Search,
  Server,
  Sparkles,
  Trash2,
  Users,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { agentDetailHref } from "@/components/agent-pages/agent-page-config";
import { FormDialog } from "@/components/form-dialog";
import Link from "@/components/link";
import { RemoteUserSelect } from "@/components/remote-user-select";
import { Button } from "@/components/ui/button";
import { DialogBody, DialogStickyFooter } from "@/components/ui/dialog";
import {
  InlineNotice,
  InlineNoticeBody,
  InlineNoticeText,
} from "@/components/ui/inline-notice";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { a2aRemoteAgentDetailHref } from "@/lib/a2a-remote-agent-route";
import { useHasPermissions, useSession } from "@/lib/auth/auth.query";
import { useSubmitLock } from "@/lib/hooks/use-submit-lock";
import { useMemberOptionsReferences } from "@/lib/member-options.query";
import {
  type Member,
  type MemberOwnedResources,
  useMembersOwnedResources,
} from "@/lib/member.query";
import { useOrganization } from "@/lib/organization.query";
import { cn } from "@/lib/utils/tailwind";

/**
 * Confirms removing one member or several. Everything they share with others
 * moves to a new owner the admin picks (themselves by default); personal items
 * nobody else can access are deleted with them, listed by name with direct
 * links to inspect each item or view the full filtered list when counts grow
 * into the tens or hundreds.
 */
export function RemoveUserDialog({
  members,
  isPending,
  onConfirm,
  onOpenChange,
}: {
  /** The people to remove: never the signed-in user, who cannot be removed. */
  members: Member[];
  isPending: boolean;
  onConfirm: (newOwnerId: string | undefined) => void;
  onOpenChange: (open: boolean) => void;
}) {
  const { data: session } = useSession();
  const currentUserId = session?.user.id ?? "";
  const removedIds = useMemo(
    () => members.map((member) => member.userId),
    [members],
  );
  const ownerNameByUserId = useMemo(
    () =>
      new Map(
        members.map((member) => [member.userId, member.name || member.email]),
      ),
    [members],
  );
  const owned = useMembersOwnedResources(removedIds);
  const canReadAllByKind = useCanReadAllOwnedKinds();

  const single = members.length === 1 ? members[0] : null;
  // "Ada Lovelace" for one person, "3 users" for several.
  const who = single ? single.name || single.email : `${members.length} users`;
  const shared = useMemo(() => owned.data?.shared ?? [], [owned.data?.shared]);
  const personal = useMemo(
    () => owned.data?.personal ?? [],
    [owned.data?.personal],
  );
  const hasShared = shared.length > 0;
  const personalTotal = personal.reduce((sum, entry) => sum + entry.count, 0);
  const totalResources = shared.length + personalTotal;

  // Start on the organization's configured new owner, else on you; never on
  // someone who is being removed, which would be invalid from the first
  // render.
  const { data: organization } = useOrganization();
  const defaultOwnerId =
    [organization?.departingMemberOwnerId, currentUserId].find(
      (candidate) => candidate && !removedIds.includes(candidate),
    ) ?? "";
  const [pickedOwnerId, setNewOwnerId] = useState<string | null>(null);
  const newOwnerId = pickedOwnerId ?? defaultOwnerId;

  const ownerLookup = useMemberOptionsReferences({
    ids: newOwnerId && newOwnerId !== currentUserId ? [newOwnerId] : [],
  });
  const pickedRow = ownerLookup.data?.find((row) => row.id === newOwnerId);
  const ownerName = !newOwnerId
    ? "the new owner"
    : newOwnerId === currentUserId
      ? "you"
      : pickedRow?.name || pickedRow?.email || "the new owner";
  const pickedMember = removedIds.includes(newOwnerId);
  const canConfirm =
    !isPending &&
    !owned.isPending &&
    (!hasShared || (!!newOwnerId && !pickedMember));
  const submitOnce = useSubmitLock(isPending);
  const [confirmMinWidth, setConfirmMinWidth] = useState<number | undefined>(
    undefined,
  );

  const [filterQuery, setFilterQuery] = useState("");
  const normalizedQuery = filterQuery.trim().toLowerCase();
  const isFiltering = normalizedQuery.length > 0;

  const sharedGroups = useMemo(() => groupSharedByKind(shared), [shared]);
  const filteredSharedGroups = useMemo(() => {
    if (!isFiltering) return sharedGroups;
    return sharedGroups
      .map(
        ([kind, items]) =>
          [
            kind,
            items.filter((item) =>
              item.name.toLowerCase().includes(normalizedQuery),
            ),
          ] as const,
      )
      .filter(([, items]) => items.length > 0);
  }, [isFiltering, normalizedQuery, sharedGroups]);

  const filteredPersonalGroups = useMemo(() => {
    if (!isFiltering) return personal;
    return personal
      .map((entry) => {
        const items = entry.items ?? [];
        // When legacy/partial data carries no item names, match on the kind label.
        if (items.length === 0) {
          const label = KIND_LABELS[entry.kind].many.toLowerCase();
          return label.includes(normalizedQuery) ? entry : null;
        }
        const matched = items.filter((item) =>
          item.name.toLowerCase().includes(normalizedQuery),
        );
        return matched.length > 0 ? { ...entry, items: matched } : null;
      })
      .filter((entry): entry is NonNullable<typeof entry> => entry !== null);
  }, [isFiltering, normalizedQuery, personal]);

  const allGroupKeys = useMemo(
    () => [
      ...sharedGroups.map(([kind]) => `shared:${kind}`),
      ...personal.map((entry) => `personal:${entry.kind}`),
    ],
    [personal, sharedGroups],
  );
  // Small lists open immediately so 1–6 items need zero extra clicks to read;
  // larger lists collapse by kind so tens or hundreds of items stay scannable.
  const defaultExpanded = totalResources <= AUTO_EXPAND_RESOURCE_LIMIT;
  const [openGroups, setOpenGroups] = useState<Record<string, boolean>>({});
  useEffect(() => {
    setOpenGroups((prev) => {
      const next: Record<string, boolean> = {};
      for (const key of allGroupKeys) {
        next[key] = prev[key] ?? defaultExpanded;
      }
      return next;
    });
  }, [allGroupKeys, defaultExpanded]);

  const isGroupOpen = (key: string) =>
    isFiltering || (openGroups[key] ?? defaultExpanded);
  const toggleGroup = (key: string) => {
    if (isFiltering) return;
    setOpenGroups((prev) => ({
      ...prev,
      [key]: !(prev[key] ?? defaultExpanded),
    }));
  };
  const allExpanded =
    allGroupKeys.length > 0 &&
    allGroupKeys.every((key) => openGroups[key] ?? defaultExpanded);
  const toggleAllGroups = () => {
    const target = !allExpanded;
    const next: Record<string, boolean> = {};
    for (const key of allGroupKeys) next[key] = target;
    setOpenGroups(next);
  };

  const showFilterBar = totalResources >= SHOW_FILTER_RESOURCE_THRESHOLD;
  const hasVisibleMatches =
    filteredSharedGroups.length > 0 || filteredPersonalGroups.length > 0;

  return (
    <FormDialog
      open
      onOpenChange={(next) => {
        if (!isPending) onOpenChange(next);
      }}
      title={`Remove ${who}`}
      description={
        single
          ? `${who} loses access to this organization immediately.`
          : `These ${members.length} users lose access to this organization immediately.`
      }
      size="medium"
      className="sm:max-w-xl"
    >
      <DialogBody className="space-y-4">
        {hasShared && (
          <div className="space-y-1.5">
            <Label>New owner for shared resources</Label>
            <p className="text-muted-foreground text-xs">
              <span>
                Receives edit and management access. People and teams who use
                these items today keep their access.
              </span>
            </p>
            <RemoteUserSelect
              source="members"
              value={newOwnerId}
              onValueChange={setNewOwnerId}
              placeholder="Choose a member"
              ariaLabel="New owner"
              className="w-full"
              excludeIds={removedIds}
              pinnedOption={
                session && !removedIds.includes(currentUserId)
                  ? {
                      value: currentUserId,
                      label: `You (${session.user.name})`,
                    }
                  : undefined
              }
            />
            {pickedMember && (
              <p className="text-destructive text-xs">
                <span>
                  {single
                    ? `Choose someone other than ${who}.`
                    : "Choose someone you are not removing."}
                </span>
              </p>
            )}
          </div>
        )}

        {owned.isPending && (
          <div className="flex items-center gap-2 py-1 text-muted-foreground text-sm">
            <Loader2 className="size-4 shrink-0 animate-spin" />
            <span>Checking owned resources…</span>
          </div>
        )}

        {owned.isError && (
          <InlineNotice variant="warning" size="sm">
            <AlertTriangle />
            <InlineNoticeBody>
              <span className="font-medium">
                Couldn&apos;t load owned resources
              </span>
              <InlineNoticeText>
                Shared items will move to you; personal items only they could
                access will be deleted.
              </InlineNoticeText>
            </InlineNoticeBody>
          </InlineNotice>
        )}

        {!owned.isPending && !owned.isError && totalResources === 0 && (
          <p className="text-muted-foreground text-sm">
            <span>
              {single
                ? `${who} doesn't own any agents, skills, apps, or MCP servers in this organization.`
                : "None of these users own agents, skills, apps, or MCP servers in this organization."}
            </span>
          </p>
        )}

        {totalResources > 0 && (
          <div>
            {showFilterBar && (
              <div className="sticky top-0 z-10 -mx-1 flex items-center gap-2 bg-background px-1 pb-2.5">
                <div className="relative min-w-0 flex-1">
                  <Search
                    className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
                    aria-hidden="true"
                  />
                  <Input
                    value={filterQuery}
                    onChange={(event) => setFilterQuery(event.target.value)}
                    placeholder="Filter affected resources by name…"
                    aria-label="Filter affected resources"
                    className="pl-8"
                  />
                </div>
                {allGroupKeys.length > 1 && !isFiltering && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    aria-expanded={allExpanded}
                    onClick={toggleAllGroups}
                  >
                    <span>{allExpanded ? "Collapse all" : "Expand all"}</span>
                  </Button>
                )}
              </div>
            )}

            <div className="overflow-hidden rounded-lg border bg-card">
              {!hasVisibleMatches && (
                <p className="px-3.5 py-4 text-center text-muted-foreground text-sm">
                  <span>{`No matching resources for "${filterQuery.trim()}".`}</span>
                </p>
              )}

              {filteredSharedGroups.length > 0 && (
                <section className="min-w-0">
                  <div className="flex items-center justify-between gap-2 border-b bg-muted/30 px-3.5 py-2.5">
                    <div className="flex min-w-0 items-center gap-2 text-sm font-medium text-foreground">
                      <ArrowRight
                        className="size-4 shrink-0 text-muted-foreground"
                        aria-hidden="true"
                      />
                      <span className="truncate" key={ownerName}>
                        Moves to{" "}
                        <span className="font-semibold">{ownerName}</span>
                      </span>
                    </div>
                    <span className="shrink-0 text-muted-foreground text-xs tabular-nums">
                      {formatItemCount(shared.length)}
                    </span>
                  </div>

                  <div className="divide-y">
                    {filteredSharedGroups.map(([kind, items]) => {
                      const groupKey = `shared:${kind}`;
                      const canInspect = canReadAllByKind[kind];
                      const listHref = ownedListHref(kind, removedIds);
                      return (
                        <details
                          key={kind}
                          open={isGroupOpen(groupKey)}
                          className="group/kind"
                        >
                          <summary
                            onClick={(event) => {
                              event.preventDefault();
                              toggleGroup(groupKey);
                            }}
                            className="flex cursor-pointer list-none items-center gap-2 px-3.5 py-2 text-xs hover:bg-muted/40 [&::-webkit-details-marker]:hidden"
                          >
                            <ChevronRight
                              className="size-3.5 shrink-0 text-muted-foreground transition-transform duration-150 group-open/kind:rotate-90"
                              aria-hidden="true"
                            />
                            <KindIcon kind={kind} />
                            <span className="font-medium text-foreground">
                              {items.length === 1
                                ? KIND_LABELS[kind].one
                                : KIND_LABELS[kind].many}
                            </span>
                            <span className="text-muted-foreground tabular-nums">
                              ({items.length})
                            </span>
                            {canInspect && (
                              <Link
                                href={listHref}
                                target="_blank"
                                rel="noopener noreferrer"
                                onClick={(event) => event.stopPropagation()}
                                className="ml-auto inline-flex items-center gap-1 text-muted-foreground hover:text-foreground hover:underline"
                              >
                                <span>{`View in ${KIND_LABELS[kind].nav}`}</span>
                                <ExternalLink
                                  className="size-3 shrink-0"
                                  aria-hidden="true"
                                />
                              </Link>
                            )}
                          </summary>
                          <ul className="divide-y divide-border/50 border-t bg-background/40">
                            {items.map((item) => {
                              const ownerLabel =
                                !single && item.ownerId
                                  ? ownerNameByUserId.get(item.ownerId)
                                  : undefined;
                              return (
                                <li
                                  key={item.id}
                                  className="flex items-center justify-between gap-3 py-2 pr-3.5 pl-9 text-sm"
                                >
                                  <div className="flex min-w-0 flex-1 items-center gap-1.5">
                                    <ResourceItemName
                                      kind={kind}
                                      id={item.id}
                                      name={item.name}
                                      removedIds={removedIds}
                                      canInspect={canInspect}
                                    />
                                    {ownerLabel && (
                                      <span className="shrink-0 text-muted-foreground text-xs">
                                        {`· ${ownerLabel}`}
                                      </span>
                                    )}
                                  </div>
                                  <span className="flex shrink-0 items-center gap-1 text-muted-foreground text-xs">
                                    <Users
                                      className="size-3 shrink-0"
                                      aria-hidden="true"
                                    />
                                    <span>
                                      {describeSharedWith(item.sharedWith)}
                                    </span>
                                  </span>
                                </li>
                              );
                            })}
                          </ul>
                        </details>
                      );
                    })}
                  </div>
                </section>
              )}

              {filteredPersonalGroups.length > 0 && (
                <section
                  className={cn(
                    "min-w-0",
                    filteredSharedGroups.length > 0 && "border-t",
                  )}
                >
                  <div className="border-b bg-destructive/[0.04] px-3.5 py-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-2 text-sm font-medium text-foreground">
                        <Trash2
                          className="size-4 shrink-0 text-destructive"
                          aria-hidden="true"
                        />
                        <span>Deleted permanently</span>
                      </div>
                      <span className="shrink-0 font-medium text-destructive text-xs tabular-nums">
                        {formatItemCount(personalTotal)}
                      </span>
                    </div>
                    <p className="mt-1 pl-6 text-muted-foreground text-xs">
                      <span>
                        {single
                          ? `Private to ${who} and not shared with anyone else. Share an item first if you want to keep it.`
                          : "Private to the users you are removing and not shared with anyone else. Share an item first if you want to keep it."}
                      </span>
                    </p>
                  </div>

                  <div className="divide-y">
                    {filteredPersonalGroups.map((entry) => {
                      const groupKey = `personal:${entry.kind}`;
                      const items = entry.items ?? [];
                      const canInspect = canReadAllByKind[entry.kind];
                      const listHref = ownedListHref(entry.kind, removedIds);
                      const hasOverflow =
                        !isFiltering &&
                        items.length > 0 &&
                        entry.count > items.length;
                      return (
                        <details
                          key={entry.kind}
                          open={isGroupOpen(groupKey)}
                          className="group/kind"
                        >
                          <summary
                            onClick={(event) => {
                              event.preventDefault();
                              toggleGroup(groupKey);
                            }}
                            className="flex cursor-pointer list-none items-center gap-2 px-3.5 py-2 text-xs hover:bg-muted/40 [&::-webkit-details-marker]:hidden"
                          >
                            <ChevronRight
                              className="size-3.5 shrink-0 text-muted-foreground transition-transform duration-150 group-open/kind:rotate-90"
                              aria-hidden="true"
                            />
                            <KindIcon kind={entry.kind} />
                            <span className="font-medium text-foreground">
                              {entry.count === 1
                                ? KIND_LABELS[entry.kind].one
                                : KIND_LABELS[entry.kind].many}
                            </span>
                            <span className="text-muted-foreground tabular-nums">
                              (
                              {isFiltering && items.length > 0
                                ? `${items.length} of ${entry.count}`
                                : entry.count}
                              )
                            </span>
                            {canInspect && (
                              <Link
                                href={listHref}
                                target="_blank"
                                rel="noopener noreferrer"
                                onClick={(event) => event.stopPropagation()}
                                className="ml-auto inline-flex items-center gap-1 text-muted-foreground hover:text-foreground hover:underline"
                              >
                                <span>{`View in ${KIND_LABELS[entry.kind].nav}`}</span>
                                <ExternalLink
                                  className="size-3 shrink-0"
                                  aria-hidden="true"
                                />
                              </Link>
                            )}
                          </summary>
                          {items.length > 0 && (
                            <ul className="divide-y divide-border/50 border-t bg-background/40">
                              {items.map((item) => {
                                const ownerLabel =
                                  !single && item.ownerId
                                    ? ownerNameByUserId.get(item.ownerId)
                                    : undefined;
                                return (
                                  <li
                                    key={item.id}
                                    className="flex items-center justify-between gap-3 py-2 pr-3.5 pl-9 text-sm"
                                  >
                                    <div className="flex min-w-0 flex-1 items-center gap-1.5">
                                      <ResourceItemName
                                        kind={entry.kind}
                                        id={item.id}
                                        name={item.name}
                                        removedIds={removedIds}
                                        canInspect={canInspect}
                                      />
                                    </div>
                                    {ownerLabel && (
                                      <span className="shrink-0 text-muted-foreground text-xs">
                                        {ownerLabel}
                                      </span>
                                    )}
                                  </li>
                                );
                              })}
                              {hasOverflow && (
                                <li className="flex items-center justify-between gap-2 bg-muted/20 py-2 pr-3.5 pl-9 text-muted-foreground text-xs">
                                  <span>
                                    {`Showing first ${items.length} of ${entry.count}`}
                                  </span>
                                  {canInspect && (
                                    <Link
                                      href={listHref}
                                      target="_blank"
                                      rel="noopener noreferrer"
                                      className="inline-flex items-center gap-1 font-medium text-foreground hover:underline"
                                    >
                                      <span>{`View all ${entry.count} in ${KIND_LABELS[entry.kind].nav}`}</span>
                                      <ExternalLink
                                        className="size-3 shrink-0"
                                        aria-hidden="true"
                                      />
                                    </Link>
                                  )}
                                </li>
                              )}
                            </ul>
                          )}
                        </details>
                      );
                    })}
                  </div>
                </section>
              )}
            </div>
          </div>
        )}
      </DialogBody>
      <DialogStickyFooter className="mt-0">
        <Button
          type="button"
          variant="outline"
          disabled={isPending}
          onClick={() => onOpenChange(false)}
        >
          Cancel
        </Button>
        <Button
          type="button"
          variant="destructive"
          disabled={!canConfirm}
          style={
            isPending && confirmMinWidth
              ? { minWidth: confirmMinWidth }
              : undefined
          }
          onClick={(event) => {
            if (!canConfirm) return;
            setConfirmMinWidth(event.currentTarget.offsetWidth || undefined);
            submitOnce(() => onConfirm(hasShared ? newOwnerId : undefined));
          }}
        >
          {isPending
            ? "Removing..."
            : single
              ? "Remove user"
              : `Remove ${members.length} users`}
        </Button>
      </DialogStickyFooter>
    </FormDialog>
  );
}

// ===================================================================
// Internal helpers
// ===================================================================

type OwnedKind = MemberOwnedResources["personal"][number]["kind"];
type SharedItem = MemberOwnedResources["shared"][number];

/** Auto-expand category disclosures when total affected items fit comfortably. */
const AUTO_EXPAND_RESOURCE_LIMIT = 6;
/** Offer inline search + Expand/Collapse all once the list reaches a dozen-scale. */
const SHOW_FILTER_RESOURCE_THRESHOLD = 8;

function useCanReadAllOwnedKinds(): Record<OwnedKind, boolean> {
  const agent = useHasPermissions({ agent: ["read"] } as Permissions, "*");
  const mcpGateway = useHasPermissions(
    { mcpGateway: ["read"] } as Permissions,
    "*",
  );
  const skill = useHasPermissions({ skill: ["read"] } as Permissions, "*");
  const plugin = useHasPermissions({ plugin: ["read"] } as Permissions, "*");
  const catalog = useHasPermissions(
    { mcpRegistry: ["read"] } as Permissions,
    "*",
  );
  const app = useHasPermissions({ app: ["read"] } as Permissions, "*");
  const remoteAgent = useHasPermissions(
    { externalAgent: ["read"] } as Permissions,
    "*",
  );
  return {
    agent: !!agent.data,
    mcpGateway: !!mcpGateway.data,
    skill: !!skill.data,
    plugin: !!plugin.data,
    catalog: !!catalog.data,
    app: !!app.data,
    remoteAgent: !!remoteAgent.data,
  };
}

function ResourceItemName({
  kind,
  id,
  name,
  removedIds,
  canInspect,
}: {
  kind: OwnedKind;
  id: string;
  name: string;
  removedIds: string[];
  canInspect: boolean;
}) {
  if (!canInspect) {
    return (
      <span className="min-w-0 truncate font-medium text-foreground">
        {name}
      </span>
    );
  }
  return (
    <Link
      href={resourceDetailHref(kind, id, removedIds)}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={`Inspect ${name} (opens in a new tab)`}
      className="group/item inline-flex min-w-0 max-w-full items-center gap-1.5 font-medium text-foreground underline-offset-4 hover:underline focus-visible:underline"
    >
      <span className="truncate">{name}</span>
      <ExternalLink
        className="size-3 shrink-0 text-muted-foreground opacity-70 transition-opacity group-hover/item:opacity-100"
        aria-hidden="true"
      />
    </Link>
  );
}

function KindIcon({ kind }: { kind: OwnedKind }) {
  const Icon = KIND_ICONS[kind];
  return (
    <Icon
      className="size-3.5 shrink-0 text-muted-foreground"
      aria-hidden="true"
    />
  );
}

function groupSharedByKind(items: SharedItem[]): [OwnedKind, SharedItem[]][] {
  const groups = new Map<OwnedKind, SharedItem[]>();
  for (const item of items) {
    const list = groups.get(item.kind) ?? [];
    list.push(item);
    groups.set(item.kind, list);
  }
  return [...groups.entries()];
}

function formatItemCount(count: number): string {
  return `${count} ${count === 1 ? "item" : "items"}`;
}

function ownedListHref(kind: OwnedKind, ownerUserIds: string[]): string {
  const params = new URLSearchParams({
    access: "mine,shared,org,others",
    owner: ownerUserIds.join(","),
  });
  return `${KIND_BASE_PATHS[kind]}?${params.toString()}`;
}

function resourceDetailHref(
  kind: OwnedKind,
  id: string,
  ownerUserIds: string[],
): string {
  switch (kind) {
    case "agent":
      return agentDetailHref("agent", id);
    case "mcpGateway":
      return agentDetailHref("mcp_gateway", id);
    case "skill":
      return `/skills/${encodeURIComponent(id)}`;
    case "plugin":
      return `/plugins/${encodeURIComponent(id)}`;
    case "catalog":
      return `/mcp/registry/${encodeURIComponent(id)}`;
    case "app": {
      const params = new URLSearchParams({
        access: "mine,shared,org,others",
        owner: ownerUserIds.join(","),
        settings: id,
      });
      return `/apps?${params.toString()}`;
    }
    case "remoteAgent":
      return a2aRemoteAgentDetailHref(id);
  }
}

function describeSharedWith(sharedWith: SharedItem["sharedWith"]): string {
  if (sharedWith.organization) return "Everyone";
  const parts = [...sharedWith.teams];
  if (sharedWith.people > 0)
    parts.push(
      `${sharedWith.people} ${sharedWith.people === 1 ? "person" : "people"}`,
    );
  if (parts.length > 0) return parts.join(", ");
  // Shared only with people who leave in the same removal: it still moves to
  // the new owner, and nobody who stays is counted as using it.
  return sharedWith.leavingPeople > 0
    ? "Only people you are removing"
    : "Others";
}

const KIND_BASE_PATHS: Record<OwnedKind, string> = {
  agent: "/agents",
  mcpGateway: "/mcp/gateways",
  skill: "/skills",
  plugin: "/plugins",
  catalog: "/mcp/registry",
  app: "/apps",
  remoteAgent: "/agents",
};

const KIND_LABELS: Record<
  OwnedKind,
  { one: string; many: string; nav: string; resource: ScopedResource }
> = {
  agent: {
    one: "Agent",
    many: "Agents",
    nav: "Agents",
    resource: "agent",
  },
  mcpGateway: {
    one: "MCP gateway",
    many: "MCP gateways",
    nav: "MCP Gateways",
    resource: "mcpGateway",
  },
  skill: {
    one: "Skill",
    many: "Skills",
    nav: "Skills",
    resource: "skill",
  },
  plugin: {
    one: "Plugin",
    many: "Plugins",
    nav: "Plugins",
    resource: "plugin",
  },
  catalog: {
    one: "MCP server",
    many: "MCP servers",
    nav: "MCP Registry",
    resource: "mcpRegistry",
  },
  app: {
    one: "App",
    many: "Apps",
    nav: "Apps",
    resource: "app",
  },
  remoteAgent: {
    one: "Remote agent",
    many: "Remote agents",
    nav: "Agents",
    resource: "externalAgent",
  },
};

const KIND_ICONS: Record<OwnedKind, typeof Bot> = {
  agent: Bot,
  mcpGateway: Network,
  skill: Sparkles,
  plugin: Puzzle,
  catalog: Server,
  app: AppWindow,
  remoteAgent: Globe,
};
