"use client";

import { ChevronRight, type LucideIcon } from "lucide-react";
import * as React from "react";
import { Tooltip } from "@/components/kit/tooltip";
import { Truncate } from "@/components/kit/truncate";
import Link from "@/components/link";
import { cn } from "@/lib/utils/tailwind";

/**
 * The app sidebar's lists: `NavList` of `NavRow`s, set apart by `NavLabel`s.
 *
 * Every row is 32px, 14px text with a 16px outline icon, 4px apart. Area rows
 * (`variant="area"`: New chat, Studio, Settings) sit in `NavAreaSwitch` and
 * switch the list in the `NavPanel` under them. The current area lies on one
 * grey selection, strong and semibold; the others are muted. Inside the panel the current page has the grey fill and medium
 * weight, the only grey row in the sidebar. Space separates groups, never a
 * line: 16px above a label, 4px below it. "Beta" and a status are muted 12px text after the
 * name, never a pill; a count is a muted number with a tooltip saying what it
 * counts.
 *
 * Collapsed to the icon rail (the sidebar root's `data-collapsible="icon"`),
 * rows show only their icon and name themselves in a tooltip; labels fold
 * away. `NavProvider` tells the rows which state they are in and what to do
 * after a navigation (close the sheet on a phone).
 */

type NavContextValue = {
  /** Collapsed to the icon rail: rows name themselves in a tooltip. */
  collapsed: boolean;
  /** After any row is followed, e.g. closing the mobile sheet. */
  onNavigate?: () => void;
  /** The link rows render; the app passes its prefetching link. */
  linkAs?: React.ElementType;
};

const NavContext = React.createContext<NavContextValue>({ collapsed: false });

function NavProvider({
  children,
  ...value
}: NavContextValue & { children: React.ReactNode }) {
  const memo = React.useMemo(
    () => value,
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- the three fields are the value
    [value.collapsed, value.onNavigate, value.linkAs],
  );
  return <NavContext.Provider value={memo}>{children}</NavContext.Provider>;
}

/** One group of rows, 4px apart. */
function NavList({ className, ...props }: React.ComponentProps<"ul">) {
  return (
    <ul
      data-kit
      data-slot="nav-list"
      className={cn("flex w-full min-w-0 flex-col gap-1", className)}
      {...props}
    />
  );
}

/**
 * A group's 12px muted label: 16px above it, 4px below. `first` drops the
 * 16px where the space above the list already sets it off.
 */
function NavLabel({
  children,
  first = false,
}: {
  children: React.ReactNode;
  first?: boolean;
}) {
  return (
    <h2
      className={cn(
        "mb-1 flex h-4 items-center px-2 text-xs font-normal text-muted-foreground group-data-[collapsible=icon]:hidden",
        !first && "mt-4",
      )}
    >
      {children}
    </h2>
  );
}

/** The row's look, shared by links and buttons. */
const ROW_CLASS =
  "peer/menu-button relative flex h-8 w-full min-w-0 items-center gap-2 overflow-hidden rounded-md px-2 text-left text-sm outline-hidden ring-sidebar-ring transition-colors hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:ring-2 focus-visible:ring-inset group-has-data-[sidebar=menu-action]/menu-item:pr-8 group-data-[collapsible=icon]:size-8! group-data-[collapsible=icon]:p-2! [&>svg]:size-4 [&>svg]:shrink-0";

/** A page row: the current one gets the fill. */
const PAGE_ROW_CLASS =
  "text-sidebar-foreground data-[active=true]:bg-sidebar-accent data-[active=true]:font-medium data-[active=true]:text-sidebar-accent-foreground";

/**
 * An area row: the current one is strong and semibold on `NavAreaSwitch`'s
 * grey selection, so it keeps no hover fill of its own.
 */
const AREA_ROW_CLASS =
  "text-muted-foreground data-[active=true]:font-semibold data-[active=true]:text-strong data-[active=true]:hover:bg-transparent data-[active=true]:hover:text-strong";

