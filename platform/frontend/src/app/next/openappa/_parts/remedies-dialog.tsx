"use client";

import { Search, TriangleAlert } from "lucide-react";
import { useState } from "react";
import { batteryDisplayName } from "@/app/openappa/_parts/battery-display-name";
import { policyLineHref } from "@/app/openappa/_parts/policy-line-href";
import {
  coverChips,
  groupBySource,
  isWired,
} from "@/app/openappa/_parts/remedies.utils";
import { Chip } from "@/components/kit/chip";
import { Dialog } from "@/components/kit/dialog";
import { Input } from "@/components/kit/field";
import { RowList } from "@/components/kit/row-list";
import { SegmentedControl } from "@/components/kit/segmented-control";
import Link from "@/components/link";
import type { RemediesView, Remedy } from "@/lib/openappa-remedies.query";
import { formatRelativeTimeFromNow } from "@/lib/utils/date-time";

export type RemedyFilter = "all" | "authority" | "sanitizer" | "unwired";

const FILTER_LABELS: Record<RemedyFilter, string> = {
  all: "All",
  authority: "Authorities",
  sanitizer: "Sanitizers",
  unwired: "Not wired",
};

/**
 * Every authority and sanitizer the policy declares, grouped by the file
 * that declares it, with what each may unblock and when it was last used.
 */
export function RemediesDialog({
  view,
  filter,
  onClose,
}: {
  view: RemediesView;
  /** The filter to open on; null keeps the dialog closed. */
  filter: RemedyFilter | null;
  onClose: () => void;
}) {
  return (
    <Dialog
      open={filter !== null}
      onOpenChange={(open) => !open && onClose()}
      title="Authorities and sanitizers"
      size="xl"
      fixedHeight
    >
      {filter !== null && <RemediesList view={view} initialFilter={filter} />}
    </Dialog>
  );
}

function RemediesList({
  view,
  initialFilter,
}: {
  view: RemediesView;
  initialFilter: RemedyFilter;
}) {
  const [filter, setFilter] = useState(initialFilter);
  const [search, setSearch] = useState("");
  const all = [...view.authorities, ...view.sanitizers];
  const counts: Record<RemedyFilter, number> = {
    all: all.length,
    authority: view.authorities.length,
    sanitizer: view.sanitizers.length,
    unwired: all.filter((remedy) => !isWired(remedy)).length,
  };
  const needle = search.trim().toLowerCase();
  const shown = (remedy: Remedy) =>
    (filter === "all" ||
      (filter === "unwired" ? !isWired(remedy) : remedy.kind === filter)) &&
    (needle === "" ||
      [
        remedy.name,
        remedy.source.battery ?? "",
        ...coverChips(remedy).map((chip) => chip.value),
      ].some((text) => text.toLowerCase().includes(needle)));
  const sources = groupBySource(view);
  const groups = sources
    .map((group) => ({ ...group, remedies: group.remedies.filter(shown) }))
    .filter((group) => group.remedies.length > 0);
  const filters = (Object.keys(FILTER_LABELS) as RemedyFilter[]).filter(
    (key) => key !== "unwired" || counts.unwired > 0 || filter === key,
  );

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2">
        <Input
          aria-label="Search authorities and sanitizers"
          placeholder="Search by name, mark or battery"
          prefix={<Search aria-hidden className="size-4" />}
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          className="w-64"
        />
        <SegmentedControl
          aria-label="Show"
          value={filter}
          onValueChange={setFilter}
          options={filters.map((key) => ({
            value: key,
            label: `${FILTER_LABELS[key]} ${counts[key]}`,
          }))}
        />
      </div>
      {groups.length === 0 ? (
        <p className="py-8 text-center text-sm text-muted-foreground">
          Nothing matches.
        </p>
      ) : (
        groups.map((group) => (
          <section
            key={group.key}
            aria-label={
              group.battery ? batteryDisplayName(group.battery) : "Root policy"
            }
            className="flex flex-col gap-2"
          >
            {sources.length > 1 && (
              <h3 className="text-xs text-muted-foreground">
                {group.battery
                  ? `${batteryDisplayName(group.battery)} battery`
                  : "Root policy"}
              </h3>
            )}
            <RowList>
              {group.remedies.map((remedy) => (
                <RemedyRow key={remedy.name} remedy={remedy} />
              ))}
            </RowList>
          </section>
        ))
      )}
    </div>
  );
}

function RemedyRow({ remedy }: { remedy: Remedy }) {
  const chips = coverChips(remedy);
  return (
    <div className="flex flex-col gap-2 px-4 py-3">
      <div className="flex min-w-0 items-start gap-3">
        <div className="min-w-0 flex-1">
          <Link
            href={policyLineHref(remedy.source)}
            className="font-mono text-sm font-medium text-strong hover:underline"
          >
            {remedy.name}
          </Link>
          <p className="flex items-center gap-1 text-xs text-muted-foreground">
            <span>
              {remedy.kind === "authority" ? "Authority" : "Sanitizer"}
            </span>
            {!isWired(remedy) && (
              <span className="flex items-center gap-1 text-warning">
                <TriangleAlert aria-hidden className="size-3" />
                <span>not wired</span>
              </span>
            )}
          </p>
        </div>
        <p className="shrink-0 text-right text-xs whitespace-nowrap text-muted-foreground">
          {remedy.lastConsult
            ? `Used ${formatRelativeTimeFromNow(remedy.lastConsult.at).toLowerCase()}, ${remedy.lastConsult.outcome}`
            : "Never used"}
        </p>
      </div>
      {chips.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {chips.map((chip) => (
            <Chip key={`${chip.lock}:${chip.value}`} tone="muted">
              <span className="flex gap-1">
                <span className="font-mono text-muted-foreground">
                  {chip.lock}
                </span>
                <span className={chip.code ? "font-mono" : undefined}>
                  {chip.value}
                </span>
              </span>
            </Chip>
          ))}
        </div>
      )}
    </div>
  );
}
