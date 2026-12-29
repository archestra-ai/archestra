"use client";

import {
  type archestraApiTypes,
  PLUGIN_MARKETPLACE_IMPORT_LIMIT,
} from "@archestra/shared";
import { ArrowLeft, CheckCircle2, Github, Search, SearchX } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { ConnectClient } from "@/app/connection/clients";
import { OsLogos } from "@/app/connection/os-logos";
import {
  CONNECT_PLATFORM_OPTIONS,
  type ConnectPlatformOption,
  platformLabels,
} from "@/app/connection/platform.utils";
import { PluginClientIcon } from "@/app/plugins/_parts/plugin-client-icon";
import { SkillContentEditor } from "@/app/skills/_parts/skill-content-editor";
import { GitAccessStep } from "@/components/git/git-access-step";
import { GitProviderStep } from "@/components/git/git-provider-step";
import { GitRepositoryStep } from "@/components/git/git-repository-step";
import {
  gitAuthFields,
  resolveGitRepository,
} from "@/components/git/git-source";
import {
  GIT_SOURCE_STEP_INDEX,
  gitSourceStepLabels,
  useGitSourceSteps,
} from "@/components/git/git-source-steps";
import {
  type RepositoryReadFailure,
  RepositoryReadNotice,
} from "@/components/git/repository-read-notice";
import type { InitialPermissionGrant } from "@/components/initial-resource-permissions";
import { Avatar } from "@/components/kit/avatar";
import { Button } from "@/components/kit/button";
import { Checkbox } from "@/components/kit/checkbox";
import { Chip } from "@/components/kit/chip";
import { Dialog } from "@/components/kit/dialog";
import { Field, Input } from "@/components/kit/field";
import { Notice } from "@/components/kit/notice";
import { RowList, RowListItem } from "@/components/kit/row-list";
import { Select } from "@/components/kit/select";
import { Spinner } from "@/components/kit/skeleton";
import { Stepper } from "@/components/kit/steps";
import { ResourceAccessSection } from "@/components/resource-access-section";
import {
  type GithubPluginMarketplace,
  useDiscoverGithubPluginMarketplace,
  useImportGithubPluginMarketplace,
  usePlugins,
  usePreviewGithubPlugin,
} from "@/lib/plugins/plugin.query";
import {
  asSentence,
  type ImportRow,
  importCountsLine,
  importRows,
  initialSelection,
  type MarketplaceEntry,
  marketplaceClientOptions,
  marketplaceEntryKey,
  toggleAllVisible,
  toggleSelection,
} from "./import-marketplace-model";
import { clientLabel } from "./plugin-marks";

type ImportMarketplaceBody =
  archestraApiTypes.ImportGithubPluginMarketplaceData["body"];
type SyncInterval = "15m" | "1h" | "1d";

