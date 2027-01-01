"use client";

import { MonitorSmartphone } from "lucide-react";
import { useNocturneRuns } from "@/app/nocturne/_parts/nocturne.query";
import {
  NOCTURNE_TABS,
  NocturneBody,
  NocturneRunControls,
  nocturneTabHref,
  nocturneTabOf,
} from "@/app/nocturne/page.client";
import { EmptyCard } from "@/components/kit/empty-card";
import { PAGE_COLUMN_CLASS, PageBar } from "@/components/kit/page-header";
import { useDataTableQueryParams } from "@/lib/hooks/use-data-table-query-params";
import { usePageTitle } from "@/lib/hooks/use-page-title";
import { useLocalMode } from "@/lib/local-mode.context";

/**
 * Nocturne on /next: the kit's page bar (title, the tabs, and the last run
 * with Run or Stop on the right) over the old page's own body, unchanged.
 */
export default function NextNocturnePage() {
  usePageTitle("Nocturne");
  const { searchParams } = useDataTableQueryParams();
  const tab = nocturneTabOf(searchParams.get("tab"));
  // The local app shows its own first run.
  const local = useLocalMode();
  const runs = useNocturneRuns();
  const gettingStarted =
    !local &&
    runs.data?.length === 0 &&
    (tab === "proposals" || tab === "insights");
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageBar
        title="Nocturne"
        tabs={{
          "aria-label": "Nocturne",
          value: tab,
          items: NOCTURNE_TABS.map(({ id, label }) => ({
            value: id,
            label,
            href: nocturneTabHref(searchParams, PATH, id),
          })),
        }}
        actions={<NocturneRunControls plain />}
      />
      {gettingStarted ? (
        <GettingStarted />
      ) : (
        // The old page's band, its edges in line with the bar's.
        <div className="mx-auto w-full max-w-[1680px] min-w-0 px-4 py-4 sm:py-6">
          <NocturneBody />
        </div>
      )}
    </div>
  );
}

const PATH = "/next/nocturne";

/**
 * A placeholder for the connect page. It does not know yet whether a device is
 * connected or has sent anything, so it shows until the first run.
 */
function GettingStarted() {
  return (
    <div className={`${PAGE_COLUMN_CLASS} pt-8`}>
      <EmptyCard
        icon={MonitorSmartphone}
        title="Getting started"
        description="Coming soon: if your device is not connected and never uploaded anything, this will be the connect page."
      />
    </div>
  );
}
