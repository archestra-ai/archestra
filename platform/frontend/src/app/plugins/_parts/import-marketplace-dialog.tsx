"use client";

import {
  type archestraApiTypes,
  PLUGIN_MARKETPLACE_IMPORT_LIMIT,
} from "@archestra/shared";
import type { RowSelectionState } from "@tanstack/react-table";
import {
  AlertTriangle,
  CheckCircle2,
  Eye,
  Loader2,
  PackageSearch,
  SearchX,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { ConnectionClientMultiSelect } from "@/app/connection/client-multi-select";
import { CONNECT_CLIENTS, type ConnectClient } from "@/app/connection/clients";
import { ConnectionPlatformMultiSelect } from "@/app/connection/platform-select";
import {
  CONNECT_PLATFORM_OPTIONS,
  type ConnectPlatformOption,
} from "@/app/connection/platform.utils";
import { RepositoryBar } from "@/components/git/git-setup-chrome";
import {
  gitAuthFields,
  resolveGitRepository,
} from "@/components/git/git-source";
import {
  GitSourceStepBody,
  GitSourceStepFooter,
  gitSourceStepDescription,
  useGitSourceSteps,
} from "@/components/git/git-source-steps";
import {
  ImportSelectionDialog,
  ImportSelectionList,
  ImportSettings,
} from "@/components/git/import-selection";
import {
  type RepositoryReadFailure,
  RepositoryReadNotice,
} from "@/components/git/repository-read-notice";
import type { InitialPermissionGrant } from "@/components/initial-resource-permissions";
import { ResourceAccessSection } from "@/components/resource-access-section";
import { SearchInput } from "@/components/search-input";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { FieldDescription } from "@/components/ui/field-description";
import {
  InlineNotice,
  InlineNoticeBody,
  InlineNoticeText,
} from "@/components/ui/inline-notice";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { BulkRangeSelectionController } from "@/lib/bulk-range-selection";
import {
  type GithubPluginMarketplace,
  useDiscoverGithubPluginMarketplace,
  useImportGithubPluginMarketplace,
  usePlugins,
  usePreviewGithubPlugin,
} from "@/lib/plugins/plugin.query";
import { cn } from "@/lib/utils/tailwind";
import { PluginClientIcon } from "./plugin-client-icon";
import { PluginPreviewDialog } from "./plugin-preview-dialog";

type MarketplaceEntry = GithubPluginMarketplace["entries"][number];
/** One importable row: a marketplace entry for one client. */
type ImportRow = MarketplaceEntry & { key: string };
type ImportMarketplaceBody =
  archestraApiTypes.ImportGithubPluginMarketplaceData["body"];

const CLIENT_LABELS: Record<string, string> = {
  "claude-code": "Claude Code",
  "claude-desktop": "Claude Desktop",
  "copilot-cli": "Copilot CLI",
  codex: "Codex",
  cursor: "Cursor",
};

/**
 * The marketplace import dialog: pick a GitHub or GitLab repository through
 * the shared host → access → repository steps, then choose which of its
 * plugins to add and import them pinned to the reviewed commit. A repository
 * without a marketplace manifest lists its plugin folders instead.
 */
export function ImportMarketplaceDialog({
  open,
  onOpenChange,
  onImported,
  initialRepoUrl = "",
  autoDiscover = false,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onImported?: () => void;
  initialRepoUrl?: string;
  autoDiscover?: boolean;
}) {
  const discover = useDiscoverGithubPluginMarketplace();
  const importMarketplace = useImportGithubPluginMarketplace();
  const source = useGitSourceSteps();
  const previewPlugin = usePreviewGithubPlugin();
  const { data: existingPlugins = [] } = usePlugins();

  const [marketplace, setMarketplace] =
    useState<GithubPluginMarketplace | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const rangeSelection = useRef(new BulkRangeSelectionController());
  const [search, setSearch] = useState("");
  const [selectedOnly, setSelectedOnly] = useState(false);
  const [previewEntry, setPreviewEntry] = useState<MarketplaceEntry | null>(
    null,
  );
  // A scan ends without plugins in two different ways. `failed`: the
  // repository could not be read. `nothing-to-import`: it was read, and what
  // it holds cannot be imported (no plugins, or a manifest that is not valid),
  // so its access is not the thing to change. The API says which, and its
  // sentence is shown as it is.
  const [discoverError, setDiscoverError] = useState<
    | { kind: "failed"; failure: RepositoryReadFailure }
    | { kind: "nothing-to-import"; reason: string }
    | null
  >(null);
  const [initialGrants, setInitialGrants] = useState<InitialPermissionGrant[]>(
    [],
  );
  // check cadence for every plugin selected in this import: new commits become
  // review candidates and never replace approved bytes automatically.
  const [syncInterval, setSyncInterval] = useState<"15m" | "1h" | "1d">("1d");
  // Marketplaces do not declare setup OS compatibility.
  const [platforms, setPlatforms] = useState<ConnectPlatformOption[]>(() => [
    ...CONNECT_PLATFORM_OPTIONS,
  ]);
  const [clients, setClients] = useState<ConnectClient[]>([]);

  // What the routes read: the repository, the branch to track, and the
  // provider with its credential.
  const resolved = source.resolved;
  const repositoryFields = resolved.ok
    ? {
        repoUrl: resolved.repoUrl,
        ...(resolved.ref && { ref: resolved.ref }),
        ...source.auth,
      }
    : null;

  const importedMarketplacePlugins = useMemo(
    () =>
      new Set(
        existingPlugins
          .filter(
            (plugin) =>
              plugin.sourceMarketplaceRepo &&
              plugin.sourceMarketplacePluginName,
          )
          .map((plugin) =>
            marketplaceEntryKey(
              plugin.sourceMarketplaceRepo as string,
              plugin.sourceMarketplacePluginName as string,
              plugin.clientType,
            ),
          ),
      ),
    [existingPlugins],
  );

  const reset = () => {
    source.reset();
    setMarketplace(null);
    setSelected(new Set());
    rangeSelection.current = new BulkRangeSelectionController();
    setSearch("");
    setSelectedOnly(false);
    setPreviewEntry(null);
    previewPlugin.reset();
    setDiscoverError(null);
    setInitialGrants([]);
    setSyncInterval("1d");
    setPlatforms([...CONNECT_PLATFORM_OPTIONS]);
    setClients([]);
  };

  const backToDiscover = () => {
    setMarketplace(null);
    setSearch("");
    setSelectedOnly(false);
    setPreviewEntry(null);
    previewPlugin.reset();
  };

  const handleClose = (isOpen: boolean) => {
    if (!isOpen) reset();
    onOpenChange(isOpen);
  };

  const handleDiscover = async (
    fields: NonNullable<typeof repositoryFields>,
  ) => {
    setDiscoverError(null);
    const { data, errorMessage, errorCode } =
      await discover.mutateAsync(fields);
    if (data && !data.reason) {
      setMarketplace(data);
      setPlatforms([...CONNECT_PLATFORM_OPTIONS]);
      // Only the clients the marketplace targets start selected; a Claude
      // Desktop copy of a Claude Code plugin is opt-in.
      const detectedClients = marketplaceClientOptions(data.entries);
      setClients(detectedClients);
      setSelected(
        new Set(
          importRows(data.entries)
            .filter(
              (row) =>
                row.supported &&
                detectedClients.some(
                  (client) => client.id === row.clientType,
                ) &&
                !importedMarketplacePlugins.has(
                  marketplaceEntryKey(data.repoUrl, row.name, row.clientType),
                ),
            )
            .slice(0, PLUGIN_MARKETPLACE_IMPORT_LIMIT)
            .map((row) => row.key),
        ),
      );
    } else {
      if (errorMessage) {
        setDiscoverError({
          kind: "failed",
          failure: { code: errorCode, message: errorMessage },
        });
      } else if (data?.reason) {
        setDiscoverError({ kind: "nothing-to-import", reason: data.reason });
      }
    }
  };

  useEffect(() => {
    if (!open || !initialRepoUrl) return;
    // The marketplace list holds public github.com repositories: skip straight
    // past the host and access steps.
    source.startOnPublicGithub(initialRepoUrl);
    if (!autoDiscover) return;
    const initial = resolveGitRepository({
      provider: "github",
      access: { kind: "public" },
      input: initialRepoUrl,
    });
    handleDiscover({
      repoUrl: initial.ok ? initial.repoUrl : initialRepoUrl,
      ...gitAuthFields({ provider: "github", access: { kind: "public" } }),
    });
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- only fire on open
  }, [open]);

  const handleImport = async () => {
    if (!marketplace || !repositoryFields) return;
    const entries = rows.filter(
      (row) => selected.has(row.key) && row.supported,
    );
    const result = await importMarketplace.mutateAsync({
      ...repositoryFields,
      // null imports the plugin folders of a repository without a manifest.
      // The route takes null, but the generated type drops it from the enum.
      marketplacePath:
        marketplace.marketplacePath as ImportMarketplaceBody["marketplacePath"],
      approvedCommitSha: marketplace.commitSha,
      trackingRef: marketplace.ref,
      selected: entries.map((entry) => ({
        name: entry.name,
        displayName: entry.name,
        description: entry.description,
        clientType: entry.clientType ?? "claude-code",
        supportedPlatforms: platforms.map((platform) =>
          platform === "windows" ? "windows" : "posix",
        ),
        sourceRepoUrl: entry.sourceRepoUrl ?? marketplace.repoUrl,
        sourceRef: entry.sourceRef,
        sourceSubdir: entry.sourceSubdir,
        approvedSourceSha: entry.sourceCommitSha ?? marketplace.commitSha,
        exclude: [],
      })),
      initialGrants: initialGrants.map(({ subject, actions }) => ({
        subject,
        actions,
      })),
      syncInterval,
    });
    // only leave the dialog when something was actually created; a zero-create
    // result means every selected entry was skipped or failed and the
    // mutation's toasts already said so.
    if (result && result.created.length > 0) {
      handleClose(false);
      onImported?.();
    }
  };

  const toggle = (name: string, range: boolean) => {
    setSelected((prev) => {
      const current = toRowSelectionState(prev);
      const orderedIds = selectableFiltered
        .filter(
          (entry) =>
            prev.has(entry.key) || prev.size < PLUGIN_MARKETPLACE_IMPORT_LIMIT,
        )
        .map((entry) => entry.key);
      const next = rangeSelection.current.update({
        current,
        orderedIds,
        targetId: name,
        range,
      });

      if (!current[name]) {
        const additions = orderedIds.filter((id) => next[id] && !current[id]);
        const remaining = Math.max(
          0,
          PLUGIN_MARKETPLACE_IMPORT_LIMIT - prev.size,
        );
        for (const id of additions.slice(remaining)) {
          delete next[id];
        }
      }
      return toSelectionSet(next);
    });
  };

  const handleClientsChange = (nextClients: ConnectClient[]) => {
    setClients(nextClients);
    const allowedClientIds = new Set(nextClients.map((client) => client.id));
    const rowsByKey = new Map(rows.map((row) => [row.key, row]));
    setSelected(
      (current) =>
        new Set(
          [...current].filter((key) => {
            const row = rowsByKey.get(key);
            return row && allowedClientIds.has(row.clientType);
          }),
        ),
    );
  };

  const handlePreview = (entry: MarketplaceEntry) => {
    if (!entry.sourceRepoUrl || !entry.sourceCommitSha) return;
    setPreviewEntry(entry);
    previewPlugin.reset();
    previewPlugin.mutate({
      repoUrl: entry.sourceRepoUrl,
      ref: entry.sourceCommitSha,
      subdir: entry.sourceSubdir,
      exclude: [],
      ...source.auth,
    });
  };

  const rows = useMemo(
    () => importRows(marketplace?.entries ?? []),
    [marketplace],
  );

  const filteredEntries = useMemo(() => {
    const q = search.trim().toLowerCase();
    return rows.filter(
      (entry) =>
        (!selectedOnly || selected.has(entry.key)) &&
        clients.some((client) => client.id === entry.clientType) &&
        (!q ||
          entry.name.toLowerCase().includes(q) ||
          entry.description?.toLowerCase().includes(q)),
    );
  }, [clients, rows, search, selectedOnly, selected]);

  const availableClients = useMemo(
    () => marketplaceClientOptions(rows),
    [rows],
  );

  const selectableFiltered = useMemo(
    () =>
      filteredEntries.filter(
        (entry) =>
          entry.supported &&
          !importedMarketplacePlugins.has(
            marketplaceEntryKey(
              marketplace?.repoUrl ?? source.repository.input,
              entry.name,
              entry.clientType,
            ),
          ),
      ),
    [
      filteredEntries,
      importedMarketplacePlugins,
      marketplace,
      source.repository.input,
    ],
  );

  const allFilteredSelected =
    selectableFiltered.length > 0 &&
    selectableFiltered.every((entry) => selected.has(entry.key));

  const someFilteredSelected =
    !allFilteredSelected &&
    selectableFiltered.some((entry) => selected.has(entry.key));

  const selectedFilteredCount = selectableFiltered.filter((entry) =>
    selected.has(entry.key),
  ).length;
  const selectionLimitReached =
    selected.size >= PLUGIN_MARKETPLACE_IMPORT_LIMIT;

  const toggleAllFiltered = () => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (
        allFilteredSelected ||
        (next.size >= PLUGIN_MARKETPLACE_IMPORT_LIMIT &&
          selectedFilteredCount > 0)
      ) {
        for (const entry of selectableFiltered) next.delete(entry.key);
      } else {
        for (const entry of selectableFiltered) {
          if (next.size >= PLUGIN_MARKETPLACE_IMPORT_LIMIT) break;
          next.add(entry.key);
        }
      }
      return next;
    });
  };

  const isSelectStep = marketplace !== null;
  const isAutoDiscovering = autoDiscover && !isSelectStep && !discoverError;
  const repositoryBar = (
    <RepositoryBar
      provider={source.provider}
      label={resolved.ok ? resolved.label : source.repository.input}
      avatarUrl={resolved.ok ? resolved.avatarUrl : null}
      onChange={autoDiscover ? undefined : backToDiscover}
    />
  );

  // Counted over the clients in view: hidden clients' plugins are not part of
  // this batch, and a Claude Code entry's Desktop copy is a row of its own.
  const countedRows = filteredByClient(rows, clients);
  const isImported = (row: ImportRow) =>
    importedMarketplacePlugins.has(
      marketplaceEntryKey(marketplace?.repoUrl ?? "", row.name, row.clientType),
    );
  const totalImportable = countedRows.filter(
    (row) => row.supported && !isImported(row),
  ).length;
  const totalImported = countedRows.filter(isImported).length;
  const totalUnsupported = countedRows.filter((row) => !row.supported).length;

  return (
    <ImportSelectionDialog
      open={open}
      onOpenChange={handleClose}
      title={
        isAutoDiscovering
          ? "Scanning repository"
          : isSelectStep
            ? "Select plugins to import"
            : "Import plugins"
      }
      description={
        isAutoDiscovering
          ? "Looking for plugins."
          : isSelectStep
            ? marketplace.marketplacePath
              ? "Choose which plugins to import."
              : "No marketplace file. These are its plugin folders."
            : gitSourceStepDescription({
                step: source.step,
                provider: source.provider,
              })
      }
      size="medium"
      selecting={isSelectStep}
      footer={
        isAutoDiscovering ? (
          <Button variant="outline" onClick={() => handleClose(false)}>
            <span>Cancel</span>
          </Button>
        ) : isSelectStep ? (
          <>
            {autoDiscover ? (
              <Button variant="outline" onClick={() => handleClose(false)}>
                <span>Cancel</span>
              </Button>
            ) : (
              <Button variant="outline" onClick={backToDiscover}>
                <span>Back</span>
              </Button>
            )}
            <Button
              onClick={handleImport}
              disabled={
                selected.size === 0 ||
                selected.size > PLUGIN_MARKETPLACE_IMPORT_LIMIT ||
                importMarketplace.isPending
              }
            >
              {importMarketplace.isPending ? (
                <Loader2 className="animate-spin" />
              ) : null}
              <span>
                {importMarketplace.isPending
                  ? "Importing…"
                  : `Import${selected.size > 0 ? ` (${selected.size})` : ""}`}
              </span>
            </Button>
          </>
        ) : (
          <GitSourceStepFooter
            source={source}
            onCancel={() => handleClose(false)}
            findLabel="Find plugins"
            finding={discover.isPending}
            onFind={() => repositoryFields && handleDiscover(repositoryFields)}
          />
        )
      }
    >
      {isAutoDiscovering ? (
        <div className="flex flex-col items-center justify-center gap-4 py-10">
          <Avatar className="size-14">
            <AvatarImage
              src={
                resolved.ok && resolved.avatarUrl
                  ? `${resolved.avatarUrl}?size=128`
                  : undefined
              }
              alt=""
            />
            <AvatarFallback>
              <PackageSearch className="size-6 text-muted-foreground" />
            </AvatarFallback>
          </Avatar>
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="size-3.5 animate-spin" />
            <span className="font-mono text-foreground">
              {resolved.ok ? resolved.label : initialRepoUrl}
            </span>
          </div>
        </div>
      ) : isSelectStep ? (
        <div className="flex min-h-0 flex-1 flex-col">
          {marketplace.entries.length === 0 ? (
            <>
              {repositoryBar}
              <div className="px-4 py-8">
                <Empty>
                  <EmptyHeader>
                    <EmptyMedia variant="icon">
                      <SearchX />
                    </EmptyMedia>
                    <EmptyTitle>No plugins found</EmptyTitle>
                    <EmptyDescription>
                      No marketplace file or plugin folders. Try another
                      repository or branch.
                    </EmptyDescription>
                  </EmptyHeader>
                </Empty>
              </div>
            </>
          ) : (
            <>
              <div className="shrink-0 border-b bg-background">
                {repositoryBar}
                <div className="space-y-3 px-4 py-3">
                  <div className="space-y-2">
                    <Label htmlFor="marketplace-clients" className="sr-only">
                      Clients
                    </Label>
                    <ConnectionClientMultiSelect
                      id="marketplace-clients"
                      ariaLabel="Filter marketplace clients"
                      value={clients}
                      onValueChange={handleClientsChange}
                      options={availableClients}
                      renderIcon={(client) => (
                        <PluginClientIcon clientType={client.id} size={18} />
                      )}
                    />
                  </div>
                  <SearchInput
                    value={search}
                    onSearchChange={setSearch}
                    syncQueryParams={false}
                    placeholder="Search by name or description"
                    className="relative w-full"
                  />
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <div className="flex shrink-0 items-center gap-2">
                      <Checkbox
                        id="import-plugins-select-all"
                        checked={
                          allFilteredSelected
                            ? true
                            : someFilteredSelected
                              ? "indeterminate"
                              : false
                        }
                        disabled={
                          selectableFiltered.length === 0 ||
                          (selectionLimitReached && selectedFilteredCount === 0)
                        }
                        onCheckedChange={toggleAllFiltered}
                      />
                      <label
                        htmlFor="import-plugins-select-all"
                        className="cursor-pointer text-xs font-medium text-muted-foreground select-none hover:text-foreground peer-disabled:cursor-not-allowed peer-disabled:opacity-50 peer-disabled:hover:text-muted-foreground"
                      >
                        {allFilteredSelected
                          ? search.trim() || selectedOnly
                            ? "Deselect visible"
                            : "Deselect all"
                          : selectionLimitReached && selectedFilteredCount > 0
                            ? search.trim() || selectedOnly
                              ? "Deselect visible"
                              : "Clear batch"
                            : search.trim()
                              ? `Select visible (up to ${PLUGIN_MARKETPLACE_IMPORT_LIMIT})`
                              : `Select up to ${PLUGIN_MARKETPLACE_IMPORT_LIMIT}`}
                      </label>
                    </div>
                    <div className="flex items-center gap-1">
                      <Button
                        variant={selectedOnly ? "secondary" : "ghost"}
                        size="xs"
                        aria-pressed={selectedOnly}
                        onClick={() => setSelectedOnly((value) => !value)}
                      >
                        <span>Selected ({selected.size})</span>
                      </Button>
                      <Button
                        variant="ghost"
                        size="xs"
                        disabled={selected.size === 0}
                        onClick={() => {
                          setSelected(new Set());
                          rangeSelection.current =
                            new BulkRangeSelectionController();
                        }}
                      >
                        <span>Clear selection</span>
                      </Button>
                    </div>
                    <span className="ml-auto text-xs tabular-nums text-muted-foreground">
                      {selected.size} of {totalImportable} selected
                      {totalImportable > PLUGIN_MARKETPLACE_IMPORT_LIMIT &&
                        ` · ${PLUGIN_MARKETPLACE_IMPORT_LIMIT} max per import`}
                      {totalImported > 0 && ` · ${totalImported} imported`}
                      {totalUnsupported > 0 &&
                        ` · ${totalUnsupported} unsupported`}
                    </span>
                  </div>
                </div>
              </div>
              <ImportSelectionList label="Plugins to import">
                {filteredEntries.length === 0 ? (
                  <div className="px-4 py-8">
                    <Empty>
                      <EmptyHeader>
                        <EmptyMedia variant="icon">
                          <SearchX />
                        </EmptyMedia>
                        <EmptyTitle>No matches</EmptyTitle>
                        <EmptyDescription>
                          {selectedOnly
                            ? "No selected plugins match your search."
                            : `No plugins match “${search}”.`}
                        </EmptyDescription>
                      </EmptyHeader>
                    </Empty>
                  </div>
                ) : (
                  <ul className="divide-y">
                    {filteredEntries.map((entry) => (
                      <MarketplaceEntryRow
                        key={`${entry.key}:${entry.marketplacePath}:${entry.sourceRepoUrl}:${entry.sourceSubdir}`}
                        entry={entry}
                        exists={importedMarketplacePlugins.has(
                          marketplaceEntryKey(
                            marketplace.repoUrl,
                            entry.name,
                            entry.clientType,
                          ),
                        )}
                        checked={selected.has(entry.key)}
                        selectionDisabled={
                          selectionLimitReached && !selected.has(entry.key)
                        }
                        onToggle={(range) => toggle(entry.key, range)}
                        onPreview={() => handlePreview(entry)}
                      />
                    ))}
                  </ul>
                )}
              </ImportSelectionList>
            </>
          )}
          {marketplace.entries.length > 0 ? (
            <ImportSettings>
              {selectionLimitReached &&
                totalImportable > PLUGIN_MARKETPLACE_IMPORT_LIMIT && (
                  <InlineNotice className="items-start">
                    <AlertTriangle className="mt-0.5" />
                    <InlineNoticeBody>
                      <span className="font-medium">
                        {PLUGIN_MARKETPLACE_IMPORT_LIMIT}-plugin import limit
                      </span>
                      <InlineNoticeText>
                        Import this batch, then reopen for the next.
                      </InlineNoticeText>
                    </InlineNoticeBody>
                  </InlineNotice>
                )}

              <div className="space-y-2">
                <Label htmlFor="marketplace-platforms">Platforms</Label>
                <ConnectionPlatformMultiSelect
                  id="marketplace-platforms"
                  value={platforms}
                  onValueChange={setPlatforms}
                />
                <FieldDescription>
                  Applies to every selected plugin.
                </FieldDescription>
              </div>
              <div className="space-y-2">
                <Label htmlFor="marketplace-sync-interval">Keep in sync</Label>
                <FieldDescription>
                  New commits wait for your review.
                </FieldDescription>
                <Select
                  value={syncInterval}
                  onValueChange={(value) =>
                    setSyncInterval(value as typeof syncInterval)
                  }
                >
                  <SelectTrigger
                    id="marketplace-sync-interval"
                    className="w-full"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="15m">Every 15 minutes</SelectItem>
                    <SelectItem value="1h">Every hour</SelectItem>
                    <SelectItem value="1d">Once a day</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <ResourceAccessSection
                resource="plugin"
                grants={initialGrants}
                onGrantsChange={setInitialGrants}
              />
            </ImportSettings>
          ) : null}
        </div>
      ) : (
        <div className="space-y-5">
          <GitSourceStepBody source={source} lastLabel="Plugins" />
          {discoverError && source.step === "repo" ? (
            discoverError.kind === "nothing-to-import" ? (
              <InlineNotice>
                <AlertTriangle />
                <span className="font-medium">
                  {asSentence(discoverError.reason)}
                </span>
              </InlineNotice>
            ) : (
              <RepositoryReadNotice
                failure={discoverError.failure}
                isPublicAccess={source.access?.kind === "public"}
              />
            )
          ) : null}
        </div>
      )}
      <PluginPreviewDialog
        pluginName={previewEntry?.name ?? null}
        preview={previewPlugin.data ?? null}
        isLoading={previewPlugin.isPending}
        hasError={previewPlugin.isError}
        open={previewEntry !== null}
        onOpenChange={(isOpen) => {
          if (!isOpen) {
            setPreviewEntry(null);
            previewPlugin.reset();
          }
        }}
      />
    </ImportSelectionDialog>
  );
}

