"use client";

import {
  NOCTURNE_TABS,
  NocturneBody,
  NocturneRunControls,
  nocturneTabHref,
  nocturneTabOf,
} from "@/app/nocturne/page.client";
import { PageBar } from "@/components/kit/page-header";
import { useDataTableQueryParams } from "@/lib/hooks/use-data-table-query-params";
import { usePageTitle } from "@/lib/hooks/use-page-title";

/**
 * Nocturne on /next: the kit's page bar (title, the tabs, and the last run
 * with Run or Stop on the right) over the old page's own body, unchanged.
 */
export default function NextNocturnePage() {
  usePageTitle("Nocturne");
  const { searchParams } = useDataTableQueryParams();
  const tab = nocturneTabOf(searchParams.get("tab"));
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
      {/* The old page's band, its edges in line with the bar's. */}
      <div className="mx-auto w-full max-w-[1680px] min-w-0 px-4 py-4 sm:py-6">
        <NocturneBody />
      </div>
    </div>
  );
}

const PATH = "/next/nocturne";
