"use client";

import { KeyRound, Plus } from "lucide-react";
import { useMemo, useState } from "react";
import {
  CredentialRow,
  DeleteCredentialDialog,
} from "@/app/next/account/_parts/credential-row";
import { ResourceListActions } from "@/components/kit/access/resource-list-actions";
import { Button } from "@/components/kit/button";
import { ConfirmDialog } from "@/components/kit/dialog";
import { EmptyCard } from "@/components/kit/empty-card";
import {
  FilterBar,
  type FilterCategory,
  FilterSingleChoice,
} from "@/components/kit/filter-bar";
import { LoadError } from "@/components/kit/load-error";
import { PAGE_COLUMN_CLASS, PageBar } from "@/components/kit/page-header";
import { Pagination } from "@/components/kit/pagination";
import { Skeleton } from "@/components/kit/skeleton";
import {
  Table,
  TableBody,
  TableCard,
  TableEmpty,
  TableHeader,
  Td,
  Th,
  Tr,
} from "@/components/kit/table";
import { useAccessFilterCategories } from "@/components/list-filters/access-filter";
import {
  RESOURCE_ACCESS_FILTER_PARAMS,
  useResourceAccessParam,
} from "@/components/resource-access-filter";
import { RuntimeCredentialConnectionDialog } from "@/components/runtime-credential-connection-dialog";
import { RuntimeCredentialDefinitionDialog } from "@/components/settings/runtime-credential-definition-dialog";
import { CREDENTIAL_KIND_LABELS } from "@/components/settings/runtime-credentials-section";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useGitCredentials } from "@/lib/git-credentials.query";
import { useDataTableQueryParams } from "@/lib/hooks/use-data-table-query-params";
import {
  type RuntimeCredentialDefinition,
  useDeleteRuntimeCredentialConnection,
  useFilteredRuntimeCredentials,
} from "@/lib/runtime-credentials.query";
import { cn } from "@/lib/utils/tailwind";

const PAGE_SIZES = [10, 20, 50, 100];

/** Columns leave as the card narrows, least useful first. */
const COLUMN = {
  kind: "hidden w-[152px] @xl:table-cell",
  providedBy: "hidden w-[120px] @[42rem]:table-cell",
};

type Scope = "organization" | "personal";

const SCOPE_LABELS: Record<Scope, string> = {
  organization: "Organization",
  personal: "Each user",
};

/**
 * The organization's credentials: secrets and sign-ins agents, MCP servers,
 * skills and knowledge use, whether the organization provides the value or
 * each user connects their own. Add, connect or replace a value, disconnect
 * it, edit and delete, and set who has access to every credential.
 */
export default function NextCredentialsSettingsPage() {
  // A reader without credential:create (Settings reached through a grant on
  // one organization credential) still adds credentials just for themselves,
  // as in Personal Settings.
  const { data: canCreateShared } = useHasPermissions({
    credential: ["create"],
  });
  const personalCreate = canCreateShared === false;
  const [adding, setAdding] = useState(false);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageBar
        title="Credentials"
        actions={
          <>
            <ResourceListActions resource="credential" />
            <Button
              type="button"
              variant="primary"
              onClick={() => setAdding(true)}
            >
              <Plus aria-hidden />
              Add credential
            </Button>
          </>
        }
      />
      <div className={cn(PAGE_COLUMN_CLASS, "space-y-3")}>
        <CredentialsList
          adding={adding}
          personalCreate={personalCreate}
          onAddingChange={setAdding}
        />
      </div>
    </div>
  );
}

