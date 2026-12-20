"use client";

import { ArrowLeft } from "lucide-react";
import { useState } from "react";
import {
  blankPluginDraft,
  isPluginDraftDirty,
  type PluginDraft,
} from "@/app/plugins/_parts/plugin-draft";
import { Button } from "@/components/kit/button";
import { PAGE_COLUMN_CLASS, PageBar } from "@/components/kit/page-header";
import { UnsavedPageGuard } from "@/components/kit/unsaved-page-guard";
import { usePageTitle } from "@/lib/hooks/use-page-title";
import { useRouter, useSearchParams } from "@/lib/navigation";
import { usePlugins } from "@/lib/plugins/plugin.query";
import { cn } from "@/lib/utils/tailwind";
import { ImportMarketplaceDialog } from "../_parts/import-marketplace-dialog";
import { pluginHref } from "../_parts/list-order";
import { PluginPage } from "../_parts/plugin-page";
import { PluginSourceStep } from "../_parts/plugin-source-step";

const NEW_PATH = "/next/plugins/new";

/**
 * /next: a new plugin. First where it comes from (a repository, a
 * marketplace, or blank); a blank one opens its page, the same page a saved
 * plugin has, with Create in the bar. The draft lives here, so going back to
 * the first step and forward again keeps it.
 */
export default function NextNewPluginPage() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const sourceParam = searchParams.get("source");
  const isConfigure = sourceParam === "blank";

  const [blank] = useState(blankPluginDraft);
  const [draft, setDraft] = useState<PluginDraft>(blank);
  const [leaving, setLeaving] = useState(false);
  const isDirty = !leaving && isPluginDraftDirty(draft, blank);

  const [importing, setImporting] = useState<{
    repoUrl: string;
    autoDiscover: boolean;
  } | null>(
    sourceParam === "marketplace" ? { repoUrl: "", autoDiscover: false } : null,
  );

  const plugins = usePlugins();
  // With no plugin to list, Plugins opens here: the page says what a plugin
  // is and has no list to go back to. The cards wait until that is known,
  // so they don't jump when the sentence arrives above them.
  const isFirstPlugin = plugins.data?.length === 0;
  const isFirstPluginUnknown = plugins.isPending && plugins.isFetching;
  usePageTitle(isConfigure ? null : "Add a plugin");

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {isConfigure ? (
        <PluginPage
          create={{
            draft,
            setDraft,
            isDirty,
            onCreated: (id) => {
              setLeaving(true);
              router.push(pluginHref(id));
            },
          }}
          headerExtra={
            <Button
              type="button"
              variant="ghost"
              onClick={() => router.push(NEW_PATH)}
            >
              <ArrowLeft aria-hidden />
              <span className="max-sm:sr-only">Change source</span>
            </Button>
          }
        />
      ) : (
        <>
          {/* A draft kept from the next step: "Stay and save" goes back to
              it, where Create is. */}
          <UnsavedPageGuard
            changes={isDirty ? ["the new plugin"] : []}
            onSave={() => router.push(`${NEW_PATH}?source=blank`)}
          />
          {isFirstPlugin ? (
            <PageBar title="Plugins" />
          ) : (
            <PageBar back={{ label: "Plugins", href: "/next/plugins" }} />
          )}
          <div className={cn(PAGE_COLUMN_CLASS, "pt-8 pb-16")}>
            {isFirstPlugin ? (
              <h2 className="pb-4 text-lg font-medium text-strong">
                Add your first plugin
              </h2>
            ) : (
              <h1 className="pb-8 text-2xl leading-8 font-medium text-strong">
                Add a plugin
              </h1>
            )}
            {!isFirstPluginUnknown && (
              <PluginSourceStep
                isFirstPlugin={isFirstPlugin}
                onImport={() =>
                  setImporting({ repoUrl: "", autoDiscover: false })
                }
                onBlank={() => router.push(`${NEW_PATH}?source=blank`)}
                onImportMarketplace={(repoUrl) =>
                  setImporting({ repoUrl, autoDiscover: true })
                }
              />
            )}
          </div>
        </>
      )}

      <ImportMarketplaceDialog
        open={importing !== null}
        initialRepoUrl={importing?.repoUrl ?? ""}
        autoDiscover={importing?.autoDiscover ?? false}
        onOpenChange={(open) => {
          if (!open) setImporting(null);
        }}
        onImported={() => {
          setLeaving(true);
          router.push("/next/plugins");
        }}
      />
    </div>
  );
}
