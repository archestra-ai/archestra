"use client";

import { ChevronDown, ChevronRight, Plus, X } from "lucide-react";
import * as React from "react";

import { Button, PlainButton } from "@/components/kit/button";
import Link from "@/components/link";
import { cn } from "@/lib/utils/tailwind";

/**
 * For a row's controls that wait for the pointer: every row's controls show
 * while the pointer is anywhere on the list's section (its heading too)
 * or card, or something in it has focus, so the whole section reads as editable at once. Always shown on
 * touch screens.
 */
const ROW_ACTION_CLASS =
  "opacity-0 transition-opacity group-focus-within/list:opacity-100 group-hover/list:opacity-100 group-focus-within/section:opacity-100 group-hover/section:opacity-100 group-data-[revealed]/row:opacity-100 motion-reduce:transition-none [@media(hover:none)]:opacity-100";

/**
 * For a select inside a row: it reads as its value until the list's card is
 * hovered or focused, then shows its chevron. Stays shown while its menu is open.
 */
const ROW_SELECT_CLASS =
  "[&>svg]:opacity-0 [&>svg]:transition-opacity group-focus-within/list:[&>svg]:opacity-50 group-hover/list:[&>svg]:opacity-50 group-focus-within/section:[&>svg]:opacity-50 group-hover/section:[&>svg]:opacity-50 group-data-[revealed]/row:[&>svg]:opacity-50 data-[state=open]:[&>svg]:opacity-50 motion-reduce:[&>svg]:transition-none [@media(hover:none)]:[&>svg]:opacity-50";

/**
 * For a row's drag handle: a grab cursor, waiting for hover like the row's
 * other controls (always shown on touch screens).
 */
const ROW_HANDLE_CLASS = cn(
  "cursor-grab touch-none text-muted-foreground active:cursor-grabbing",
  ROW_ACTION_CLASS,
);

/** Whether the person has used the list; rows mounted after that were just added. */
const RowListMountedContext =
  React.createContext<React.RefObject<boolean> | null>(null);

/**
 * A curated list: what something holds or who can reach it, one row each, in
 * one white card, with the way to add more at its foot. Rows are divided by
 * the quiet row rule; outside /next, where that token is not defined, the
 * card's own border colour stands in.
 *
 * `empty` is shown when no row renders. Rows are counted as React children,
 * so pass them as an array or conditionals, not inside one fragment.
 */
function RowList({
  children,
  empty,
  add,
  highlighted = false,
  className,
  ...props
}: Omit<React.ComponentProps<"div">, "children"> & {
  children?: React.ReactNode;
  /** Rings the card, as the drop target while a row is dragged over it. */
  highlighted?: boolean;
  /** Shown in place of the rows when there are none. */
  empty?: React.ReactNode;
  /** The add control, usually a `RowListAdd`, at the card's foot. */
  add?: React.ReactNode;
}) {
  // Rows that appear after the person has used this list (opened its add
  // picker, changed a row) were just added; rows that arrive with data were
  // already there. Events from the add picker reach here through React's
  // portal bubbling.
  const touched = React.useRef(false);
  const touch = () => {
    touched.current = true;
  };
  const hasRows = React.Children.toArray(children).length > 0;
  const hasBody = hasRows || !!empty;
  return (
    <RowListMountedContext.Provider value={touched}>
      <div
        data-kit
        data-slot="row-list"
        onPointerDownCapture={touch}
        onKeyDownCapture={touch}
        data-highlighted={highlighted || undefined}
        className={cn(
          "group/list overflow-hidden text-sm transition-shadow motion-reduce:transition-none",
          "rounded-lg border bg-card data-[highlighted]:border-ring data-[highlighted]:ring-[3px] data-[highlighted]:ring-ring/20",
          className,
        )}
        {...props}
      >
        {hasRows ? (
          <div className="divide-y divide-[color:var(--divider,var(--border))]">
            {children}
          </div>
        ) : (
          empty && (
            <p className="flex min-h-12 items-center px-4 text-muted-foreground">
              {empty}
            </p>
          )
        )}
        {add && <div className={cn(hasBody && "border-t")}>{add}</div>}
      </div>
    </RowListMountedContext.Provider>
  );
}

/**
 * One row: an icon, a name with an optional second line, what the row
 * carries on the right (a level select, a count), and remove.
 *
 * `details` adds a chevron that opens read-only details under the row.
 * `href` makes the whole row a link to the page it names: a hover fill and
 * a muted chevron, and its title is the link (other controls stay out of it).
 * `onOpen` does the same with a button, for a row that opens a dialog.
 * `pinned` barely tints the row, for the one entry nobody edits (the owner).
 * `holdRemove` keeps the remove column's width on a row that has none, so
 * every row's trailing value lines up. `handle` goes first, before the
 * icon: a drag handle (`ROW_HANDLE_CLASS` on a ghost icon `Button` that
 * carries the sortable listeners) for rows that can be reordered. The row
 * takes `ref` and `style`, so a sortable library can move it.
 *
 * Remove waits for hover or focus, like a card's Edit. A row just added
 * shows its controls at once, as if hovered, until the pointer leaves it or
 * focus moves out of it.
 */
