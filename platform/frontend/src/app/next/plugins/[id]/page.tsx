"use client";

import { Puzzle } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/kit/button";
import { EmptyCard } from "@/components/kit/empty-card";
import { LoadError } from "@/components/kit/load-error";
import { PAGE_COLUMN_CLASS, PageBar } from "@/components/kit/page-header";
import { Skeleton } from "@/components/kit/skeleton";
import Link from "@/components/link";
import { useParams, useRouter } from "@/lib/navigation";
import { type PluginDetail, usePlugin } from "@/lib/plugins/plugin.query";
import { cn } from "@/lib/utils/tailwind";
import { PluginPage } from "../_parts/plugin-page";

const LIST_HREF = "/next/plugins";

/**
 * /next: one page to read and edit a plugin. A plugin deleted elsewhere
 * while the page is open stays on screen from the last copy read, marked
 * as gone, so nothing typed is lost before it can be copied.
 */
export default function NextPluginPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const query = usePlugin(id ?? null);
  // The last copy read, kept for a plugin deleted while open.
  const [held, setHeld] = useState<PluginDetail | null>(null);
  const [leavingAfterDelete, setLeavingAfterDelete] = useState(false);
  if (query.data && query.data !== held) setHeld(query.data);
  const plugin = query.data ?? (held?.id === id ? held : null);

  if (query.isPending) {
    return (
      <>
        <PageBar back={{ label: "Plugins", href: LIST_HREF }} />
        <div
          className={cn(PAGE_COLUMN_CLASS, "flex flex-col gap-4 pt-8")}
          aria-busy="true"
        >
          <span className="sr-only">Loading the plugin</span>
          <div className="flex items-center gap-3">
            <Skeleton className="size-10 rounded-md" />
            <Skeleton className="h-8 w-64" />
          </div>
          <Skeleton className="h-6 w-80" />
          <Skeleton className="mt-8 h-64 w-full" />
        </div>
      </>
    );
  }
  if (query.isLoadingError) {
    return (
      <>
        <PageBar back={{ label: "Plugins", href: LIST_HREF }} />
        <div className={cn(PAGE_COLUMN_CLASS, "pt-8")}>
          <LoadError
            title="Couldn't load this plugin"
            error={query.error}
            onRetry={() => void query.refetch()}
          />
        </div>
      </>
    );
  }
  if (!plugin) {
    if (leavingAfterDelete) return null;
    return (
      <>
        <PageBar back={{ label: "Plugins", href: LIST_HREF }} />
        <div className={cn(PAGE_COLUMN_CLASS, "pt-8")}>
          <EmptyCard
            icon={Puzzle}
            title="Plugin not found"
            description="It was deleted, or the link is wrong."
            action={
              <Button asChild>
                <Link href={LIST_HREF}>Back to Plugins</Link>
              </Button>
            }
          />
        </div>
      </>
    );
  }
  return (
    <PluginPage
      key={plugin.id}
      plugin={plugin}
      isGone={!query.data && !leavingAfterDelete}
      onDeleted={() => {
        setLeavingAfterDelete(true);
        router.push(LIST_HREF);
      }}
    />
  );
}