type NavRowProps = {
  icon: LucideIcon | React.ComponentType<{ className?: string }>;
  label: string;
  /** A link when set; otherwise a button that runs `onClick`. */
  href?: string;
  onClick?: (event: React.MouseEvent<HTMLElement>) => void;
  /**
   * Where the reader is: a page row gets the grey fill and medium weight, an
   * area row strong text and medium weight.
   */
  active?: boolean;
  /**
   * "area" for a row that switches the list below (New chat, Studio,
   * Settings): muted at rest, strong without a fill when current. Keeps the
   * fill for the one current page.
   */
  variant?: "page" | "area";
  /** `aria-current` when active: "page" for a page, "true" for an area. */
  current?: "page" | "true";
  /** Muted 12px text after the name: "Beta", a channel's status. */
  note?: string;
  noteTooltip?: string;
  /** Right-aligned inside the row, e.g. a keyboard shortcut. */
  hint?: React.ReactNode;
  /** Beside the row at its right end, outside the link: a count or an action. */
  trailing?: React.ReactNode;
  /** Absolutely placed inside the row, e.g. an onboarding dot. */
  adornment?: React.ReactNode;
  /** Indented under the row above, without its icon (the rail keeps it). */
  nested?: boolean;
  iconClassName?: string;
  /** The collapsed rail's tooltip, when it should say more than the label. */
  tooltip?: string;
  /** Names the list under it and leads out of it: medium weight. */
  heading?: boolean;
  /** Opens a list of its own in this one's place: a chevron at the right end. */
  opensList?: boolean;
  /** Don't run the provider's `onNavigate` (it switches a list in place). */
  keepOpen?: boolean;
} & Omit<
  React.HTMLAttributes<HTMLElement>,
  "onClick" | "children" | "className"
> & { [dataAttribute: `data-${string}`]: unknown };

/** One 32px row: icon, name (cut off with a tooltip if it must be), extras. */
function NavRow({
  icon: Icon,
  label,
  href,
  onClick,
  active = false,
  variant = "page",
  current = "page",
  note,
  noteTooltip,
  hint,
  trailing,
  adornment,
  nested = false,
  iconClassName,
  tooltip,
  heading = false,
  opensList = false,
  keepOpen = false,
  ...rest
}: NavRowProps) {
  const { collapsed, onNavigate, linkAs } = React.useContext(NavContext);
  const body = (
    <>
      <Icon
        aria-hidden
        className={cn(
          nested && "hidden group-data-[collapsible=icon]:block",
          iconClassName,
        )}
      />
      <Truncate className="flex-1">{label}</Truncate>
      {note && <NavNote label={note} tooltip={noteTooltip} />}
      {hint && (
        <span className="ml-auto shrink-0 text-xs text-muted-foreground group-data-[collapsible=icon]:hidden">
          {hint}
        </span>
      )}
      {opensList && (
        <ChevronRight
          aria-hidden
          className="ml-auto text-muted-foreground group-data-[collapsible=icon]:hidden"
        />
      )}
      {adornment}
    </>
  );
  const shared = {
    ...rest,
    "data-sidebar": "menu-button",
    "data-active": active,
    "data-variant": variant,
    "aria-current": active ? current : undefined,
    className: cn(
      ROW_CLASS,
      variant === "area" ? AREA_ROW_CLASS : PAGE_ROW_CLASS,
      heading && "font-medium",
    ),
    onClick: (event: React.MouseEvent<HTMLElement>) => {
      onClick?.(event);
      if (!event.defaultPrevented && !keepOpen) onNavigate?.();
    },
  };
  const LinkComponent = linkAs ?? Link;
  const row = href ? (
    <LinkComponent href={href} {...shared}>
      {body}
    </LinkComponent>
  ) : (
    // oxlint-disable-next-line archestra/no-raw-button -- a nav row, not a Button: its look is the list's
    <button type="button" {...shared}>
      {body}
    </button>
  );
  return (
    <li
      data-kit
      data-slot="nav-row"
      className={cn(
        "group/menu-item relative",
        nested && "pl-6 group-data-[collapsible=icon]:pl-0",
      )}
    >
      {collapsed ? (
        <Tooltip content={tooltip ?? label} side="right">
          {row}
        </Tooltip>
      ) : (
        row
      )}
      {trailing}
    </li>
  );
}

/** 12px muted text after a row's name: "Beta", a channel's status. */
function NavNote({ label, tooltip }: { label: string; tooltip?: string }) {
  const note = (
    <span className="ml-auto shrink-0 text-xs font-normal text-muted-foreground group-data-[collapsible=icon]:hidden">
      {label}
    </span>
  );
  return tooltip ? <Tooltip content={tooltip}>{note}</Tooltip> : note;
}

/**
 * The area rows, as a nav. One grey selection lies under the current area
 * row and slides to the next one when the area
 * changes (instantly with reduced motion). The rows never move.
 */
