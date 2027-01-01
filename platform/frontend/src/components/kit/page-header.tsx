"use client";

import { ChevronLeft } from "lucide-react";
import { type ReactNode, type Ref, useEffect, useRef } from "react";
import { Button } from "@/components/kit/button";
import { HOVER_BAND_CLASS } from "@/components/kit/hover-band";
import { PageTabs, type PageTabsProps } from "@/components/kit/tabs";
import Link from "@/components/link";
import { SiteAnnouncementSlot } from "@/components/site-announcement-slot";
import { usePathname } from "@/lib/navigation";
import { nextPages, OLD_PAGE_PARAM } from "@/lib/next-pages";
import { cn } from "@/lib/utils/tailwind";

/**
 * The page's column, side to side: 768px wide plus 16px at each edge, centred
 * in the space beside the sidebar.
 */
const PAGE_COLUMN_X_CLASS = "mx-auto w-full max-w-[50rem] px-4";

/** The page's content column, with 48px above and below. */
export const PAGE_COLUMN_CLASS = cn(PAGE_COLUMN_X_CLASS, "py-12");

/**
 * The top row of a page, across the whole width beside the sidebar, 16px in
 * from each edge: on a top-level page its title, on a page below another a
 * back link to that page; the page's actions on the right. No breadcrumb.
 * Esc follows the back link, unless the key belongs to something else: a
 * field being typed in, or an open dialog, menu or picker. A page whose old
 * version still exists has a quiet "Old page" link to it, before the page's own buttons
 * so they stay where they are.
 */
export function PageBar({
  title,
  back,
  tabs,
  actions,
}: {
  /** A top-level page's title. */
  title?: string;
  /** The page above, named on the back link. */
  back?: { label: string; href: string };
  /** The page's other pages, as buttons after the title (`PageTabs`). */
  tabs?: PageTabsProps;
  actions?: ReactNode;
}) {
  const backLink = useRef<HTMLAnchorElement>(null);
  const hasBack = !!back;
  const oldPage = nextPages.oldPageFor(usePathname());
  useEffect(() => {
    if (!hasBack) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey)
        return;
      if (ownsEscape(event.target)) return;
      // A click, not a push: the unsaved-changes guard sees it like any
      // other way off the page.
      backLink.current?.click();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [hasBack]);
  return (
    <header className="shrink-0 bg-background">
      {/* The site announcement, on the bar's 16px edges: 24px above it,
          16px to the title (4px here plus the row's 12px above the title). */}
      <SiteAnnouncementSlot className="px-4 pt-6 pb-1" />
      {/* 56px tall; on a screen too narrow for the title and the actions
          together, the actions wrap onto a row of their own. */}
      <div className="flex min-h-14 flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3">
        <div className="flex min-w-0 flex-[1_1_auto] items-center gap-4">
          {title && (
            <h1 className="shrink-0 truncate text-2xl leading-8 font-medium text-strong">
              {title}
            </h1>
          )}
          {back && (
            <Link
              ref={backLink}
              href={back.href}
              aria-keyshortcuts="Escape"
              className="inline-flex h-8 max-w-full min-w-0 shrink items-center gap-1 rounded-full bg-muted pr-3 pl-2 text-sm font-medium text-foreground transition-colors hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none"
            >
              <ChevronLeft aria-hidden className="size-4 shrink-0" />
              <span className="truncate">{back.label}</span>
            </Link>
          )}
          {tabs && tabs.items.length > 1 && <PageTabs {...tabs} />}
        </div>
        {(actions || oldPage) && (
          <div className="flex max-w-full shrink-0 flex-wrap items-center gap-2">
            {oldPage && (
              <Button variant="ghost" size="sm" asChild>
                <Link href={`${oldPage}?${OLD_PAGE_PARAM}`}>Old page</Link>
              </Button>
            )}
            {actions}
          </div>
        )}
      </div>
    </header>
  );
}

/**
 * Whether Esc already means something where it was pressed: leaving a field
 * being typed in, or closing an open dialog, menu or picker.
 */
function ownsEscape(target: EventTarget | null): boolean {
  if (
    document.querySelector(
      "[role=dialog],[role=alertdialog],[role=menu],[role=listbox],[data-radix-popper-content-wrapper]",
    )
  ) {
    return true;
  }
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  if (
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement
  )
    return true;
  if (target instanceof HTMLInputElement)
    return !["checkbox", "radio", "button", "submit"].includes(target.type);
  return !!target.closest("[cmdk-root]");
}

/**
 * The page's title: an optional icon tile, the title in 24px, and an optional
 * line under it. On a record's page the title is a `TitleInput`, and the
 * record's facts sit below as chips.
 */