/**
 * Imports plugins from a GitHub or GitLab repository: where it is (host,
 * access, repository), then which of its plugins to add, for which clients
 * and platforms, how often to check for new commits and who can use them.
 * A popular marketplace skips straight to the scan. Previewing a plugin's
 * files happens in this dialog, not one on top of it.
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
  const { data: existingPlugins = [] } = usePlugins(open);

  const [marketplace, setMarketplace] =
    useState<GithubPluginMarketplace | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [anchor, setAnchor] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [selectedOnly, setSelectedOnly] = useState(false);
  const [previewEntry, setPreviewEntry] = useState<MarketplaceEntry | null>(
    null,
  );
  // A scan ends without plugins in two ways: the repository could not be
  // read (its access is the thing to change), or it was read and holds
  // nothing that can be imported. The API says which.
  const [discoverError, setDiscoverError] = useState<
    | { kind: "failed"; failure: RepositoryReadFailure }
    | { kind: "nothing-to-import"; reason: string }
    | null
  >(null);
  const [initialGrants, setInitialGrants] = useState<InitialPermissionGrant[]>(
    [],
  );
  const [syncInterval, setSyncInterval] = useState<SyncInterval>("1d");
  // Marketplaces don't say which systems their plugins set up on.
  const [platforms, setPlatforms] = useState<ConnectPlatformOption[]>(() => [
    ...CONNECT_PLATFORM_OPTIONS,
  ]);
  const [clients, setClients] = useState<ConnectClient[]>([]);

  const resolved = source.resolved;
  const repositoryFields = resolved.ok
    ? {
        repoUrl: resolved.repoUrl,
        ...(resolved.ref && { ref: resolved.ref }),
        ...source.auth,
      }
    : null;

  const importedKeys = useMemo(
    () =>
      new Set(
        existingPlugins
          .filter(
            (plugin) =>
              plugin.sourceMarketplaceRepo &&
              plugin.sourceMarketplacePluginName,
          )
          .map((plugin) =>
            marketplaceEntryKey({
              repo: plugin.sourceMarketplaceRepo as string,
              pluginName: plugin.sourceMarketplacePluginName as string,
              clientType: plugin.clientType,
            }),
          ),
      ),
    [existingPlugins],
  );
  const isImported = (row: { name: string; clientType: string | null }) =>
    importedKeys.has(
      marketplaceEntryKey({
        repo: marketplace?.repoUrl ?? source.repository.input,
        pluginName: row.name,
        clientType: row.clientType,
      }),
    );

  const resetSelectStep = () => {
    setMarketplace(null);
    setSearch("");
    setSelectedOnly(false);
    setPreviewEntry(null);
    previewPlugin.reset();
  };
  const reset = () => {
    source.reset();
    resetSelectStep();
    setSelected(new Set());
    setAnchor(null);
    setDiscoverError(null);
    setInitialGrants([]);
    setSyncInterval("1d");
    setPlatforms([...CONNECT_PLATFORM_OPTIONS]);
    setClients([]);
  };
  const close = (next: boolean) => {
    if (!next) reset();
    onOpenChange(next);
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
      const detected = marketplaceClientOptions(data.entries);
      setClients(detected);
      setAnchor(null);
      setSelected(
        initialSelection({
          rows: importRows(data.entries),
          clients: detected,
          isImported: (row) =>
            importedKeys.has(
              marketplaceEntryKey({
                repo: data.repoUrl,
                pluginName: row.name,
                clientType: row.clientType,
              }),
            ),
        }),
      );
    } else if (errorMessage) {
      setDiscoverError({
        kind: "failed",
        failure: { code: errorCode, message: errorMessage },
      });
    } else if (data?.reason) {
      setDiscoverError({ kind: "nothing-to-import", reason: data.reason });
    }
  };

  useEffect(() => {
    if (!open || !initialRepoUrl) return;
    // The marketplace list holds public github.com repositories: skip past
    // the host and access steps.
    source.startOnPublicGithub(initialRepoUrl);
    if (!autoDiscover) return;
    const initial = resolveGitRepository({
      provider: "github",
      access: { kind: "public" },
      input: initialRepoUrl,
    });
    void handleDiscover({
      repoUrl: initial.ok ? initial.repoUrl : initialRepoUrl,
      ...gitAuthFields({ provider: "github", access: { kind: "public" } }),
    });
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- only on open
  }, [open]);

  const rows = useMemo(
    () => importRows(marketplace?.entries ?? []),
    [marketplace],
  );
  const availableClients = useMemo(
    () => marketplaceClientOptions(rows),
    [rows],
  );
  const inClients = (row: ImportRow) =>
    clients.some((client) => client.id === row.clientType);
  const term = search.trim().toLowerCase();
  const visibleRows = rows.filter(
    (row) =>
      (!selectedOnly || selected.has(row.key)) &&
      inClients(row) &&
      (!term ||
        row.name.toLowerCase().includes(term) ||
        row.description?.toLowerCase().includes(term)),
  );
  const selectableKeys = visibleRows
    .filter((row) => row.supported && !isImported(row))
    .map((row) => row.key);
  const allVisibleSelected =
    selectableKeys.length > 0 &&
    selectableKeys.every((key) => selected.has(key));
  const someVisibleSelected = selectableKeys.some((key) => selected.has(key));
  const limitReached = selected.size >= PLUGIN_MARKETPLACE_IMPORT_LIMIT;
  const narrowed = !!term || selectedOnly;
  const selectAllLabel = allVisibleSelected
    ? narrowed
      ? "Deselect visible"
      : "Deselect all"
    : limitReached && someVisibleSelected
      ? narrowed
        ? "Deselect visible"
        : "Clear batch"
      : term
        ? `Select visible (up to ${PLUGIN_MARKETPLACE_IMPORT_LIMIT})`
        : `Select up to ${PLUGIN_MARKETPLACE_IMPORT_LIMIT}`;

  // Counted over the clients in view: a Claude Code entry's Desktop copy is
  // a row of its own.
  const countedRows = rows.filter(inClients);
  const totalImportable = countedRows.filter(
    (row) => row.supported && !isImported(row),
  ).length;

  const changeClients = (next: string[]) => {
    const nextClients = availableClients.filter((client) =>
      next.includes(client.id),
    );
    setClients(nextClients);
    const allowed = new Set(next);
    setSelected(
      (current) =>
        new Set(
          [...current].filter((key) => {
            const row = rows.find((candidate) => candidate.key === key);
            return !!row && allowed.has(row.clientType ?? "");
          }),
        ),
    );
  };

  const openPreview = (entry: MarketplaceEntry) => {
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

  const handleImport = async () => {
    if (!marketplace || !repositoryFields) return;
    const entries = rows.filter(
      (row) => selected.has(row.key) && row.supported,
    );
    const result = await importMarketplace
      .mutateAsync({
        ...repositoryFields,
        // null imports the plugin folders of a repository without a
        // manifest. The route takes null; the generated type drops it.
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
      })
      .catch(() => null);
    // Leave only when something was created; the toasts say what wasn't.
    if (result && result.created.length > 0) {
      close(false);
      onImported?.();
    }
  };

  const isSelectStep = marketplace !== null;
  const isScanning = autoDiscover && !isSelectStep && !discoverError;
  const repoLabel = resolved.ok ? resolved.label : source.repository.input;
  const avatarUrl = resolved.ok ? resolved.avatarUrl : null;

  // ===== Preview of one plugin's files =====
  if (previewEntry) {
    return (
      <Dialog
        open={open}
        onOpenChange={close}
        title={previewEntry.name || "Preview plugin"}
        description="Its files, before it is imported."
        size="xl"
        fixedHeight
        footer={
          <Button
            type="button"
            onClick={() => {
              setPreviewEntry(null);
              previewPlugin.reset();
            }}
          >
            <ArrowLeft aria-hidden />
            Back to the list
          </Button>
        }
      >
        {previewPlugin.isError ? (
          <Notice tone="error">The preview couldn't be loaded.</Notice>
        ) : previewPlugin.isPending || !previewPlugin.data ? (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <Spinner />
            Loading the plugin…
          </p>
        ) : (
          <SkillContentEditor
            manifest={null}
            files={previewPlugin.data.files.map(
              ({ path, content, encoding }) => ({ path, content, encoding }),
            )}
            onManifestChange={() => {}}
            onFilesChange={() => {}}
            readOnly
            readOnlyMarker={false}
            downloadName={previewEntry.name}
            className="h-full"
          />
        )}
      </Dialog>
    );
  }

  return (
    <Dialog
      open={open}
      onOpenChange={close}
      title={
        isScanning
          ? "Scanning repository"
          : isSelectStep
            ? "Choose plugins to import"
            : "Import plugins"
      }
      description={
        isSelectStep && !marketplace.marketplacePath
          ? "No marketplace file. These are its plugin folders."
          : undefined
      }
      size="xl"
      fixedHeight={isSelectStep}
      footer={
        isScanning ? (
          <Button type="button" onClick={() => close(false)}>
            Cancel
          </Button>
        ) : isSelectStep ? (
          <>
            <Button
              type="button"
              onClick={autoDiscover ? () => close(false) : resetSelectStep}
            >
              {autoDiscover ? "Cancel" : "Back"}
            </Button>
            <Button
              type="button"
              variant="primary"
              disabled={
                selected.size === 0 ||
                selected.size > PLUGIN_MARKETPLACE_IMPORT_LIMIT ||
                platforms.length === 0 ||
                importMarketplace.isPending
              }
              onClick={() => void handleImport()}
            >
              {importMarketplace.isPending && (
                <Spinner className="text-current" />
              )}
              {importMarketplace.isPending
                ? "Importing…"
                : `Import${selected.size > 0 ? ` (${selected.size})` : ""}`}
            </Button>
          </>
        ) : (
          <>
            {source.step !== "provider" && (
              <Button
                type="button"
                variant="ghost"
                className="sm:mr-auto"
                onClick={source.back}
              >
                <ArrowLeft aria-hidden />
                Back
              </Button>
            )}
            <Button type="button" onClick={() => close(false)}>
              Cancel
            </Button>
            {source.step === "access" && (
              <Button
                type="button"
                variant="primary"
                disabled={!source.access}
                onClick={() => source.setStep("repo")}
              >
                Continue
              </Button>
            )}
            {source.step === "repo" && (
              <Button
                type="button"
                variant="primary"
                disabled={!source.resolved.ok || discover.isPending}
                onClick={() =>
                  repositoryFields && void handleDiscover(repositoryFields)
                }
              >
                {discover.isPending && <Spinner className="text-current" />}
                {discover.isPending ? "Scanning…" : "Find plugins"}
              </Button>
            )}
          </>
        )
      }
    >
      {isScanning ? (
        <div className="flex flex-col items-center justify-center gap-4 py-12">
          <Avatar
            src={avatarUrl ? `${avatarUrl}?size=128` : null}
            alt=""
            fallback={<Github aria-hidden />}
            className="size-12"
          />
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <Spinner />
            <span className="font-mono text-foreground">
              {repoLabel || initialRepoUrl}
            </span>
          </p>
        </div>
      ) : isSelectStep ? (
        <div className="flex flex-col gap-6">
          <RepositoryLine
            label={repoLabel}
            avatarUrl={avatarUrl}
            onChange={autoDiscover ? undefined : resetSelectStep}
          />
          {marketplace.entries.length === 0 ? (
            <Notice tone="info" title="No plugins found">
              No marketplace file or plugin folders. Try another repository or
              branch.
            </Notice>
          ) : (
            <>
              <div className="flex flex-col gap-3">
                <div className="flex flex-wrap items-center gap-2">
                  <Input
                    aria-label="Search plugins"
                    placeholder="Search by name or description"
                    value={search}
                    onChange={(event) => setSearch(event.target.value)}
                    prefix={<Search aria-hidden className="size-4" />}
                    className="min-w-48 flex-1"
                  />
                  <Select
                    multiple
                    aria-label="Clients"
                    className="w-56"
                    value={clients.map((client) => client.id)}
                    onValueChange={changeClients}
                    valueLabel={
                      clients.length === 0
                        ? "No clients"
                        : clients.length === availableClients.length
                          ? "All clients"
                          : clients.map((client) => client.label).join(", ")
                    }
                    options={availableClients.map((client) => ({
                      value: client.id,
                      label: client.label,
                      icon: <PluginClientIcon clientType={client.id} />,
                    }))}
                  />
                </div>
                <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                  <Checkbox
                    label={selectAllLabel}
                    checked={
                      allVisibleSelected
                        ? true
                        : someVisibleSelected
                          ? "indeterminate"
                          : false
                    }
                    disabled={
                      selectableKeys.length === 0 ||
                      (limitReached && !someVisibleSelected)
                    }
                    onCheckedChange={() =>
                      setSelected((current) =>
                        toggleAllVisible({
                          selected: current,
                          visibleKeys: selectableKeys,
                        }),
                      )
                    }
                  />
                  <Button
                    type="button"
                    variant={selectedOnly ? "secondary" : "ghost"}
                    size="sm"
                    aria-pressed={selectedOnly}
                    onClick={() => setSelectedOnly((value) => !value)}
                  >
                    Selected ({selected.size})
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={selected.size === 0}
                    onClick={() => {
                      setSelected(new Set());
                      setAnchor(null);
                    }}
                  >
                    Clear selection
                  </Button>
                  <output className="ml-auto text-xs whitespace-nowrap text-muted-foreground tabular-nums">
                    {importCountsLine({
                      selected: selected.size,
                      importable: totalImportable,
                      imported: countedRows.filter(isImported).length,
                      unsupported: countedRows.filter((row) => !row.supported)
                        .length,
                    })}
                  </output>
                </div>
              </div>

              <section aria-label="Plugins to import">
                <RowList
                  empty={
                    <span className="flex items-center gap-2">
                      <SearchX aria-hidden className="size-4" />
                      {selectedOnly
                        ? "No selected plugins match."
                        : `No plugins match "${search}".`}
                    </span>
                  }
                >
                  {visibleRows.map((row) => (
                    <MarketplaceRow
                      key={`${row.key}:${row.marketplacePath}:${row.sourceRepoUrl}:${row.sourceSubdir}`}
                      row={row}
                      imported={isImported(row)}
                      checked={selected.has(row.key)}
                      selectionDisabled={limitReached && !selected.has(row.key)}
                      onToggle={(range) => {
                        setSelected((current) =>
                          toggleSelection({
                            selected: current,
                            orderedKeys: selectableKeys,
                            key: row.key,
                            anchor,
                            range,
                          }),
                        );
                        setAnchor(row.key);
                      }}
                      onPreview={() => openPreview(row)}
                    />
                  ))}
                </RowList>
              </section>

              <section
                aria-label="Import settings"
                className="flex flex-col gap-6"
              >
                {limitReached &&
                  totalImportable > PLUGIN_MARKETPLACE_IMPORT_LIMIT && (
                    <Notice
                      tone="warning"
                      title={`${PLUGIN_MARKETPLACE_IMPORT_LIMIT} plugins per import`}
                    >
                      Import this batch, then open the import again for the
                      next.
                    </Notice>
                  )}
                <div className="grid gap-4 sm:grid-cols-2">
                  <Field
                    id="marketplace-platforms"
                    label="Platforms"
                    hint="For every selected plugin."
                    error={
                      platforms.length === 0 ? "Choose a platform." : undefined
                    }
                  >
                    <Select
                      id="marketplace-platforms"
                      multiple
                      value={platforms}
                      onValueChange={(value) =>
                        setPlatforms(value as ConnectPlatformOption[])
                      }
                      valueLabel={platforms
                        .map((platform) => platformLabels[platform])
                        .join(", ")}
                      options={CONNECT_PLATFORM_OPTIONS.map((platform) => ({
                        value: platform,
                        label: platformLabels[platform],
                        icon: <OsLogos platform={platform} />,
                      }))}
                    />
                  </Field>
                  <Field
                    id="marketplace-sync-interval"
                    label="Keep in sync"
                    hint="New commits wait for your review."
                  >
                    <Select
                      id="marketplace-sync-interval"
                      value={syncInterval}
                      onValueChange={(value) =>
                        setSyncInterval(value as SyncInterval)
                      }
                      options={[
                        { value: "15m", label: "Every 15 minutes" },
                        { value: "1h", label: "Every hour" },
                        { value: "1d", label: "Once a day" },
                      ]}
                    />
                  </Field>
                </div>
                <ResourceAccessSection
                  resource="plugin"
                  grants={initialGrants}
                  onGrantsChange={setInitialGrants}
                  variant="kit"
                />
              </section>
            </>
          )}
        </div>
      ) : (
        <div className="flex flex-col gap-6">
          <Stepper
            steps={gitSourceStepLabels({
              provider: source.provider,
              last: "Plugins",
            })}
            current={GIT_SOURCE_STEP_INDEX[source.step]}
          />
          {source.step === "provider" && (
            <GitProviderStep onPick={source.pickProvider} />
          )}
          {source.step === "access" && (
            <GitAccessStep
              provider={source.provider}
              access={source.access}
              onAccessChange={source.setAccess}
            />
          )}
          {source.step === "repo" && source.access && (
            <GitRepositoryStep
              provider={source.provider}
              access={source.access}
              value={source.repository}
              onChange={source.setRepository}
              onChangeAccess={() => source.setStep("access")}
            />
          )}
          {discoverError &&
            source.step === "repo" &&
            (discoverError.kind === "nothing-to-import" ? (
              <Notice tone="warning">{asSentence(discoverError.reason)}</Notice>
            ) : (
              <RepositoryReadNotice
                failure={discoverError.failure}
                isPublicAccess={source.access?.kind === "public"}
              />
            ))}
        </div>
      )}
    </Dialog>
  );
}

/** The repository being imported from, with Change to pick another. */
function RepositoryLine({
  label,
  avatarUrl,
  onChange,
}: {
  label: string;
  avatarUrl: string | null;
  onChange?: () => void;
}) {
  return (
    <div className="flex min-w-0 items-center gap-3 rounded-lg border bg-card px-4 py-2">
      <Avatar
        src={avatarUrl ? `${avatarUrl}?size=64` : null}
        alt=""
        fallback={<Github aria-hidden />}
        size="sm"
      />
      <span className="min-w-0 flex-1 truncate font-mono text-sm text-strong">
        {label}
      </span>
      {onChange && (
        <Button type="button" variant="ghost" size="sm" onClick={onChange}>
          Change
        </Button>
      )}
    </div>
  );
}