function MarketplaceEntryRow({
  entry,
  exists,
  checked,
  selectionDisabled,
  onToggle,
  onPreview,
}: {
  entry: ImportRow;
  exists: boolean;
  checked: boolean;
  selectionDisabled: boolean;
  onToggle: (range: boolean) => void;
  onPreview: () => void;
}) {
  const clientLabel = entry.clientType
    ? (CLIENT_LABELS[entry.clientType] ?? entry.clientType)
    : null;
  return (
    <li
      className={cn(
        "group relative flex items-center gap-3 px-4 py-3 transition-colors",
        !entry.supported
          ? "bg-muted/20"
          : exists
            ? "bg-muted/20"
            : checked
              ? "bg-primary/5"
              : "hover:bg-muted/40",
      )}
    >
      <label
        htmlFor={exists ? undefined : `import-plugin-${entry.key}`}
        className={cn(
          "flex min-w-0 flex-1 items-center gap-3 text-left",
          entry.supported && !exists && !selectionDisabled
            ? "cursor-pointer"
            : "cursor-not-allowed",
        )}
      >
        {exists ? (
          <CheckCircle2
            className="size-4 shrink-0 text-muted-foreground"
            aria-label={`${entry.name} is already imported`}
          />
        ) : entry.supported ? (
          <Checkbox
            id={`import-plugin-${entry.key}`}
            checked={checked}
            disabled={selectionDisabled}
            onClick={(event) => {
              event.preventDefault();
              onToggle(event.shiftKey);
            }}
            className="shrink-0"
            aria-label={
              checked
                ? `Deselect ${entry.name}`
                : selectionDisabled
                  ? `Selection limit reached for ${entry.name}`
                  : `Select ${entry.name}`
            }
          />
        ) : (
          <SearchX
            className="size-4 shrink-0 text-muted-foreground"
            aria-hidden
          />
        )}
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 sm:flex-nowrap">
            <span
              className={cn(
                "basis-full truncate text-sm font-medium sm:basis-auto",
                !entry.supported && "text-muted-foreground",
              )}
            >
              {entry.name || "Unnamed plugin"}
            </span>
            {clientLabel && (
              <Badge variant="outline" className="shrink-0 font-normal">
                {clientLabel}
              </Badge>
            )}
            {entry.version && (
              <Badge variant="secondary" className="shrink-0 font-normal">
                v{entry.version}
              </Badge>
            )}
            {!entry.supported && (
              <span className="shrink-0 text-[11px] font-medium text-muted-foreground">
                Unsupported
              </span>
            )}
            {exists && (
              <span className="shrink-0 text-[11px] font-medium text-muted-foreground">
                Imported
              </span>
            )}
          </div>
          <div className="truncate text-xs text-muted-foreground">
            {entry.description || (
              <span className="italic">No description</span>
            )}
          </div>
          {!entry.supported && entry.reason && (
            <div className="truncate text-xs text-destructive">
              {entry.reason}
            </div>
          )}
        </div>
      </label>
      <div className="flex shrink-0 items-center gap-3">
        <span className="hidden text-xs tabular-nums text-muted-foreground sm:inline">
          {entry.supported && entry.fileCount === 0
            ? "Files checked on import"
            : `${entry.fileCount} ${entry.fileCount === 1 ? "file" : "files"}`}
        </span>
        {entry.supported && (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="text-muted-foreground opacity-100 transition-opacity sm:opacity-0 sm:group-hover:opacity-100 focus-visible:opacity-100"
            onClick={onPreview}
            aria-label={`Preview ${entry.name}`}
          >
            <Eye className="size-3.5" />
            <span className="sr-only sm:not-sr-only">Preview</span>
          </Button>
        )}
      </div>
    </li>
  );
}