export function PageTitle({
  className,
  icon,
  title,
  description,
  actions,
  error,
  chips,
}: {
  className?: string;
  /** A 48px tile beside the title: the page's or the record's icon. */
  icon?: ReactNode;
  /** The title, or a `TitleInput`. */
  title: ReactNode;
  description?: ReactNode;
  /** Buttons at the right of the title line. */
  actions?: ReactNode;
  /** Shown under the title when the name cannot be saved. */
  error?: string | null;
  /** The record's facts, as `HeaderChip`s. */
  chips?: ReactNode;
}) {
  return (
    <header className={cn("space-y-4", className)}>
      {/* An editable title's hover area reaches up to the page bar and across
          the page, and lights up everything editable in it together. */}
      <div
        className={cn(
          "group/header flex items-center gap-4",
          typeof title !== "string" && cn(HOVER_BAND_CLASS, "-mt-8 pt-8"),
        )}
      >
        {icon && (
          <div
            aria-hidden
            className="flex size-12 shrink-0 items-center justify-center rounded-lg border bg-card text-muted-foreground [&_svg]:size-6"
          >
            {icon}
          </div>
        )}
        <div className="min-w-0 flex-1 space-y-1">
          {typeof title === "string" ? (
            <h1 className="text-2xl leading-8 font-medium text-strong">
              {title}
            </h1>
          ) : (
            title
          )}
          {description && (
            <p className="text-sm text-pretty text-muted-foreground">
              {description}
            </p>
          )}
          {error && (
            <p role="alert" className="text-xs text-danger">
              {error}
            </p>
          )}
        </div>
        {actions && (
          <div className="flex shrink-0 items-center gap-2">{actions}</div>
        )}
      </div>
      {chips && (
        <div className="flex flex-wrap items-center gap-2">{chips}</div>
      )}
    </header>
  );
}

/**
 * A record's name as its page title, typed into in place. It reads as the
 * title until hovered or focused, and grows with its text.
 *
 * `prefix` is fixed muted text before the name that can't be typed over,
 * such as "auto:" before an auto router's name; `mono` sets the name in code
 * type, for names that are identifiers. With nothing typed and no
 * placeholder, the prefix is the whole name ("auto"), so it reads as the
 * title in strong text instead of muted.
 */
export function TitleInput({
  id,
  value,
  onChange,
  placeholder,
  invalid,
  prefix,
  mono = false,
  ref,
}: {
  ref?: Ref<HTMLInputElement>;
  id?: string;
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  invalid?: boolean;
  prefix?: string;
  mono?: boolean;
}) {
  // The input sits on a hidden copy of its text in one grid cell, so the
  // copy sets the width: exact in any font, and the placeholder when empty.
  const shared = cn(
    "col-start-1 row-start-1 px-2 text-2xl leading-8 font-medium",
    mono && "font-mono",
  );
  return (
    // The label stretches to the end of the line and 8px above and below, so
    // pointing anywhere there reaches the name; the border stays the size of
    // the text.
    <h1 className="flex min-w-0">
      <label className="group/title -my-2 flex min-w-0 flex-1 cursor-text items-center py-2">
        {prefix && (
          <span
            aria-hidden
            className={cn(
              "shrink-0 text-2xl leading-8 font-medium whitespace-pre",
              !value && !placeholder ? "text-strong" : "text-muted-foreground",
              mono && "font-mono",
            )}
          >
            {prefix}
          </span>
        )}
        <span
          className={cn(
            "inline-grid h-10 max-w-full min-w-0",
            !prefix && "-ml-2",
          )}
        >
          <span
            aria-hidden
            className={cn(
              shared,
              "invisible min-w-0 overflow-hidden border border-transparent whitespace-pre",
            )}
          >
            {value || placeholder}
          </span>
          <input
            ref={ref}
            id={id}
            type="text"
            // An input's own width is 20 characters; the copy's is the name's.
            size={1}
            aria-label={prefix ? `Name, after ${prefix}` : "Name"}
            aria-invalid={invalid || undefined}
            value={value}
            placeholder={placeholder}
            onChange={(event) => onChange(event.target.value)}
            className={cn(
              shared,
              "h-10 w-full min-w-0 rounded-md border border-transparent bg-transparent text-strong outline-none transition-[border-color] duration-150",
              "cursor-text placeholder:text-placeholder group-hover/title:border-input group-hover/header:border-input",
              "focus:border-ring focus:ring-[3px] focus:ring-ring/50",
              "aria-invalid:border-destructive",
            )}
          />
        </span>
      </label>
    </h1>
  );
}