function MarketplaceRow({
  row,
  imported,
  checked,
  selectionDisabled,
  onToggle,
  onPreview,
}: {
  row: ImportRow;
  imported: boolean;
  checked: boolean;
  selectionDisabled: boolean;
  /** `range`: a shift-click, which selects every row since the last one. */
  onToggle: (range: boolean) => void;
  onPreview: () => void;
}) {
  const name = row.name || "Unnamed plugin";
  return (
    <RowListItem
      className={checked ? "bg-muted/40" : undefined}
      icon={
        imported ? (
          <CheckCircle2 aria-label={`${name} is already imported`} />
        ) : row.supported ? (
          <Checkbox
            checked={checked}
            disabled={selectionDisabled}
            aria-label={
              checked
                ? `Deselect ${name}`
                : selectionDisabled
                  ? `Import limit reached for ${name}`
                  : `Select ${name}`
            }
            onClick={(event) => {
              event.preventDefault();
              onToggle(event.shiftKey);
            }}
          />
        ) : (
          <SearchX aria-hidden />
        )
      }
      title={
        <span className="flex min-w-0 flex-wrap items-center gap-2">
          <span
            className={
              row.supported ? "truncate" : "truncate text-muted-foreground"
            }
          >
            {name}
          </span>
          {row.clientType && (
            <Chip icon={<PluginClientIcon clientType={row.clientType} />}>
              {clientLabel(row.clientType)}
            </Chip>
          )}
          {row.version && <Chip tone="muted">v{row.version}</Chip>}
          {imported && <Chip tone="muted">Imported</Chip>}
          {!row.supported && <Chip tone="muted">Unsupported</Chip>}
        </span>
      }
      description={
        !row.supported && row.reason ? (
          <span className="truncate text-destructive">{row.reason}</span>
        ) : (
          <span className="truncate">
            {row.description || "No description"}
          </span>
        )
      }
      trailing={
        <>
          <span className="hidden text-xs whitespace-nowrap text-muted-foreground tabular-nums sm:inline">
            {row.supported && row.fileCount === 0
              ? "Files checked on import"
              : `${row.fileCount} ${row.fileCount === 1 ? "file" : "files"}`}
          </span>
          {row.supported && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-label={`Preview ${name}`}
              onClick={onPreview}
            >
              Preview
            </Button>
          )}
        </>
      }
    />
  );
}
