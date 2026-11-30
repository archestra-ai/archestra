"use client";

import { ChevronDown } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import Link from "@/components/link";
import { PageHeaderBannerSlotContext } from "@/components/page-header-banner";
import { Button } from "@/components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { usePageTitle } from "@/lib/hooks/use-page-title";
import { usePathname, useSearchParams } from "@/lib/navigation";
import { cn } from "@/lib/utils/tailwind";

// Helper to determine if a tab's href matches the current URL
// Sort tabs by href length descending so we match the most specific first
function isTabActive(
  currentUrl: string,
  tabHref: string,
  allTabs: { href: string }[],
) {
  // Sort tabs by href length (longest first)
  const sortedTabs = allTabs.toSorted((a, b) => b.href.length - a.href.length);

  // Find the first tab that matches. A query string on the current URL must
  // not defeat the match: `/base/child?filter=x` belongs to the `/base/child`
  // tab, not to `/base` via the prefix rule.
  for (const tab of sortedTabs) {
    if (
      currentUrl === tab.href ||
      currentUrl.startsWith(`${tab.href}/`) ||
      currentUrl.startsWith(`${tab.href}?`)
    ) {
      return tab.href === tabHref;
    }
  }

  // Fallback to includes for backwards compatibility
  return currentUrl.includes(tabHref);
}

