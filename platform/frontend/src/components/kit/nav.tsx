"use client";

import type { LucideIcon } from "lucide-react";
import * as React from "react";
import { Tooltip } from "@/components/kit/tooltip";
import { Truncate } from "@/components/kit/truncate";
import Link from "@/components/link";
import { cn } from "@/lib/utils/tailwind";

/**
 * The app sidebar's lists: `NavList` of `NavRow`s, set apart by `NavLabel`s.
 *
 * Every row is 32px, 14px text with a 16px outline icon, 4px apart. The
 * current page has the grey fill and medium weight; nothing else has a fill,
 * a border or a box, so the sidebar shows exactly one filled row. An area row
 * (`variant="area"`: New chat, Studio, Settings) switches lists rather than
 * opening a page: the current area is strong and medium without a fill, the
 * others muted. Space separates groups, never a line: 16px above a
 * label, 4px below it. "Beta" and a status are muted 12px text after the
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

/** An area row: the current one is strong and medium, never filled. */
const AREA_ROW_CLASS =
  "text-muted-foreground data-[active=true]:font-medium data-[active=true]:text-strong";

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

export { NavLabel, NavList, NavNote, NavProvider, NavRow };
