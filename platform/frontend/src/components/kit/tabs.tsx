"use client";

import * as TabsPrimitive from "@radix-ui/react-tabs";
import type * as React from "react";

import Link from "@/components/link";
import { cn } from "@/lib/utils/tailwind";

/** One tab: its label, and a grey count for a tab that lists things. */
type TabItem = {
  value: string;
  label: string;
  count?: number;
  /** Makes the tab a link, so the URL keeps it (and the unsaved guard asks). */
  href?: string;
};

/**
 * Tabs for different kinds of content on one record (Overview, Runs, Usage),
 * never for splitting settings: settings stay on the main page. Two to four
 * tabs, none on a New page.
 *
 * A row of 14px medium labels, 24px apart, on a hairline; the current one is
 * underlined 2px in the strong text colour. With `href`s the tabs are links
 * (`aria-current="page"`) and the page renders the current panel itself;
 * without, they are a Radix tab list and the children are `TabPanel`s.
 */
function Tabs({
  items,
  value,
  onValueChange,
  "aria-label": ariaLabel,
  className,
  children,
}: {
  items: TabItem[];
  value: string;
  onValueChange?: (value: string) => void;
  "aria-label": string;
  className?: string;
  /** `TabPanel`s, for tabs without `href`. */
  children?: React.ReactNode;
}) {
  const linked = items.some((item) => item.href);
  if (linked) {
    return (
      <div className={className}>
        <nav aria-label={ariaLabel} className={LIST_CLASS}>
          {items.map((item) => {
            const current = item.value === value;
            return (
              <Link
                key={item.value}
                href={item.href ?? "#"}
                aria-current={current ? "page" : undefined}
                data-state={current ? "active" : "inactive"}
                aria-label={tabName(item)}
                className={TAB_CLASS}
                onClick={() => onValueChange?.(item.value)}
              >
                <TabLabel item={item} />
              </Link>
            );
          })}
        </nav>
        {children}
      </div>
    );
  }
  return (
    <TabsPrimitive.Root
      value={value}
      onValueChange={onValueChange}
      className={className}
    >
      <TabsPrimitive.List aria-label={ariaLabel} className={LIST_CLASS}>
        {items.map((item) => (
          <TabsPrimitive.Trigger
            key={item.value}
            value={item.value}
            aria-label={tabName(item)}
            className={TAB_CLASS}
          >
            <TabLabel item={item} />
          </TabsPrimitive.Trigger>
        ))}
      </TabsPrimitive.List>
      {children}
    </TabsPrimitive.Root>
  );
}

/** The content of one tab, for `Tabs` without links. */
function TabPanel({
  className,
  ...props
}: React.ComponentProps<typeof TabsPrimitive.Content>) {
  return (
    <TabsPrimitive.Content
      data-slot="tab-panel"
      className={cn("pt-8 outline-none", className)}
      {...props}
    />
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
    </>
  );
}

const LIST_CLASS =
  "flex min-w-0 items-center gap-6 overflow-x-auto border-b [scrollbar-width:none]";

const TAB_CLASS =
  "-mb-px inline-flex h-10 shrink-0 items-center gap-2 border-b-2 border-transparent text-sm font-medium whitespace-nowrap text-muted-foreground transition-colors outline-none hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 data-[state=active]:border-strong data-[state=active]:text-strong";

export { TabPanel, Tabs, type TabItem };