function RowListItem({
  handle,
  icon,
  title,
  href,
  onOpen,
  description,
  trailing,
  onRemove,
  removeLabel,
  removeDisabled,
  pinned,
  holdRemove,
  details,
  detailsLabel,
  wrap = false,
  className,
  ...props
}: Omit<React.ComponentProps<"div">, "title" | "children"> & {
  /** A drag handle, before the icon. */
  handle?: React.ReactNode;
  icon?: React.ReactNode;
  title: React.ReactNode;
  /** The page the row opens; the whole row is its link. */
  href?: string;
  /** What the row opens instead of a page (a dialog); the row is its button. */
  onOpen?: () => void;
  description?: React.ReactNode;
  trailing?: React.ReactNode;
  onRemove?: () => void;
  /** The remove button's accessible name, such as "Remove access for Ann". */
  removeLabel?: string;
  removeDisabled?: boolean;
  pinned?: boolean;
  holdRemove?: boolean;
  details?: React.ReactNode;
  /** The plain name the details button speaks: "Show {detailsLabel} details". */
  detailsLabel?: string;
  /**
   * `trailing` moves under the text when the row is too narrow for both
   * (buttons with words, on a phone), instead of squeezing the name.
   */
  wrap?: boolean;
}) {
  const [open, setOpen] = React.useState(false);
  const opens = !!href || !!onOpen;
  const detailsId = React.useId();
  const listMounted = React.useContext(RowListMountedContext);
  const [revealed, setRevealed] = React.useState(
    () => listMounted?.current === true,
  );
  return (
    <div
      data-kit
      data-slot="row-list-item"
      className={cn(
        "group/row",
        pinned && "bg-muted/40",
        opens &&
          "relative transition-colors hover:bg-muted has-[a:focus-visible]:bg-muted has-[button[data-row-open]:focus-visible]:bg-muted motion-reduce:transition-none",
        className,
      )}
      data-revealed={revealed || undefined}
      onPointerLeave={revealed ? () => setRevealed(false) : undefined}
      onBlur={
        revealed
          ? (event) => {
              if (!event.currentTarget.contains(event.relatedTarget))
                setRevealed(false);
            }
          : undefined
      }
      {...props}
    >
      <div
        className={cn(
          "flex min-h-12 items-center gap-3 py-2 pr-4",
          wrap && "flex-wrap",
          handle ? "pl-2" : "pl-4",
        )}
      >
        {handle && (
          <span className="-mr-1 flex shrink-0 items-center">{handle}</span>
        )}
        {icon && (
          <span className="flex size-4 shrink-0 items-center justify-center text-muted-foreground [&_svg:not([class*='size-'])]:size-4">
            {icon}
          </span>
        )}
        <div className={cn("min-w-0 flex-1", wrap && "basis-48")}>
          <div className="min-w-0 truncate font-medium text-strong">
            {href ? (
              // Stretched over the row, so the row is one click target.
              <Link
                href={href}
                className="outline-none after:absolute after:inset-0 after:content-['']"
              >
                {title}
              </Link>
            ) : onOpen ? (
              <PlainButton
                type="button"
                data-row-open
                onClick={onOpen}
                className="max-w-full truncate text-left outline-none after:absolute after:inset-0 after:content-['']"
              >
                {title}
              </PlainButton>
            ) : (
              title
            )}
          </div>
          {description && (
            <div className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
              {description}
            </div>
          )}
        </div>
        {trailing && (
          <div
            className={cn(
              "flex min-w-0 shrink-0 items-center gap-2",
              wrap && "ml-auto",
              // Above the row's stretched link, so its controls still click.
              opens && "relative",
            )}
          >
            {trailing}
          </div>
        )}
        {opens && (
          <ChevronRight
            aria-hidden
            className="size-4 shrink-0 text-muted-foreground"
          />
        )}
        {details !== undefined && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            icon
            className="shrink-0 text-muted-foreground"
            aria-expanded={open}
            aria-controls={open ? detailsId : undefined}
            aria-label={[open ? "Hide" : "Show", detailsLabel, "details"]
              .filter(Boolean)
              .join(" ")}
            onClick={() => setOpen((value) => !value)}
          >
            <ChevronDown
              aria-hidden
              className={cn(
                "transition-transform motion-reduce:transition-none",
                open && "rotate-180",
              )}
            />
          </Button>
        )}
        {onRemove && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            icon
            className={cn("shrink-0 text-muted-foreground", ROW_ACTION_CLASS)}
            aria-label={removeLabel ?? "Remove"}
            disabled={removeDisabled}
            onClick={onRemove}
          >
            <X aria-hidden />
          </Button>
        )}
        {!onRemove && holdRemove && (
          <span aria-hidden="true" className="w-7 shrink-0" />
        )}
      </div>
      {details !== undefined && open && (
        <div
          id={detailsId}
          className="mx-4 mb-3 rounded-md bg-muted p-3 text-xs"
        >
          {details}
        </div>
      )}
    </div>
  );
}

/**
 * The add action at a `RowList`'s foot, under a solid rule: "+ Add …" in the
 * body colour (blue is for links), with a muted plus,
 * across the card's width. It takes a ref and the trigger's props, so it
 * works as a Popover trigger's `asChild` target, and stays tinted while the
 * picker is open. `icon={null}` drops the plus, for when nothing is left to
 * add.
 */
function RowListAdd({
  className,
  children,
  icon,
  ...props
}: React.ComponentProps<"button"> & { icon?: React.ReactNode }) {
  return (
    <Button
      type="button"
      variant="ghost"
      className={cn(
        "h-12 w-full justify-start gap-2 rounded-none px-4 focus-visible:ring-inset text-sm font-medium text-foreground hover:bg-muted aria-expanded:bg-muted [&>svg]:text-muted-foreground",
        className,
      )}
      {...props}
    >
      {icon === undefined ? <Plus aria-hidden /> : icon}
      <span className="min-w-0 flex-1 truncate text-left">{children}</span>
    </Button>
  );
}

export {
  ROW_ACTION_CLASS,
  ROW_HANDLE_CLASS,
  ROW_SELECT_CLASS,
  RowList,
  RowListAdd,
  RowListItem,
};
