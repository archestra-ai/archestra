"use client";

import * as React from "react";

import Link from "@/components/link";
import { OnboardingDot } from "@/components/onboarding-dot";
import { cn } from "@/lib/utils/tailwind";

/** One page of a record or list: its label, and a grey count for a list. */
type TabItem = {
  value: string;
  label: string;
  count?: number;
  /** Makes the tab a link, so the URL keeps it (and the unsaved guard asks). */
  href?: string;
  /** A dot: there is something the reader has not seen. */
  isNew?: boolean;
};

/** What `PageBar` takes to show a page's tabs. */
type PageTabsProps = {
  /**
   * A control in the first tab's place, instead of "Overview": chat's name,
   * which opens the list of chats.
   */
  lead?: React.ReactNode;
  items: TabItem[];
  value: string;
  onValueChange?: (value: string) => void;
  "aria-label": string;
};

/**
 * The pages of one record or list (Overview, Runs, Usage; Overview, Models)
 * as plain words on the left of the page bar, after the title or back
 * link. The first is always "Overview", the page you return to (in chat, the
 * chat itself: `lead`). Different
 * kinds of content only, never a split of settings: settings stay on
 * Overview. Two to four, none on a New page. The page renders the current
 * one's content itself.
 *
 * With `href`s they are links (`aria-current="page"`); without, buttons
 * (`aria-pressed`) that call `onValueChange`.
 */
function PageTabs({
  lead,
  items,
  value,
  onValueChange,
  "aria-label": ariaLabel,
}: PageTabsProps) {
  if (
    process.env.NODE_ENV !== "production" &&
    !lead &&
    items[0]?.label !== "Overview"
  ) {
    console.warn(
      `[kit] PageTabs: the first tab must be "Overview", got "${items[0]?.label}".`,
    );
  }
  return (
    <nav
      aria-label={ariaLabel}
      className="flex max-w-full min-w-0 items-center gap-1 overflow-x-auto [scrollbar-width:none]"
    >
      {lead}
      {items.map((item) => {
        const current = item.value === value;
        const content = <TabLabel item={item} />;
        return item.href ? (
          <Link
            key={item.value}
            href={item.href}
            aria-current={current ? "page" : undefined}
            data-state={current ? "active" : "inactive"}
            aria-label={tabName(item)}
            className={TAB_CLASS}
            onClick={() => onValueChange?.(item.value)}
          >
            {content}
          </Link>
        ) : (
          // oxlint-disable-next-line archestra/no-raw-button -- a tab, not a Button: its look is the tab row's
          <button
            key={item.value}
            type="button"
            aria-pressed={current}
            data-state={current ? "active" : "inactive"}
            aria-label={tabName(item)}
            className={TAB_CLASS}
            onClick={() => onValueChange?.(item.value)}
          >
            {content}
          </button>
        );
      })}
    </nav>
  );
}

/** "Runs 12": the label and count as one name, not "Runs12". */
function tabName(item: TabItem) {
  return item.count === undefined ? undefined : `${item.label} ${item.count}`;
}

function TabLabel({ item }: { item: TabItem }) {
  return (
    <>
      <span>{item.label}</span>
      {item.count !== undefined && (
        <span className="font-normal text-muted-foreground tabular-nums">
          {item.count}
        </span>
      )}
      {item.isNew !== undefined && <OnboardingDot visible={item.isNew} />}
    </>
  );
}

// No border, no track: plain words, the current page on the grey the sidebar
// selection uses (muted is too close to the page to see). Nothing
// here looks like the bordered buttons beside it.
export const TAB_CLASS = cn(
  "inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md px-2.5 text-sm font-medium whitespace-nowrap text-muted-foreground transition-colors outline-none",
  "hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50",
  "data-[state=active]:bg-sidebar-accent data-[state=active]:text-strong",
);

export { PageTabs, type PageTabsProps, type TabItem };