export function PageLayout({
  title,
  documentTitle,
  icon,
  backLink,
  description,
  status,
  children,
  tabs = [],
  actionButton,
  mobileVisibleCount = 3,
  maxWidth: maxWidthKey = "wide",
  minWidth: minWidthKey = "none",
  contentOverflowX = "auto",
  fillContent = false,
  compactHeader = false,
  stackHeaderOnMobile = false,
  denseContent = false,
}: {
  children: React.ReactNode;
  /**
   * Tab bar entries. A tab is rendered more than once — a desktop row plus a
   * mobile row and, past `mobileVisibleCount`, an overflow popover — so a
   * `data-testid` baked into `label` lands in the DOM two or three times and
   * any strict-mode locator for it fails. Pass `testId` instead: it goes on
   * the desktop link only, which is the copy visible at the desktop viewports
   * the e2e suite runs at, so it resolves to exactly one element.
   */
  tabs?: {
    label: React.ReactNode;
    href: string;
    testId?: string;
    /**
     * Override URL matching for tabs that represent query-owned views — the
     * MCP registry's facets live in a search param, so only the caller knows
     * which one the URL means.
     *
     * This is *selection*: which tab the reader is currently on. It is not the
     * state of the thing the tab links to. A tab whose label carries a status
     * badge ("Active", "Configure") must leave this alone and let the URL
     * decide, or every connected channel renders as the open page at once.
     */
    selected?: boolean;
    onClick?: React.MouseEventHandler<HTMLAnchorElement>;
  }[];
  /**
   * A plain string keeps its words whole: when it and the actions do not fit
   * on one row, the actions take the next one. Composed markup decides for
   * itself how it gives way; give a record's name `truncate` to cut it.
   */
  title: React.ReactNode;
  /**
   * Browser tab title, for pages whose visible `title` is composed markup (an
   * icon plus a name, say) rather than a plain string. Without it those pages
   * can't participate in the title sync below.
   */
  documentTitle?: string;
  /**
   * The record's own mark (an agent's icon, an MCP server's logo), for a
   * detail page. Pass the bare glyph at 24px; the header draws the tile around
   * it. It sits to the left of the title and description as one column, so the
   * description lines up under the name rather than under the icon — which is
   * where it lands when the icon is composed into `title` instead.
   */
  icon?: React.ReactNode;
  /**
   * "Back to <parent>" control for a detail or wizard page — a `PageBackLink`.
   * It sits in the title row, before the title, so the way back reads as part
   * of the header without spending a row of its own.
   */
  backLink?: React.ReactNode;
  /** Omit on pages whose title needs no gloss — nothing is rendered. */
  description?: React.ReactNode;
  /**
   * The one pill saying what state this thing is in right now, beside the
   * title. For a state a runtime signal actually answers — an MCP server's
   * probe says whether it is reachable — and for nothing else. A pill that
   * every record on the page carries permanently ("Active" on every agent)
   * tells the reader nothing they did not already know from the page being
   * there, so it is left empty by default rather than filled with a constant.
   *
   * Colours come from `lib/design/status-tone.ts`; the caller renders the
   * pill, this only places it.
   */
  status?: React.ReactNode;
  actionButton?: React.ReactNode;
  mobileVisibleCount?: number;
  /**
   * The column the header row and the content share. `wide` is the band list
   * pages fill; `wizard` is the setup wizards' column, for a detail page that
   * opens into one — the column then stays put between reading and editing.
   */
  maxWidth?: keyof typeof MAX_WIDTH_CLASSES;
  /**
   * Floor for the shared header/content column. `phone` is 20rem — wide
   * enough to read body copy, narrow enough that a phone does not
   * horizontally scroll the whole page. Tables inside still scroll.
   * Clipped form layouts fit the viewport instead of enforcing this floor.
   */
  minWidth?: keyof typeof MIN_WIDTH_CLASSES;
  /** Clip without creating a nested scroll container, so form footers can stick to the page. */
  contentOverflowX?: "auto" | "clip";
  /** Let a page's content fill the available app viewport. */
  fillContent?: boolean;
  /** Tighter header spacing when the page layout is hosted in a dialog. */
  compactHeader?: boolean;
  /** Give long detail titles the full phone width, with actions below the description. */
  stackHeaderOnMobile?: boolean;
  /**
   * Start the content 16px below the header at every width, for dense
   * detail pages whose first section is a card of its own.
   */
  denseContent?: boolean;
}) {
  const headerSpacing = compactHeader ? COMPACT_HEADER_SPACING : HEADER_SPACING;
  // A plain-text title keeps its words whole beside the actions. Not so a
  // wizard-width title, which is cut with an ellipsis, nor composed markup,
  // which says for itself how it gives way (most such titles truncate a
  // record's name): both may shrink freely, as the actions need.
  const titleKeepsWords = typeof title === "string" && maxWidthKey !== "wizard";
  const pathname = usePathname();
  const searchParams = useSearchParams();

  // Keep the browser tab title in sync with the page so screen reader and
  // switcher users can tell client-side navigated pages apart (WCAG 2.4.2).
  usePageTitle(documentTitle ?? (typeof title === "string" ? title : null));
  const currentUrl = searchParams.toString()
    ? `${pathname}?${searchParams.toString()}`
    : pathname;
  const maxWidth = MAX_WIDTH_CLASSES[maxWidthKey];
  const resolvedMinWidthKey =
    minWidthKey === "none" && maxWidthKey === "wizard" ? "phone" : minWidthKey;
  // Clipped forms must fit even below the usual phone-width floor: unlike
  // tables, they cannot scroll horizontally to reveal overflowing controls.
  const minWidth =
    contentOverflowX === "clip"
      ? "min-w-0"
      : MIN_WIDTH_CLASSES[resolvedMinWidthKey];
  const [overflowOpen, setOverflowOpen] = useState(false);
  // The top of the content area, into which PageHeaderBanner portals a
  // page-level notice without changing the header or tab layout.
  const [bannerSlot, setBannerSlot] = useState<HTMLDivElement | null>(null);
  const [headerElement, setHeaderElement] = useState<HTMLDivElement | null>(
    null,
  );
  const [headerHeight, setHeaderHeight] = useState(0);
  const mobileTabsRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!headerElement) return;
    const measure = () =>
      setHeaderHeight(headerElement.getBoundingClientRect().height);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(headerElement);
    return () => observer.disconnect();
  }, [headerElement]);

  // Moving to another page under this layout (a tab such as Costs → Limits)
  // starts it at the top. Next scrolls only the new page segment into view,
  // which inside the app's scroll container leaves this header scrolled away
  // whenever the page is taller than the viewport. Query-only changes keep
  // their position.
  const previousPathname = useRef(pathname);
  useEffect(() => {
    if (previousPathname.current === pathname) return;
    previousPathname.current = pathname;
    headerElement
      ?.closest<HTMLElement>("[data-page-scroll-container]")
      ?.scrollTo({ top: 0 });
  }, [pathname, headerElement]);

  // Split tabs for mobile: visible vs overflow
  const mobileVisibleTabs = tabs.slice(0, mobileVisibleCount);
  const mobileOverflowTabs = tabs.slice(mobileVisibleCount);

  // One winner, resolved once and shared by all three rows. `find` is what
  // makes the selected treatment — and `aria-current="page"` — exclusive: the
  // reader is on exactly one page, so at most one tab may claim to be it, no
  // matter what a caller passes in `selected`.
  const selectedTab = tabs.find(
    (tab) => tab.selected ?? isTabActive(currentUrl, tab.href, tabs),
  );
  const selectedOverflowTab =
    selectedTab && mobileOverflowTabs.includes(selectedTab)
      ? selectedTab
      : undefined;

  // On a narrow phone the tab row scrolls sideways; bring the selected tab
  // (or the overflow trigger naming it) into view so the reader can see
  // where they are without swiping for it.
  const selectedTabHref = selectedTab?.href;
  useEffect(() => {
    const row = mobileTabsRef.current;
    if (!row || !selectedTabHref) return;
    const selected = row.querySelector<HTMLElement>("[data-tab-selected]");
    if (!selected) return;
    const overflowEnd =
      selected.offsetLeft + selected.offsetWidth - row.clientWidth;
    if (overflowEnd > row.scrollLeft) row.scrollLeft = overflowEnd;
    else if (selected.offsetLeft < row.scrollLeft)
      row.scrollLeft = selected.offsetLeft;
  }, [selectedTabHref]);

  return (
    <PageHeaderBannerSlotContext.Provider value={bannerSlot}>
      <div
        className={cn(
          "flex w-full min-w-0 flex-col",
          fillContent ? "min-h-0 flex-1" : "min-h-full",
        )}
      >
        <div
          ref={setHeaderElement}
          data-page-header
          className={cn(
            "border-b border-border bg-background md:sticky md:top-0 md:z-20",
            fillContent && "shrink-0",
          )}
        >
          <div
            className={cn(
              "mx-auto px-4 sm:px-6",
              minWidth,
              maxWidth,
              headerSpacing.top,
            )}
          >
            {/* The title and the actions share a row for as long as a
                plain-text title keeps its longest word whole beside them;
                when it cannot, the actions move to a row of their own instead
                of the title breaking inside a word. That is what a wrapping
                row does: the title's box refuses to go narrower than its
                content, and the next item wraps.

                On phones the description uses the full width below them. An
                icon adds a leading box; from `sm` up the title and
                description stack beside it as one block, so both start at
                the same edge. Every width shares HEADER_SPACING; `wizard`
                clamps the copy to one line each. The actions wrap when
                there is too little room for them beside the title. */}
            <div
              className={cn(
                "flex flex-wrap items-center gap-x-3 gap-y-2 sm:gap-y-3",
                icon ? "sm:gap-x-4" : "sm:gap-x-6",
                headerSpacing.bottom,
              )}
            >
              {/* The icon and the copy travel together from `sm` up, so a
                  wrap can only ever move the actions. On phones this box and
                  the copy's own are dissolved: the icon, the title and the
                  description are then items of the row above, which is what
                  lets the description run under the actions. A title that
                  may shrink has no use for the box, and without it the icon
                  keeps its room when the title is cut to nothing. */}
              <div
                className={cn(
                  "contents",
                  titleKeepsWords &&
                    "sm:flex sm:max-w-full sm:flex-1 sm:items-center sm:gap-x-4",
                )}
              >
                {icon && (
                  // The back link leads the tile, so the arrow stays outside
                  // the record's own mark: "← [icon] Title".
                  <div className="flex shrink-0 items-center gap-1 self-center">
                    {backLink}
                    <div
                      aria-hidden
                      data-page-icon
                      className={cn(
                        "flex size-10 shrink-0 items-center justify-center overflow-hidden rounded-lg border bg-muted/40",
                        // The tile owns the glyph size so no page can drift.
                        // Line icons keep a 2px inner margin, so a 20px raster
                        // logo reads the same size as a 24px line icon.
                        "*:size-6! [&>img]:size-5!",
                        // From `sm` up the description stacks beside the icon,
                        // so the tile grows to the height of the two lines it
                        // fronts.
                        description && "sm:size-12",
                        // On a phone the arrow and the tile together would
                        // squeeze the title to a few letters; the tile is only
                        // decoration, so the title keeps that room instead.
                        backLink && "hidden sm:flex",
                      )}
                    >
                      {icon}
                    </div>
                  </div>
                )}
                <div
                  className={cn(
                    "contents sm:block sm:min-w-0 sm:flex-1",
                    // Keep some room for a wizard heading. Actions that cannot fit
                    // beside it can then wrap before the title disappears.
                    maxWidthKey === "wizard" && "sm:basis-32",
                  )}
                >
                  {/* Sibling pages of a tabbed section render PageLayout at the
                  same tree position, so React reconciles it across
                  client-side navigations instead of remounting. A rich
                  description (text mixed with links, like the Costs page)
                  then has its bare text nodes deleted one by one when the
                  page changes — which crashes React once Chrome
                  page-translate has re-parented them into <font> wrappers
                  (facebook/react#11538). Keying the wrappers by pathname
                  swaps a whole element per page instead. */}
                  {/* The status pill is a sibling of the heading, not part of it:
                  detail titles already compose a name and badges inside
                  `title`, and folding a live state into the accessible
                  heading name would make the heading change every time the
                  probe does. */}
                  <div
                    data-page-title-row
                    className={cn(
                      "flex flex-1 items-center gap-2",
                      headerSpacing.titleRow,
                      // Beside the actions the row keeps its longest word
                      // whole, up to the room the header has: a name longer
                      // than that still breaks, on a line of its own. A
                      // title that may shrink, or that already has its row
                      // to itself, does without the floor.
                      !titleKeepsWords || stackHeaderOnMobile
                        ? "min-w-0"
                        : "max-w-full",
                      maxWidthKey === "wizard" && "max-sm:basis-24",
                      // Constrain long titles below, without clipping the back
                      // control's hover background or keyboard focus ring.
                      maxWidthKey === "wizard" || stackHeaderOnMobile
                        ? "flex-nowrap"
                        : "flex-wrap",
                    )}
                  >
                    {/* Without an icon the back link leads the title itself;
                    with one it leads the tile instead (above). The arrow
                    stays on the title's first line rather than wrapping onto
                    a row of its own, and the status pill shares the title's
                    column: beside it when it fits, under its text when not. */}
                    <div className="flex min-w-0 max-w-full items-start gap-2">
                      {!icon && backLink && (
                        <span className="flex h-7 shrink-0 items-center sm:h-8">
                          {backLink}
                        </span>
                      )}
                      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                        <h1
                          className={cn(
                            "min-w-0 break-words text-2xl font-semibold tracking-tight",
                            // Detail titles name a record and run long; a step
                            // smaller on phones keeps them to a line or two.
                            backLink && "text-xl sm:text-2xl",
                            // One line with an ellipsis: a wizard's header never
                            // changes height, and a title cut at a line break
                            // reads as a finished one.
                            maxWidthKey === "wizard" &&
                              (stackHeaderOnMobile
                                ? "sm:truncate"
                                : "truncate"),
                          )}
                          title={typeof title === "string" ? title : undefined}
                        >
                          <span key={pathname}>{title}</span>
                        </h1>
                        {status && <div className="shrink-0">{status}</div>}
                      </div>
                    </div>
                  </div>
                  {description && (
                    <div
                      data-page-description
                      className={cn(
                        // On phones, a row of its own after the actions.
                        // Hidden when a page portals into an empty slot.
                        "order-1 min-w-0 max-w-full basis-full break-words text-sm text-muted-foreground has-[>span>span:empty:only-child]:hidden",
                        headerSpacing.description,
                        maxWidthKey === "wizard" &&
                          (stackHeaderOnMobile
                            ? "sm:line-clamp-1"
                            : "hidden sm:line-clamp-1"),
                      )}
                    >
                      <span key={pathname}>{description}</span>
                    </div>
                  )}
                </div>
              </div>
              {actionButton && (
                <div
                  data-page-actions
                  className={cn(
                    // Actions align with the title row at every width, so they
                    // sit in the same spot on every page however long its
                    // description is. The copy beside them takes the spare
                    // room, which keeps them at the far end; on a row of
                    // their own they start at the title's edge.
                    "flex items-center self-start",
                    headerSpacing.titleRow,
                    // Long detail titles: on phones the actions follow the
                    // description, on a row of their own.
                    stackHeaderOnMobile && "max-sm:order-2 max-sm:basis-full",
                    contentOverflowX === "clip" && "max-w-full overflow-x-auto",
                  )}
                >
                  {actionButton}
                </div>
              )}
            </div>
            {tabs.length > 0 && (
              <>
                {/* Desktop: Show all tabs */}
                <div className="hidden md:flex gap-4 mb-0 overflow-x-auto whitespace-nowrap [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
                  {tabs.map((tab) => {
                    const isSelected = tab === selectedTab;
                    return (
                      <Link
                        key={tab.href}
                        href={tab.href}
                        onClick={tab.onClick}
                        aria-current={isSelected ? "page" : undefined}
                        // Only this copy carries the test id — see the `tabs` prop.
                        data-testid={tab.testId}
                        className={cn(
                          "relative cursor-pointer pb-3 text-sm font-medium transition-colors hover:text-foreground",
                          isSelected
                            ? "text-foreground"
                            : "text-muted-foreground",
                        )}
                      >
                        {tab.label}
                        {isSelected && (
                          <span className="absolute bottom-0 left-0 right-0 h-0.5 bg-primary" />
                        )}
                      </Link>
                    );
                  })}
                </div>

                {/* Mobile: Show first N tabs + overflow dropdown */}
                {/* Same rhythm as the desktop row, a step tighter on phones so
                    a selected overflow tab's label still fits; the overflow
                    menu sits at the far end so the visible tabs keep their
                    spacing. Should the row still overflow, it scrolls without
                    a scrollbar: under a tab strip that only reads as a stray
                    line. */}
                <div
                  ref={mobileTabsRef}
                  className="relative flex md:hidden gap-3 sm:gap-4 mb-0 items-end whitespace-nowrap overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
                >
                  {mobileVisibleTabs.map((tab) => {
                    const isSelected = tab === selectedTab;
                    return (
                      <Link
                        key={tab.href}
                        href={tab.href}
                        onClick={tab.onClick}
                        aria-current={isSelected ? "page" : undefined}
                        data-tab-selected={isSelected || undefined}
                        className={cn(
                          "relative cursor-pointer pb-3 text-sm font-medium transition-colors hover:text-foreground",
                          isSelected
                            ? "text-foreground"
                            : "text-muted-foreground",
                        )}
                      >
                        {tab.label}
                        {isSelected && (
                          <span className="absolute bottom-0 left-0 right-0 h-0.5 bg-primary" />
                        )}
                      </Link>
                    );
                  })}

                  {mobileOverflowTabs.length > 0 && (
                    <Popover open={overflowOpen} onOpenChange={setOverflowOpen}>
                      <PopoverTrigger asChild>
                        <Button
                          variant="ghost"
                          data-tab-selected={
                            selectedOverflowTab ? true : undefined
                          }
                          className={cn(
                            // Shrinks and truncates the selected tab's label
                            // rather than overflowing the row, which would
                            // paint a scrollbar under the tabs.
                            "relative ml-auto h-auto min-w-0 shrink cursor-pointer rounded-none px-0 pt-0 pb-3 text-sm font-medium transition-colors hover:bg-transparent dark:hover:bg-transparent hover:text-foreground flex items-center gap-1",
                            selectedOverflowTab
                              ? "text-foreground"
                              : "text-muted-foreground",
                          )}
                        >
                          {/* Distinct keyed spans so switching between the
                            label (an element) and "More" (a string) swaps
                            elements instead of deleting a bare text node —
                            Chrome page-translate re-parents text nodes into
                            <font> wrappers and React crashes removing a
                            re-parented text node (facebook/react#11538). */}
                          {selectedOverflowTab ? (
                            <span key="selected-tab" className="truncate">
                              {selectedOverflowTab.label}
                            </span>
                          ) : (
                            <span key="more">More</span>
                          )}
                          <ChevronDown className="h-3.5 w-3.5" />
                          {selectedOverflowTab && (
                            <span className="absolute bottom-0 left-0 right-0 h-0.5 bg-primary" />
                          )}
                        </Button>
                      </PopoverTrigger>
                      <PopoverContent
                        className="w-auto p-1 flex flex-col"
                        align="end"
                      >
                        {mobileOverflowTabs.map((tab) => {
                          const isSelected = tab === selectedTab;
                          return (
                            <Link
                              key={tab.href}
                              href={tab.href}
                              aria-current={isSelected ? "page" : undefined}
                              onClick={(event) => {
                                setOverflowOpen(false);
                                tab.onClick?.(event);
                              }}
                              className={cn(
                                "cursor-pointer rounded-md px-3 py-2 text-sm transition-colors hover:bg-muted",
                                isSelected
                                  ? "font-medium text-foreground bg-muted"
                                  : "text-muted-foreground",
                              )}
                            >
                              {tab.label}
                            </Link>
                          );
                        })}
                      </PopoverContent>
                    </Popover>
                  )}
                </div>
              </>
            )}
            {!tabs.length && <div className={headerSpacing.bottom} />}
          </div>
        </div>
        <div
          ref={setBannerSlot}
          data-page-banner
          style={
            {
              "--page-banner-top": `${headerHeight + 12}px`,
            } as React.CSSProperties
          }
          className={cn(
            "sticky top-3 z-10 mx-auto mt-6 w-full space-y-2 px-4 empty:hidden sm:px-6 md:top-[var(--page-banner-top)]",
            maxWidth,
          )}
        />
        {/* `flex-1`, not `min-h-full`: a full viewport *below* a header that is
          already on screen made every page scroll by the header's height, so
          the bottom of even a short one had a band of nothing under it. */}
        <div
          data-page-content
          // What a sticky element inside the content must clear: the page
          // header above it, from `md` up, where the header itself sticks.
          style={
            {
              "--page-header-height": `${headerHeight}px`,
            } as React.CSSProperties
          }
          className={cn(
            // Its own stacking context: a sticky or raised element inside the
            // content (an explorer's section header, an overlay) must never
            // paint over the sticky banner or page header.
            "isolate w-full flex-1",
            fillContent && "flex min-h-0 flex-col",
            minWidth && "min-w-0",
            minWidth &&
              (contentOverflowX === "clip"
                ? "overflow-x-clip"
                : "overflow-x-auto"),
          )}
        >
          <div
            className={cn(
              "mx-auto w-full",
              fillContent && "flex min-h-0 flex-1 flex-col",
              minWidth || "min-w-0",
              maxWidth,
              "px-4 py-4 sm:px-6",
              !denseContent && "sm:py-6",
              // A filled page reaches down to the viewport's bottom edge.
              fillContent && "pb-2 sm:pb-2",
            )}
          >
            {children}
          </div>
        </div>
      </div>
    </PageHeaderBannerSlotContext.Provider>
  );
}

const MIN_WIDTH_CLASSES = {
  none: "",
  phone: "min-w-[20rem]",
} as const;

// One vertical rhythm for every page header, whatever its width. The title
// row is 40px, the height of the icon tile and of the actions, so all three
// share a centre line.
const HEADER_SPACING = {
  top: "pt-4 sm:pt-6",
  bottom: "mb-4 sm:mb-6",
  titleRow: "min-h-10",
  description: "sm:mt-1",
} as const;

const MAX_WIDTH_CLASSES = {
  wide: "max-w-[1680px]",
  // Wizard and detail pages share this exact header/content column. Padding
  // lives inside the band, so add it back for 5xl content-edge alignment.
  wizard: "max-w-[calc(var(--container-5xl)+3rem)]",
} as const;

const COMPACT_HEADER_SPACING = {
  top: "pt-3",
  bottom: "mb-3",
  titleRow: "min-h-8",
  description: "sm:mt-1",
} as const;
