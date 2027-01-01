"use client";

import { ArrowDown, ArrowUp, ArrowUpDown } from "lucide-react";
import * as React from "react";

import { Button } from "@/components/kit/button";
import { Checkbox } from "@/components/kit/checkbox";
import { NoTooltips } from "@/components/kit/tooltip";
import Link from "@/components/link";
import { cn } from "@/lib/utils/tailwind";

/**
 * A list page's table, as parts: `TableCard` (the white card, a container
 * for column queries), `Table`, `TableHeader` with `Th`, `TableBody` with
 * `Tr` and `Td`, and the select column's `TableSelectAll` and
 * `TableRowSelect`. `TableEmpty` fills the card when a filter matches
 * nothing; `Pagination` (kit/pagination) sits at the card's foot.
 *
 * Nothing scrolls sideways: columns leave as the card narrows, least useful
 * first, so the name keeps about 200px. Give a column's `Th` and its `Td`
 * the same container-query class, such as `hidden @lg:table-cell` (the card
 * is the container, so the sidebar's width counts).
 *
 * Rows are 52px, the header 40px on a muted tint. Row actions that wait for
 * hover take `TABLE_ROW_ACTION_CLASS`.
 */
/**
 * The table's card. The first column (the name) must stay at least 240px
 * wide at every card width: give the other columns fixed widths that leave
 * it that much, and drop columns with container queries before it gets
 * narrower. In development a narrower name column logs a warning.
 */
function TableCard({ className, ...props }: React.ComponentProps<"div">) {
  const ref = React.useRef<HTMLDivElement>(null);
  React.useEffect(() => {
    if (!import.meta.env.DEV) return;
    const card = ref.current;
    if (!card || typeof ResizeObserver === "undefined") return;
    const check = () => {
      const first = card.querySelector("thead th");
      if (!first) return;
      const width = first.getBoundingClientRect().width;
      if (width > 0 && width < NAME_MIN_WIDTH) {
        console.warn(
          `[kit] Table name column is ${Math.round(width)}px; it needs ${NAME_MIN_WIDTH}px. Narrow the other columns or drop one earlier.`,
          card,
        );
      }
    };
    const observer = new ResizeObserver(check);
    observer.observe(card);
    return () => observer.disconnect();
  }, []);
  return (
    <div
      ref={ref}
      data-kit
      data-slot="table-card"
      className={cn(
        // The card's own border closes the last row, unless a footer follows.
        "@container rounded-lg border bg-card [&>table:last-child>tbody>tr:last-child>td]:border-b-0",
        className,
      )}
      {...props}
    />
  );
}

const NAME_MIN_WIDTH = 240;

function Table({ className, ...props }: React.ComponentProps<"table">) {
  return (
    <table
      data-kit
      data-slot="table"
      className={cn(
        "w-full table-fixed border-separate border-spacing-0 text-sm",
        className,
      )}
      {...props}
    />
  );
}

function TableHeader({
  className,
  children,
  ...props
}: React.ComponentProps<"tr">) {
  return (
    <thead>
      <tr
        data-kit
        data-slot="table-header"
        className={cn(
          "text-left text-muted-foreground [&>th:first-child]:rounded-tl-lg [&>th:last-child]:rounded-tr-lg",
          className,
        )}
        {...props}
      >
        {children}
      </tr>
    </thead>
  );
}

type SortDirection = "asc" | "desc";

/**
 * A column heading. `sort` makes it a button that sorts by the column:
 * `direction` is the column's current sort, or null when the list is sorted
 * by another column. `align="end"` for numbers. `leading` (the select-all
 * checkbox) sits before the heading, outside the sort button: anything
 * clickable inside it would sort the column instead.
 */