function NavAreaSwitch({
  label = "Areas",
  className,
  onKeyDown,
  children,
}: {
  label?: string;
  className?: string;
  onKeyDown?: React.KeyboardEventHandler<HTMLUListElement>;
  children: React.ReactNode;
}) {
  const frame = React.useRef<HTMLDivElement>(null);
  const selection = useAreaSelection(frame);
  return (
    <nav aria-label={label} className={className}>
      <div ref={frame} className="relative">
        {selection && (
          <div
            aria-hidden
            data-slot="nav-area-selection"
            className={cn(
              "pointer-events-none absolute top-0 left-0 rounded-md bg-sidebar-accent",
              selection.slide &&
                "transition-transform duration-150 ease-enter motion-reduce:transition-none",
            )}
            style={{
              width: selection.width,
              height: selection.height,
              transform: `translate(${selection.left}px, ${selection.top}px)`,
            }}
          />
        )}
        <NavList onKeyDown={onKeyDown}>{children}</NavList>
      </div>
    </nav>
  );
}

/**
 * The current area's list, in a panel the colour of the page (no border: the fill sets it apart) that fills
 * the height left. Only its content scrolls. When `step` (the area's place in
 * the switch) changes, the content fades in, moving 8px the way the selection
 * went; the panel itself never changes size.
 */
function NavPanel({
  label,
  step,
  plain = false,
  className,
  children,
}: {
  /** The area's name, for screen readers: "Studio", "All settings". */
  label: string;
  step: number;
  /** No fill or padding: the list lies on the sidebar itself. */
  plain?: boolean;
  className?: string;
  children: React.ReactNode;
}) {
  const [shown, setShown] = React.useState(step);
  const [direction, setDirection] = React.useState<"down" | "up" | null>(null);
  if (step !== shown) {
    setShown(step);
    setDirection(step > shown ? "down" : "up");
  }
  return (
    <nav
      aria-label={label}
      data-kit
      data-slot="nav-panel"
      className={cn(
        "relative flex min-h-0 flex-1 flex-col overflow-hidden",
        !plain && "rounded-lg bg-background p-1",
        // The rail is too narrow for a box around its icons.
        "group-data-[collapsible=icon]:rounded-none group-data-[collapsible=icon]:bg-transparent group-data-[collapsible=icon]:p-0",
        className,
      )}
    >
      <div
        // A new key replays the fade; the first list shows without one.
        key={shown}
        className={cn(
          "flex min-h-0 flex-1 flex-col motion-reduce:animate-none",
          direction === "down" && "animate-nav-panel-down",
          direction === "up" && "animate-nav-panel-up",
        )}
      >
        {children}
      </div>
    </nav>
  );
}

export {
  NavAreaSwitch,
  NavLabel,
  NavList,
  NavNote,
  NavPanel,
  NavProvider,
  NavRow,
};

// === Internal helpers

type AreaSelection = {
  top: number;
  left: number;
  width: number;
  height: number;
  /** Moving from one row to another, rather than first shown or resized. */
  slide: boolean;
};

/**
 * Where the current area row is inside `frame`, measured after every render
 * and whenever the frame resizes (the rail collapsing, say).
 */
function useAreaSelection(frame: React.RefObject<HTMLDivElement | null>) {
  const [selection, setSelection] = React.useState<AreaSelection | null>(null);
  const currentRow = React.useRef<HTMLElement | null>(null);
  const measure = React.useCallback(() => {
    const node = frame.current;
    if (!node) return;
    const row = node.querySelector<HTMLElement>(
      '[data-variant="area"][data-active="true"]',
    );
    if (!row) {
      currentRow.current = null;
      setSelection(null);
      return;
    }
    const outer = node.getBoundingClientRect();
    const box = row.getBoundingClientRect();
    const slide = currentRow.current !== null && currentRow.current !== row;
    currentRow.current = row;
    const next = {
      top: box.top - outer.top,
      left: box.left - outer.left,
      width: box.width,
      height: box.height,
      slide,
    };
    setSelection((previous) =>
      previous &&
      previous.top === next.top &&
      previous.left === next.left &&
      previous.width === next.width &&
      previous.height === next.height
        ? previous
        : next,
    );
  }, [frame]);
  // Every render: the current row is read from the DOM.
  React.useLayoutEffect(measure);
  React.useLayoutEffect(() => {
    const node = frame.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [frame, measure]);
  return selection;
}
