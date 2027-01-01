"use client";

import { E2eTestId } from "@archestra/shared";
import { useQueryClient } from "@tanstack/react-query";
import {
  Building2,
  Laptop,
  Pencil,
  PlugZap,
  ScrollText,
  Trash2,
  UserRound,
  Users,
} from "lucide-react";
import { type ReactNode, useState } from "react";
import { Button } from "@/components/kit/button";
import { Checkbox } from "@/components/kit/checkbox";
import { Chip } from "@/components/kit/chip";
import { FilterBar, FilterSingleChoice } from "@/components/kit/filter-bar";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuTrigger,
} from "@/components/kit/menu";
import {
  ROW_ACTION_CLASS,
  RowList,
  RowListAdd,
  RowListItem,
} from "@/components/kit/row-list";
import { SelectionAction, SelectionBar } from "@/components/kit/selection-bar";
import { Tooltip } from "@/components/kit/tooltip";
import Link from "@/components/link";
import { useReloadMcpServerTools } from "@/lib/mcp/mcp-server.query";
import { batteryMatchesQueryKey } from "@/lib/openappa-batteries.query";
import { formatRelativeTimeFromNow } from "@/lib/utils/date-time";
import { cn } from "@/lib/utils/tailwind";
import {
  type ConnectionFilter,
  matchesConnectionFilter,
  matchesConnectionSearch,
} from "./connection-filters";

/** One credential, installation or device, ready to draw. */
export interface ConnectionListRow {
  id: string;
  owner: string;
  isYou: boolean;
  scope: "personal" | "team" | "org";
  addedAt: string;
  /** Who created a shared one; null for a personal one. */
  createdBy: string | null;
  needsSignIn: boolean;
  /** Where a desktop MCP server stands on that person's device. */
  deviceState: string | null;
  status: {
    label: string;
    tone: "success" | "warning" | "destructive" | "info" | "neutral";
    /** Where the chip leads, if anywhere. */
    href?: string;
  } | null;
  /** Why it does not work, opened under the row. */
  problem: ReactNode | null;
  /** The one thing that gets it working again; always visible. */
  fix: { label: string; run: () => void; disabledReason?: string } | null;
  /** Asks the live server over this connection; null when it can't be. */
  test: {
    name: string;
    catalogId: string;
    /** Changes when the server is saved, which makes an answer stale. */
    version: string;
    /** Where the tools it found are listed. */
    toolsHref?: string;
    /** What a failed test opens under the row. */
    failure: (message: string) => ReactNode;
  } | null;
  logs: { podName: string; open: () => void } | null;
  editArguments: (() => void) | null;
  /** Null when the viewer may not remove it. */
  remove: { label: string; run: () => void } | null;
}

/** One way to add a connection. */
interface ConnectionAdd {
  label: string;
  description?: string;
  /** Why it can't be done now. */
  reason?: string | null;
  run: () => void;
}

/**
 * Who a server is connected or installed for, as one list: a row each, with
 * the ways to add another at its foot. A list this long
 * (`CONNECTION_TOOLS_FROM`) can be searched and filtered, and rows that the
 * viewer may remove can be picked to remove together.
 */
