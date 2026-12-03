"use client";

import { Fragment, type ReactNode } from "react";
import Link from "@/components/link";
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "@/components/ui/breadcrumb";
import { useListReturnHref } from "@/lib/hooks/use-list-return-url";

/** One step of the trail; the last one is the page that is open. */
export type SettingsBreadcrumbItem = {
  label: ReactNode;
  /** Where an earlier step leads. The last step is never a link. */
  href?: string;
};

/**
 * Where a record's page sits in Settings: "Settings / Roles / Auditor / Edit".
 * A record's page has no section list beside it, so the trail is what says
 * which list the record belongs to, and it leads back there.
 */
export function SettingsBreadcrumb({
  section,
  items,
}: {
  /** The list the record belongs to. */
  section: { label: string; href: string };
  /** The record, then the view of it when the page is not the record's own. */
  items: SettingsBreadcrumbItem[];
}) {
  // The list opens the way it was left, with its search and filters.
  const sectionHref = useListReturnHref(section.href);
  return (
    <Breadcrumb>
      <BreadcrumbList className="flex-nowrap">
        <BreadcrumbItem className="shrink-0">Settings</BreadcrumbItem>
        <BreadcrumbSeparator />
        <BreadcrumbItem className="shrink-0">
          <BreadcrumbLink asChild>
            <Link href={sectionHref}>{section.label}</Link>
          </BreadcrumbLink>
        </BreadcrumbItem>
        {items.map((item, index) => {
          const isPage = index === items.length - 1;
          const title = typeof item.label === "string" ? item.label : undefined;
          return (
            // oxlint-disable-next-line react/no-array-index-key -- steps are positional and never reorder
            <Fragment key={index}>
              <BreadcrumbSeparator />
              {/* Only the record's name gives way on a narrow screen: the
                  steps around it are short, and they say where it sits. */}
              <BreadcrumbItem className={index === 0 ? "min-w-0" : "shrink-0"}>
                {isPage || !item.href ? (
                  <BreadcrumbPage className="min-w-0 truncate" title={title}>
                    {item.label}
                  </BreadcrumbPage>
                ) : (
                  <BreadcrumbLink asChild className="min-w-0 truncate">
                    <Link href={item.href} title={title}>
                      {item.label}
                    </Link>
                  </BreadcrumbLink>
                )}
              </BreadcrumbItem>
            </Fragment>
          );
        })}
      </BreadcrumbList>
    </Breadcrumb>
  );
}