function marketplaceEntryKey(
  repo: string,
  pluginName: string,
  clientType: string | null,
): string {
  return `${normalizeRepository(repo)}::${pluginName.toLowerCase()}::${clientType}`;
}

/**
 * Every importable row. Claude Desktop installs Claude Code's plugin format,
 * so each Claude Code entry also gets a Claude Desktop row.
 */
function importRows(entries: readonly MarketplaceEntry[]): ImportRow[] {
  const desktopNames = new Set(
    entries
      .filter((entry) => entry.clientType === "claude-desktop")
      .map((entry) => entry.name),
  );
  return entries.flatMap((entry) => {
    const row = { ...entry, key: `${entry.clientType}:${entry.name}` };
    // A marketplace's own Desktop entry wins over the copy made from Claude Code.
    return entry.clientType === "claude-code" && !desktopNames.has(entry.name)
      ? [
          row,
          {
            ...entry,
            clientType: "claude-desktop" as const,
            key: `claude-desktop:${entry.name}`,
          },
        ]
      : [row];
  });
}

function filteredByClient(
  rows: readonly ImportRow[],
  clients: readonly ConnectClient[],
): ImportRow[] {
  return rows.filter((row) =>
    clients.some((client) => client.id === row.clientType),
  );
}

function marketplaceClientOptions(
  entries: readonly MarketplaceEntry[],
): ConnectClient[] {
  return CONNECT_CLIENTS.filter((client) =>
    entries.some((entry) => entry.clientType === client.id),
  );
}

/** `owner/repo` or `group/sub/project`, whatever host or form it came in. */
function normalizeRepository(value: string): string {
  const path = value
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\/+$/, "")
    .replace(/\.git$/, "");
  const [first, ...rest] = path.split("/");
  return first.includes(".") || first.includes(":") ? rest.join("/") : path;
}

function toRowSelectionState(selected: Set<string>): RowSelectionState {
  return Object.fromEntries([...selected].map((id) => [id, true]));
}

function toSelectionSet(selection: RowSelectionState): Set<string> {
  return new Set(
    Object.entries(selection)
      .filter(([, selected]) => selected)
      .map(([id]) => id),
  );
}

/** The API's reason with a full stop, as the dialog's other notices end. */
function asSentence(reason: string): string {
  const trimmed = reason.trim();
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}