function Th({
  className,
  children,
  align = "start",
  sort,
  leading,
  ...props
}: Omit<React.ComponentProps<"th">, "align"> & {
  align?: "start" | "end";
  leading?: React.ReactNode;
  sort?: {
    direction: SortDirection | null;
    onSort: (direction: SortDirection) => void;
  };
}) {
  const direction = sort?.direction ?? null;
  return (
    <th
      data-kit
      data-slot="table-head"
      scope="col"
      aria-sort={
        direction === "asc"
          ? "ascending"
          : direction === "desc"
            ? "descending"
            : undefined
      }
      className={cn(
        "h-10 border-b bg-muted/40 px-3 font-medium",
        align === "end" && "text-right",
        className,
      )}
      {...props}
    >
      {leading ? (
        <span className="flex items-center gap-2">
          {leading}
          <ThLabel sort={sort} direction={direction} align={align}>
            {children}
          </ThLabel>
        </span>
      ) : (
        <ThLabel sort={sort} direction={direction} align={align}>
          {children}
        </ThLabel>
      )}
    </th>
  );
}

function ThLabel({
  sort,
  direction,
  align,
  children,
}: {
  sort?: { onSort: (direction: SortDirection) => void };
  direction: SortDirection | null;
  align: "start" | "end";
  children: React.ReactNode;
}) {
  return sort ? (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      className={cn(
        // The header is 14px like a plain one; a small button would be 12px.
        "-mx-2 gap-1 px-2 text-sm font-medium text-inherit",
        align === "end" && "flex-row-reverse",
      )}
      onClick={() => sort.onSort(direction === "asc" ? "desc" : "asc")}
    >
      <span className="truncate">{children}</span>
      {direction === "asc" ? (
        <ArrowUp aria-hidden className="size-3.5" />
      ) : direction === "desc" ? (
        <ArrowDown aria-hidden className="size-3.5" />
      ) : (
        <ArrowUpDown aria-hidden className="size-3.5 opacity-50" />
      )}
    </Button>
  ) : (
    children
  );
}

function TableBody(props: React.ComponentProps<"tbody">) {
  return <tbody data-kit data-slot="table-body" {...props} />;
}

/** A row; `selected` tints it. Its cells' hover controls show on hover. */
function Tr({
  className,
  selected = false,
  ...props
}: React.ComponentProps<"tr"> & { selected?: boolean }) {
  return (
    <tr
      data-kit
      data-slot="table-row"
      data-selected={selected || undefined}
      className={cn(
        "group/tr transition-colors",
        selected ? "bg-muted" : "hover:bg-muted/50",
        className,
      )}
      {...props}
    />
  );
}

/**
 * A cell. `muted` is for what matters less than the name: counts, dates.
 * `actions` marks the row's actions cell: no tooltips there, so
 * moving across rows never pops one up. Icon buttons in it still need an
 * `aria-label`, and a reason a button is disabled goes in the ⋯ menu or the
 * row, not in a tooltip.
 */
function Td({
  className,
  align = "start",
  actions = false,
  muted = false,
  children,
  ...props
}: Omit<React.ComponentProps<"td">, "align"> & {
  align?: "start" | "end";
  actions?: boolean;
  muted?: boolean;
}) {
  return (
    <td
      data-kit
      data-slot="table-cell"
      className={cn(
        "h-[52px] border-b border-divider px-3",
        align === "end" && "text-right tabular-nums",
        muted && "text-muted-foreground tabular-nums",
        className,
      )}
      {...props}
    >
      {actions ? <NoTooltips>{children}</NoTooltips> : children}
    </td>
  );
}

/**
 * The name in a row's first cell, medium weight on one line. With `href` it
 * opens the row's record. Chips sit right after it.
 */
function TableRowName({ children, href }: { children: string; href?: string }) {
  return href ? (
    <Link
      data-kit
      data-slot="table-row-name"
      href={href}
      title={children}
      className="truncate font-medium underline-offset-4 hover:underline"
    >
      {children}
    </Link>
  ) : (
    <span
      data-kit
      data-slot="table-row-name"
      title={children}
      className="truncate font-medium"
    >
      {children}
    </span>
  );
}

/**
 * The line under a row's name, 12px and muted: its description, or with
 * `tone="danger"` what went wrong. `className` is for when it shows.
 */
function TableRowNote({
  children,
  tone = "muted",
  className,
}: {
  children: string;
  tone?: "muted" | "danger";
  className?: string;
}) {
  return (
    <div
      data-kit
      data-slot="table-row-note"
      title={children}
      className={cn(
        "truncate text-xs",
        tone === "danger" ? "text-danger" : "text-muted-foreground",
        className,
      )}
    >
      {children}
    </div>
  );
}