function CredentialsList({
  adding,
  personalCreate,
  onAddingChange,
}: {
  adding: boolean;
  personalCreate: boolean;
  onAddingChange: (adding: boolean) => void;
}) {
  const {
    searchParams,
    pageIndex,
    pageSize,
    updateQueryParams,
    setPagination,
  } = useDataTableQueryParams({ defaultPageSize: 10 });
  const { access, sharedWith, owner, isDefault } = useResourceAccessParam({
    offerAdminAccess: true,
  });
  const definitions = useFilteredRuntimeCredentials({
    access,
    sharedWith,
    owner,
  });
  // GitLab tokens name their host here: the definition list doesn't carry it.
  const gitCredentials = useGitCredentials(
    definitions.data?.some((entry) => entry.kind === "gitlab_token") ?? false,
  );
  const gitHosts = useMemo(
    () =>
      new Map(
        (gitCredentials.data ?? []).map((entry) => [
          entry.id,
          new URL(entry.webUrl).host,
        ]),
      ),
    [gitCredentials.data],
  );

  const [editing, setEditing] = useState<RuntimeCredentialDefinition | null>(
    null,
  );
  const [connecting, setConnecting] =
    useState<RuntimeCredentialDefinition | null>(null);
  const [disconnecting, setDisconnecting] =
    useState<RuntimeCredentialDefinition | null>(null);
  const [deleting, setDeleting] = useState<RuntimeCredentialDefinition | null>(
    null,
  );
  const disconnect = useDeleteRuntimeCredentialConnection();

  const search = searchParams.get("search") ?? "";
  const kindParam = searchParams.get("kind");
  const kind =
    kindParam && kindParam in CREDENTIAL_KIND_LABELS
      ? (kindParam as RuntimeCredentialDefinition["kind"])
      : null;
  const scopeParam = searchParams.get("scope");
  const scope =
    scopeParam === "organization" || scopeParam === "personal"
      ? scopeParam
      : null;
  const filtered = Boolean(search.trim() || kind || scope || !isDefault);
  const rows = useMemo(() => {
    const query = search.trim().toLowerCase();
    return (definitions.data ?? []).filter(
      (definition) =>
        (!query ||
          [definition.name, definition.key, definition.description].some(
            (value) => value.toLowerCase().includes(query),
          )) &&
        (!kind || definition.kind === kind) &&
        (!scope ||
          (scope === "organization"
            ? definition.allowOrganization
            : definition.allowPersonal)),
    );
  }, [definitions.data, search, kind, scope]);
  const clearFilters = () =>
    updateQueryParams({
      search: null,
      kind: null,
      scope: null,
      ...Object.fromEntries(
        RESOURCE_ACCESS_FILTER_PARAMS.map((param) => [param, null]),
      ),
      page: null,
    });

  const accessCategories = useAccessFilterCategories({
    resource: "credential",
    onChange: (updates) => updateQueryParams({ ...updates, page: null }),
  });
  const categories: FilterCategory[] = [
    ...accessCategories,
    {
      id: "kind",
      label: "Type",
      summary: kind ? CREDENTIAL_KIND_LABELS[kind] : "Any type",
      active: kind !== null,
      onClear: () => updateQueryParams({ kind: null, page: null }),
      panel: (
        <FilterSingleChoice
          options={[
            { value: "all", label: "Any type" },
            ...Object.entries(CREDENTIAL_KIND_LABELS).map(([value, label]) => ({
              value,
              label,
            })),
          ]}
          value={kind ?? "all"}
          onChange={(value) =>
            updateQueryParams({
              kind: value === "all" ? null : value,
              page: null,
            })
          }
        />
      ),
    },
    {
      id: "scope",
      label: "Provided by",
      summary: scope ? SCOPE_LABELS[scope] : "Anyone",
      active: scope !== null,
      onClear: () => updateQueryParams({ scope: null, page: null }),
      panel: (
        <FilterSingleChoice
          options={[
            { value: "all", label: "Anyone" },
            { value: "organization", label: SCOPE_LABELS.organization },
            { value: "personal", label: SCOPE_LABELS.personal },
          ]}
          value={scope ?? "all"}
          onChange={(value) =>
            updateQueryParams({
              scope: value === "all" ? null : value,
              page: null,
            })
          }
        />
      ),
    },
  ];

  const pageCount = Math.max(1, Math.ceil(rows.length / pageSize));
  const shownPage = Math.min(pageIndex, pageCount - 1);
  const pageRows = rows.slice(shownPage * pageSize, (shownPage + 1) * pageSize);
  const loading = definitions.isPending;
  const definitionDialog = adding ? "new" : editing;

  return (
    <>
      {definitions.isLoadingError ? (
        <LoadError
          title="Couldn't load credentials"
          error={definitions.error}
          onRetry={() => void definitions.refetch()}
        />
      ) : !loading && rows.length === 0 && !filtered ? (
        <EmptyCard
          icon={KeyRound}
          title="Add your first credential"
          description="A secret or sign-in that agents, MCP servers, skills and knowledge use."
          action={
            <Button
              type="button"
              variant="primary"
              onClick={() => onAddingChange(true)}
            >
              <Plus aria-hidden />
              Add credential
            </Button>
          }
        />
      ) : (
        <>
          <FilterBar
            search={{
              value: search,
              onChange: (value) =>
                updateQueryParams({ search: value || null, page: null }),
              placeholder: "Search by name, key or description",
            }}
            categories={categories}
          />
          <TableCard aria-busy={loading || undefined}>
            {!loading && rows.length === 0 ? (
              <TableEmpty
                title="No credentials match your filters"
                description="Try another search or filter."
                action={
                  <Button type="button" onClick={clearFilters}>
                    Clear filters
                  </Button>
                }
              />
            ) : (
              <Table>
                <TableHeader>
                  <Th>Credential</Th>
                  <Th className={COLUMN.kind}>Type</Th>
                  <Th className={COLUMN.providedBy}>Provided by</Th>
                  <Th className="w-[160px]">
                    <span className="sr-only">Actions</span>
                  </Th>
                </TableHeader>
                <TableBody>
                  {loading
                    ? [0, 1, 2].map((index) => (
                        <Tr key={index}>
                          <Td>
                            <div className="flex items-center gap-2">
                              <Skeleton className="size-7" />
                              <Skeleton className="h-4 w-40" />
                            </div>
                          </Td>
                          <Td className={COLUMN.kind} />
                          <Td className={COLUMN.providedBy} />
                          <Td />
                        </Tr>
                      ))
                    : pageRows.map((definition) => (
                        <CredentialRow
                          key={definition.key}
                          definition={definition}
                          host={
                            definition.kind === "gitlab_token"
                              ? gitHosts.get(definition.id)
                              : undefined
                          }
                          providedByClass={COLUMN.providedBy}
                          onConnect={() => setConnecting(definition)}
                          onDisconnect={() => setDisconnecting(definition)}
                          onEdit={() => setEditing(definition)}
                          onDelete={() => setDeleting(definition)}
                        />
                      ))}
                </TableBody>
              </Table>
            )}
            <Pagination
              total={rows.length}
              pageIndex={shownPage}
              pageSize={pageSize}
              pageSizes={PAGE_SIZES}
              noun="credentials"
              onChange={setPagination}
            />
          </TableCard>
        </>
      )}

      {/* The shared credential dialogs, in the app's look until they have
          kit versions. */}
      {definitionDialog && (
        <RuntimeCredentialDefinitionDialog
          definition={definitionDialog === "new" ? null : definitionDialog}
          personal={personalCreate}
          onClose={() => {
            onAddingChange(false);
            setEditing(null);
          }}
          onCreated={async (id) => {
            onAddingChange(false);
            const { data } = await definitions.refetch();
            const created = data?.find((entry) => entry.id === id);
            // A new secret has no value yet: connect the one the reader
            // provides here, the organization's for an organization
            // credential, yours for one just for you.
            if (
              (created?.kind === "secret" || created?.kind === "ssh_key") &&
              (personalCreate || created.allowOrganization)
            )
              setConnecting(created);
          }}
        />
      )}
      {connecting && (
        <RuntimeCredentialConnectionDialog
          definition={connecting}
          scope={connecting.allowOrganization ? "organization" : "personal"}
          onClose={() => setConnecting(null)}
        />
      )}
      <ConfirmDialog
        open={disconnecting !== null}
        onOpenChange={(open) => !open && setDisconnecting(null)}
        title={`Disconnect ${disconnecting?.name ?? "credential"}?`}
        description={
          disconnecting?.allowOrganization
            ? "Agent Runtime runs for every Agent bound to this organization connection will stop using it."
            : "Agent Runtime runs you start will no longer be able to use this connection."
        }
        confirmLabel="Disconnect"
        pendingLabel="Disconnecting…"
        isPending={disconnect.isPending}
        onConfirm={() => {
          if (!disconnecting) return;
          disconnect.mutate(
            {
              key: disconnecting.key,
              name: disconnecting.name,
              scope: disconnecting.allowOrganization
                ? "organization"
                : "personal",
            },
            { onSuccess: () => setDisconnecting(null) },
          );
        }}
      />
      <DeleteCredentialDialog
        definition={deleting}
        onClose={() => setDeleting(null)}
      />
    </>
  );
}