export function ConnectionsList({
  noun,
  rows,
  leading,
  adds,
  adding,
  emptyText,
  busy,
  selectable,
  bulkLabel,
  onBulkRemove,
}: {
  noun: "credential" | "installation" | "device";
  rows: ConnectionListRow[];
  /** A row above the connections, such as which account agents use. */
  leading?: ReactNode;
  adds: ConnectionAdd[];
  /** An install is running: says so on the add row. */
  adding: string | null;
  /** Said when nothing is there and nothing can be added. */
  emptyText: string | null;
  busy: boolean;
  /** Desktop installs are removed one person at a time. */
  selectable: boolean;
  bulkLabel: string;
  onBulkRemove: (rows: ConnectionListRow[], onDone: () => void) => void;
}) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<ConnectionFilter>("all");
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [shown, setShown] = useState(CONNECTION_ROWS_SHOWN);

  const showTools = rows.length >= CONNECTION_TOOLS_FROM;
  const matching = showTools
    ? rows.filter((row) => {
        const connection = {
          owner: row.owner,
          createdBy: row.createdBy,
          needsSignIn: row.needsSignIn,
          shared: row.scope !== "personal",
        };
        return (
          matchesConnectionFilter(connection, filter) &&
          matchesConnectionSearch(connection, query)
        );
      })
    : rows;
  const removable = selectable ? matching.filter((row) => row.remove) : [];
  const canSelect = selectable && rows.filter((row) => row.remove).length > 1;
  // Read from the live rows, so one removed elsewhere drops out.
  const chosen = rows.filter((row) => row.remove && selectedIds.has(row.id));
  const clear = () => setSelectedIds(new Set());
  const toggle = (id: string) =>
    setSelectedIds((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const selectionBar =
    chosen.length > 0 ? (
      <SelectionBar count={chosen.length} onClear={clear}>
        {removable.some((row) => !selectedIds.has(row.id)) && (
          <Button
            type="button"
            variant="ghost"
            onClick={() =>
              setSelectedIds(new Set(removable.map((row) => row.id)))
            }
          >
            Select all {removable.length}
          </Button>
        )}
        <SelectionAction
          destructive
          onClick={() => onBulkRemove(chosen, clear)}
        >
          <Trash2 />
          <span>{bulkLabel}</span>
        </SelectionAction>
      </SelectionBar>
    ) : null;
  const hasBothKinds =
    rows.some((row) => row.scope === "personal") &&
    rows.some((row) => row.scope !== "personal");

  return (
    <div className="flex flex-col gap-3">
      {showTools ? (
        <FilterBar
          search={{
            value: query,
            onChange: (value) => {
              setQuery(value);
              clear();
            },
            placeholder: "Search by owner or team",
          }}
          categories={[
            {
              id: "show",
              label: "Show",
              summary: FILTER_LABELS[filter],
              active: filter !== "all",
              onClear: () => setFilter("all"),
              panel: (
                <FilterSingleChoice
                  value={filter}
                  onChange={(value) => {
                    setFilter(value as ConnectionFilter);
                    clear();
                  }}
                  options={(
                    [
                      "all",
                      "needs-sign-in",
                      ...(hasBothKinds
                        ? (["personal", "shared"] as const)
                        : []),
                    ] as const
                  ).map((value) => ({ value, label: FILTER_LABELS[value] }))}
                />
              ),
            },
          ]}
          trailing={selectionBar}
        />
      ) : (
        selectionBar
      )}
      <RowList
        empty={
          rows.length > 0
            ? `No ${noun}s match.`
            : adds.length === 0
              ? emptyText
              : undefined
        }
        add={
          adds.length > 0 ? (
            <AddRow noun={noun} adds={adds} adding={adding} />
          ) : undefined
        }
      >
        {leading}
        {matching.slice(0, shown).map((row) => (
          <ConnectionRow
            key={row.id}
            row={row}
            busy={busy}
            selection={
              canSelect
                ? {
                    checked: selectedIds.has(row.id),
                    any: chosen.length > 0,
                    toggle: () => toggle(row.id),
                  }
                : null
            }
          />
        ))}
        {matching.length > shown && (
          <Button
            type="button"
            variant="ghost"
            className="h-12 w-full rounded-none text-muted-foreground"
            onClick={() => setShown((count) => count + CONNECTION_ROWS_SHOWN)}
          >
            Show {Math.min(CONNECTION_ROWS_SHOWN, matching.length - shown)} more
            of {matching.length - shown}
          </Button>
        )}
      </RowList>
    </div>
  );
}

// ===

/** A list this long gets a search and filters. */
const CONNECTION_TOOLS_FROM = 10;
/** How many rows are shown before "Show more". */
const CONNECTION_ROWS_SHOWN = 50;

const FILTER_LABELS: Record<ConnectionFilter, string> = {
  all: "All",
  "needs-sign-in": "Needs sign-in",
  personal: "Personal",
  shared: "Shared",
};

function ConnectionRow({
  row,
  busy,
  selection,
}: {
  row: ConnectionListRow;
  busy: boolean;
  selection: { checked: boolean; any: boolean; toggle: () => void } | null;
}) {
  const test = useConnectionTest(row);
  const status = test.status ?? row.status;
  const problem = test.problem ?? row.problem;
  const ScopeIcon = row.deviceState
    ? Laptop
    : row.scope === "team"
      ? Users
      : row.scope === "org"
        ? Building2
        : UserRound;
  return (
    <RowListItem
      data-testid={E2eTestId.CredentialRow}
      data-server-id={row.id}
      wrap
      handle={
        selection && (
          <span
            className={cn(
              "flex w-5 justify-end",
              !selection.any && ROW_ACTION_CLASS,
            )}
          >
            {row.remove && (
              <Checkbox
                aria-label={`Select ${row.owner}`}
                checked={selection.checked}
                onCheckedChange={selection.toggle}
              />
            )}
          </span>
        )
      }
      icon={<ScopeIcon aria-hidden />}
      title={
        <span className="flex min-w-0 items-center gap-2">
          <span
            className="min-w-0 truncate"
            data-testid={E2eTestId.CredentialOwner}
          >
            {row.owner}
          </span>
          {row.isYou && (
            <span className="shrink-0 font-normal text-muted-foreground">
              (you)
            </span>
          )}
          {row.needsSignIn ? (
            <Chip tone="warning" dot>
              Sign-in expired
            </Chip>
          ) : (
            status && (
              <Chip
                tone={status.tone}
                dot
                className={cn(status.href && "relative hover:underline")}
              >
                {status.href ? (
                  // The link covers the chip, its dot included.
                  <Link
                    href={status.href}
                    className="after:absolute after:inset-0 after:rounded-md"
                  >
                    {status.label}
                  </Link>
                ) : (
                  status.label
                )}
              </Chip>
            )
          )}
        </span>
      }
      description={
        <span className="min-w-0 truncate">
          {row.deviceState ?? (
            <>
              Added{" "}
              {formatRelativeTimeFromNow(row.addedAt, {
                strict: true,
                neverLabel: "—",
              })}
              {row.createdBy && <span> by {row.createdBy}</span>}
            </>
          )}
        </span>
      }
      trailing={
        row.fix || row.logs || row.editArguments || test.run ? (
          <>
            {row.editArguments && (
              <Button
                type="button"
                variant="ghost"
                className={ROW_ACTION_CLASS}
                onClick={row.editArguments}
              >
                <Pencil />
                <span>Edit arguments</span>
              </Button>
            )}
            {test.run && (
              <Button
                type="button"
                variant="ghost"
                className={ROW_ACTION_CLASS}
                disabled={test.isPending}
                onClick={test.run}
              >
                <PlugZap />
                <span>Test connection</span>
              </Button>
            )}
            {row.logs && (
              <Tooltip content={row.logs.podName}>
                <Button
                  type="button"
                  variant="ghost"
                  className={ROW_ACTION_CLASS}
                  onClick={row.logs.open}
                >
                  <ScrollText />
                  <span>Logs</span>
                </Button>
              </Tooltip>
            )}
            {row.fix && (
              <Tooltip content={row.fix.disabledReason}>
                <Button
                  type="button"
                  aria-disabled={row.fix.disabledReason ? true : undefined}
                  className={cn(row.fix.disabledReason && "opacity-50")}
                  onClick={() => {
                    if (!row.fix?.disabledReason) row.fix?.run();
                  }}
                >
                  {row.fix.label}
                </Button>
              </Tooltip>
            )}
          </>
        ) : undefined
      }
      details={problem ?? undefined}
      detailsLabel={problem ? `${row.owner} error` : undefined}
      onRemove={row.remove?.run}
      removeLabel={row.remove ? `${row.remove.label} ${row.owner}` : undefined}
      removeDisabled={busy}
      holdRemove={!row.remove}
    />
  );
}

/** Tests one row's connection, and says how it went as the row's status. */
function useConnectionTest({ id, test }: ConnectionListRow): {
  run: (() => void) | null;
  isPending: boolean;
  status: ConnectionListRow["status"];
  problem: ReactNode | null;
} {
  const queryClient = useQueryClient();
  const request = useReloadMcpServerTools({ quiet: true });
  const [testedVersion, setTestedVersion] = useState<string | null>(null);
  if (!test)
    return { run: null, isPending: false, status: null, problem: null };

  const { name, catalogId, version } = test;
  const isCurrent = testedVersion === version;
  const run = () => {
    setTestedVersion(version);
    request.mutate(
      { id, name, catalogId },
      {
        // Reading the tools attaches the batteries they stand for.
        onSuccess: () =>
          queryClient.invalidateQueries({
            queryKey: batteryMatchesQueryKey(catalogId),
          }),
      },
    );
  };
  const outcome = { run, isPending: request.isPending, problem: null };
  if (request.isPending) {
    return { ...outcome, status: { label: "Testing…", tone: "info" } };
  }
  if (isCurrent && request.isError) {
    return {
      ...outcome,
      status: { label: "Connection failed", tone: "destructive" },
      problem: test.failure(request.error.message),
    };
  }
  if (isCurrent && request.data) {
    const { created, updated, unchanged } = request.data;
    const count = created + updated + unchanged;
    return {
      ...outcome,
      status: {
        label: `Connected, ${count} ${count === 1 ? "tool" : "tools"}`,
        tone: "success",
        href: test.toolsHref,
      },
    };
  }
  return { ...outcome, status: null };
}

/** "+ Add credential": at once when there is one kind, a menu for more. */
function AddRow({
  noun,
  adds,
  adding,
}: {
  noun: string;
  adds: ConnectionAdd[];
  adding: string | null;
}) {
  if (adding) return <RowListAdd disabled>{adding}</RowListAdd>;
  if (adds.length === 1) {
    const [{ label, reason, run }] = adds;
    return (
      <Tooltip content={reason}>
        <RowListAdd
          aria-disabled={reason ? true : undefined}
          className={cn(reason && "opacity-50")}
          onClick={() => {
            if (!reason) run();
          }}
        >
          {label}
        </RowListAdd>
      </Tooltip>
    );
  }
  return (
    <Menu>
      <MenuTrigger asChild>
        <RowListAdd>Add {noun}</RowListAdd>
      </MenuTrigger>
      <MenuContent align="start">
        {adds.map((add) => (
          <MenuItem
            key={add.label}
            description={add.description}
            reason={add.reason}
            onSelect={add.run}
          >
            {add.label}
          </MenuItem>
        ))}
      </MenuContent>
    </Menu>
  );
}