/**
 * For a row's controls that wait for the pointer: shown while the row is
 * hovered or something in it has focus, and always on touch screens.
 */
const TABLE_ROW_ACTION_CLASS =
  "opacity-0 transition-opacity group-hover/tr:opacity-100 focus-within:opacity-100 motion-reduce:transition-none [@media(hover:none)]:opacity-100";

/**
 * The header's "Select all" box, in a 28px slot before the first heading. It
 * waits for hover on the header until something is selected.
 */
function TableSelectAll({
  checked,
  anySelected,
  onCheckedChange,
  label = "Select all",
}: {
  /** True when every selectable row on the page is selected. */
  checked: boolean | "indeterminate";
  anySelected: boolean;
  onCheckedChange: (checked: boolean) => void;
  label?: string;
}) {
  return (
    <span className="group/head flex size-7 shrink-0 items-center justify-center">
      <Checkbox
        aria-label={label}
        checked={checked}
        onCheckedChange={(on) => onCheckedChange(on === true)}
        className={cn(
          "transition-opacity motion-reduce:transition-none",
          !anySelected &&
            "opacity-0 group-hover/head:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100",
        )}
      />
    </span>
  );
}

/**
 * A row's 28px icon tile that turns into its select box on hover, or for
 * every row once anything is selected. Without `onCheckedChange` (the row
 * can't be selected) it stays the icon; `disabledReason` says why on hover.
 */
function TableRowSelect({
  icon,
  label,
  checked,
  anySelected,
  onCheckedChange,
  disabledReason,
}: {
  icon: React.ReactNode;
  /** The box's name, such as "Select Production". */
  label: string;
  checked: boolean;
  anySelected: boolean;
  onCheckedChange?: (checked: boolean) => void;
  disabledReason?: string;
}) {
  const selectable = !!onCheckedChange;
  return (
    <span
      className="relative flex size-7 shrink-0 items-center justify-center"
      title={!selectable ? disabledReason : undefined}
    >
      <span
        className={cn(
          "flex size-7 items-center justify-center rounded-md bg-muted text-foreground/70 transition-opacity motion-reduce:transition-none [&_svg:not([class*='size-'])]:size-3.5",
          selectable &&
            (anySelected
              ? "opacity-0"
              : "group-hover/tr:opacity-0 [@media(hover:none)]:opacity-0"),
        )}
      >
        {icon}
      </span>
      {selectable && (
        <span
          className={cn(
            "absolute inset-0 flex items-center justify-center transition-opacity motion-reduce:transition-none",
            anySelected
              ? "opacity-100"
              : "opacity-0 group-hover/tr:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100",
          )}
        >
          <Checkbox
            aria-label={label}
            checked={checked}
            onCheckedChange={(on) => onCheckedChange(on === true)}
          />
        </span>
      )}
    </span>
  );
}

/**
 * The card's body when a search or filter matches nothing: a title, one
 * line, and the way back (usually "Clear filters"). Only for that: when the
 * rest of a list is empty because every item already shows above it (pinned
 * tiles), leave the table out; never "No other … yet".
 */
function TableEmpty({
  title,
  description,
  action,
}: {
  title: string;
  description?: string;
  action?: React.ReactNode;
}) {
  return (
    <div
      data-kit
      data-slot="table-empty"
      className="flex flex-col items-center justify-center gap-1 px-4 py-12 text-center"
    >
      <p className="text-sm font-medium text-strong">{title}</p>
      {description && (
        <p className="text-sm text-muted-foreground">{description}</p>
      )}
      {action && <div className="mt-3">{action}</div>}
    </div>
  );
}

export {
  TABLE_ROW_ACTION_CLASS,
  Table,
  TableBody,
  TableCard,
  TableEmpty,
  TableHeader,
  TableRowName,
  TableRowNote,
  TableRowSelect,
  TableSelectAll,
  Td,
  Th,
  Tr,
  type SortDirection,
};
