"use client";

import type { archestraApiTypes } from "@archestra/shared";
import {
  KeyRound,
  Lock,
  MoreHorizontal,
  Plus,
  RotateCw,
  Server,
  Trash2,
  Users,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { AgentIcon } from "@/components/agent-icon";
import { ResourceListActions } from "@/components/kit/access/resource-list-actions";
import { Button } from "@/components/kit/button";
import { Chip } from "@/components/kit/chip";
import { ConfirmDialog } from "@/components/kit/dialog";
import { EmptyCard } from "@/components/kit/empty-card";
import {
  FilterBar,
  type FilterCategory,
  FilterSingleChoice,
} from "@/components/kit/filter-bar";
import { LoadError } from "@/components/kit/load-error";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
} from "@/components/kit/menu";
import { PAGE_COLUMN_CLASS, PageBar } from "@/components/kit/page-header";
import { Pagination } from "@/components/kit/pagination";
import { SelectionAction, SelectionBar } from "@/components/kit/selection-bar";
import { Skeleton } from "@/components/kit/skeleton";
import {
  TABLE_ROW_ACTION_CLASS,
  Table,
  TableBody,
  TableCard,
  TableEmpty,
  TableHeader,
  TableRowSelect,
  TableSelectAll,
  Td,
  Th,
  Tr,
} from "@/components/kit/table";
import { Tooltip } from "@/components/kit/tooltip";
import { Truncate } from "@/components/kit/truncate";
import Link from "@/components/link";
import { useAccessFilterCategories } from "@/components/list-filters/access-filter";
import { useLabelsFilterCategory } from "@/components/list-filters/labels-filter";
import { oauthCapabilities } from "@/components/oauth-client/configuration-fields";
import { RESOURCE_ACCESS_FILTER_PARAMS } from "@/components/resource-access-filter";
import { useScopeFilterParams } from "@/components/resource-scope-filter";
import {
  useHasPermissions,
  useScopedCapabilities,
} from "@/lib/auth/auth.query";
import { holdsItemGrant } from "@/lib/auth/auth.utils";
import { reportBulkOutcome } from "@/lib/bulk-action";
import {
  useOauthClientLabelKeys,
  useOauthClientLabelValues,
} from "@/lib/entity-labels.query";
import { useBulkSelection } from "@/lib/hooks/use-bulk-selection";
import { useDataTableQueryParams } from "@/lib/hooks/use-data-table-query-params";
import {
  iacManagedLockReason,
  useIacManagedLabel,
} from "@/lib/hooks/use-iac-managed-lock";
import { useRouter } from "@/lib/navigation";
import {
  useBulkDeleteOauthClients,
  useDeleteOauthClient,
  useOauthClients,
  useRotateOauthClientSecret,
} from "@/lib/oauth-clients.query";
import { cn } from "@/lib/utils/tailwind";
import { OAUTH_CLIENTS_HREF, oauthClientHref } from "./_parts/links";
import { SecretDialog, type ShownSecret } from "./_parts/secret-dialog";

type Client = archestraApiTypes.GetOauthClientsResponses["200"]["data"][number];

const PAGE_SIZES = [10, 20, 50, 100];

/** Columns leave as the card narrows, least useful first. */
const COLUMN = {
  apis: "hidden @[38rem]:table-cell w-[312px]",
  created: "hidden @[47rem]:table-cell w-[144px]",
};

const API_OPTIONS = [
  { value: "all", label: "Any API" },
  ...oauthCapabilities.map(({ scope, label }) => ({ value: scope, label })),
];

const SIGN_IN_OPTIONS = [
  { value: "all", label: "Either way" },
  { value: "client_credentials", label: "As itself" },
  { value: "authorization_code", label: "For its users" },
];

/**
 * OAuth clients: applications that sign in with a client ID and secret, as
 * themselves or for their users. Each row opens the client's page, where it
 * is edited in place.
 */
export default function NextOauthClientsPage() {
  const router = useRouter();
  const { data: canRead, isPending: permissionsPending } = useHasPermissions({
    oauthClient: ["read"],
  });
  const { data: canCreate } = useHasPermissions({ oauthClient: ["create"] });
  const { data: grants } = useScopedCapabilities();
  const can = useCallback(
    (client: Client, action: "update" | "delete") =>
      holdsItemGrant({
        grants,
        resource: "oauthClient",
        action,
        id: client.id,
      }),
    [grants],
  );
  const iacManagedLabel = useIacManagedLabel();

  const {
    searchParams,
    pageIndex,
    pageSize,
    offset,
    setFilters,
    setPagination,
  } = useDataTableQueryParams();
  const search = searchParams.get("search") ?? "";
  const labels = searchParams.get("labels") || undefined;
  const providerApiKeyId = searchParams.get("providerApiKeyId") || undefined;
  const capability = oauthCapabilities.find(
    (item) => item.scope === searchParams.get("capability"),
  )?.scope;
  const grantTypeParam = searchParams.get("grantType");
  const grantType =
    grantTypeParam === "client_credentials" ||
    grantTypeParam === "authorization_code"
      ? grantTypeParam
      : undefined;
  const { hasActiveScopeFilters, ...scopeFilters } = useScopeFilterParams();
  const listParams = {
    search: search || undefined,
    capability,
    labels,
    providerApiKeyId,
    grantType,
    ...scopeFilters,
  };
  const query = useOauthClients({
    limit: Math.min(pageSize, 100),
    offset,
    ...listParams,
    enabled: canRead === true,
    toastOnError: false,
  });
  const clients = query.data?.data ?? [];
  const total = query.data?.pagination.total ?? 0;
  const filtered = Boolean(
    search ||
    labels ||
    providerApiKeyId ||
    capability ||
    grantType ||
    hasActiveScopeFilters,
  );
  const clearFilters = () =>
    setFilters({
      search: null,
      labels: null,
      providerApiKeyId: null,
      capability: null,
      grantType: null,
      ...Object.fromEntries(
        RESOURCE_ACCESS_FILTER_PARAMS.map((param) => [param, null]),
      ),
    });

  // ===== Selection =====
  const selection = useBulkSelection({
    rows: clients,
    getId: (client) => client.id,
    filterSignature: JSON.stringify(listParams),
  });
  const pageRowIds = clients.map((client) => client.id).join(",");
  const { onPageRowIdsChange } = selection;
  useEffect(() => {
    onPageRowIdsChange(pageRowIds ? pageRowIds.split(",") : []);
  }, [pageRowIds, onPageRowIdsChange]);
  const selected = selection.selected;
  const anySelected = selected.length > 0;
  const pageAllSelected =
    clients.length > 0 &&
    clients.every((client) => selection.rowSelection[client.id]);
  const select = (ids: string[], on: boolean) =>
    selection.setRowSelection((current) => {
      const next = { ...current };
      for (const id of ids) {
        if (on) next[id] = true;
        else delete next[id];
      }
      return next;
    });
  const canDeleteSelected = selected.every(
    (client) =>
      can(client, "delete") &&
      !iacManagedLockReason(client.labels, iacManagedLabel),
  );

  // ===== Actions =====
  const rotate = useRotateOauthClientSecret();
  const remove = useDeleteOauthClient();
  const bulkDelete = useBulkDeleteOauthClients();
  const [rotating, setRotating] = useState<Client | null>(null);
  const [deleting, setDeleting] = useState<Client | null>(null);
  const [bulkDeleting, setBulkDeleting] = useState(false);
  const [shown, setShown] = useState<ShownSecret | null>(null);

  // ===== Filters =====
  const accessCategories = useAccessFilterCategories({
    resource: "oauthClient",
    onChange: (updates) => setFilters(updates),
  });
  const labelsCategory = useLabelsFilterCategory({
    labelsParam: labels,
    onChange: (value) => setFilters({ labels: value }),
    useLabelKeys: useOauthClientLabelKeys,
    useLabelValues: useOauthClientLabelValues,
  });
  const categories: FilterCategory[] = [
    {
      id: "capability",
      label: "APIs",
      summary:
        API_OPTIONS.find((option) => option.value === (capability ?? "all"))
          ?.label ?? "Any API",
      active: !!capability,
      onClear: () => setFilters({ capability: null }),
      panel: (
        <FilterSingleChoice
          options={API_OPTIONS}
          value={capability ?? "all"}
          onChange={(value) =>
            setFilters({ capability: value === "all" ? null : value })
          }
        />
      ),
    },
    {
      id: "grantType",
      label: "Signs in",
      summary:
        SIGN_IN_OPTIONS.find((option) => option.value === (grantType ?? "all"))
          ?.label ?? "Either way",
      active: !!grantType,
      onClear: () => setFilters({ grantType: null }),
      panel: (
        <FilterSingleChoice
          options={SIGN_IN_OPTIONS}
          value={grantType ?? "all"}
          onChange={(value) =>
            setFilters({ grantType: value === "all" ? null : value })
          }
        />
      ),
    },
    ...accessCategories,
    labelsCategory,
    // Set only by links from a provider key's page.
    {
      id: "providerApiKeyId",
      label: "Provider key",
      summary: "One provider key",
      active: !!providerApiKeyId,
      visible: !!providerApiKeyId,
      onClear: () => setFilters({ providerApiKeyId: null }),
      panel: (
        <FilterSingleChoice
          options={[
            { value: "all", label: "Any provider key" },
            { value: "one", label: "One provider key" },
          ]}
          value={providerApiKeyId ? "one" : "all"}
          onChange={(value) => {
            if (value === "all") setFilters({ providerApiKeyId: null });
          }}
        />
      ),
    },
  ];

  const createButton = (
    <Tooltip
      content={
        canCreate === false
          ? "You don't have permission to create OAuth clients"
          : null
      }
    >
      <Button
        type="button"
        variant="primary"
        aria-disabled={canCreate === false || undefined}
        onClick={() => {
          if (canCreate !== false) router.push(`${OAUTH_CLIENTS_HREF}/new`);
        }}
      >
        <Plus aria-hidden />
        Create OAuth client
      </Button>
    </Tooltip>
  );

  const loading = permissionsPending || (canRead === true && query.isPending);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageBar
        title="OAuth clients"
        actions={
          canRead === true && (
            <>
              <ResourceListActions resource="oauthClient" />
              {createButton}
            </>
          )
        }
      />
      <div className={cn(PAGE_COLUMN_CLASS, "space-y-3")}>
        {!permissionsPending && canRead !== true ? (
          <EmptyCard
            icon={Lock}
            title="You can't view OAuth clients"
            description="Ask an admin if you need access."
          />
        ) : query.isLoadingError ? (
          <LoadError
            title="Couldn't load OAuth clients"
            error={query.error}
            onRetry={() => void query.refetch()}
          />
        ) : !loading && total === 0 && !filtered ? (
          <EmptyCard
            icon={KeyRound}
            title="Create your first OAuth client"
            description="For an application that signs in with OAuth, as itself or for its users."
            action={createButton}
          />
        ) : (
          <>
            <FilterBar
              search={{
                value: search,
                onChange: (value) => setFilters({ search: value || null }),
                placeholder: "Search OAuth clients",
                loading: query.isFetching,
              }}
              categories={categories}
              trailing={
                <SelectionBar
                  count={selected.length}
                  onClear={selection.clearSelection}
                >
                  <SelectionAction
                    destructive
                    disabled={!canDeleteSelected || bulkDelete.isPending}
                    onClick={() => setBulkDeleting(true)}
                  >
                    <Trash2 aria-hidden />
                    <span>Delete</span>
                  </SelectionAction>
                </SelectionBar>
              }
            />
            <TableCard aria-busy={loading || undefined}>
              {!loading && clients.length === 0 ? (
                <TableEmpty
                  title="No OAuth clients match your filters"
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
                    <Th>
                      <div className="flex items-center gap-2">
                        <TableSelectAll
                          label="Select all OAuth clients on this page"
                          checked={pageAllSelected}
                          anySelected={anySelected}
                          onCheckedChange={(on) =>
                            select(
                              clients.map((client) => client.id),
                              on,
                            )
                          }
                        />
                        <span>Name</span>
                      </div>
                    </Th>
                    <Th className={COLUMN.apis}>APIs</Th>
                    <Th className={COLUMN.created}>Created</Th>
                    <Th className="w-[56px]">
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
                            <Td className={COLUMN.apis} />
                            <Td className={COLUMN.created} />
                            <Td />
                          </Tr>
                        ))
                      : clients.map((client) => (
                          <ClientRow
                            key={client.id}
                            client={client}
                            checked={!!selection.rowSelection[client.id]}
                            anySelected={anySelected}
                            onCheck={(on) => select([client.id], on)}
                            canUpdate={can(client, "update")}
                            canDelete={can(client, "delete")}
                            lockedReason={iacManagedLockReason(
                              client.labels,
                              iacManagedLabel,
                            )}
                            onRotate={() => setRotating(client)}
                            onDelete={() => setDeleting(client)}
                          />
                        ))}
                  </TableBody>
                </Table>
              )}
              <Pagination
                total={total}
                pageIndex={pageIndex}
                pageSize={pageSize}
                pageSizes={PAGE_SIZES}
                noun="OAuth clients"
                onChange={setPagination}
              />
            </TableCard>
          </>
        )}
      </div>

      <ConfirmDialog
        open={rotating !== null}
        onOpenChange={(open) => !open && setRotating(null)}
        title={`Rotate the secret for ${rotating?.name ?? "this client"}?`}
        description="The current secret stops working at once. The new one is shown once."
        confirmLabel="Rotate secret"
        pendingLabel="Rotating…"
        isPending={rotate.isPending}
        onConfirm={async () => {
          if (!rotating) return;
          const rotated = await rotate
            .mutateAsync({ id: rotating.id })
            .catch(() => null);
          if (rotated)
            setShown({
              clientId: rotated.clientId,
              clientSecret: rotated.clientSecret,
              grantType: rotating.grantType,
              scopes: rotated.scopes,
            });
          setRotating(null);
        }}
      />
      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(open) => !open && setDeleting(null)}
        title={`Delete ${deleting?.name ?? "OAuth client"}?`}
        description="Applications using it stop signing in at once. This can't be undone."
        confirmLabel="Delete"
        pendingLabel="Deleting…"
        isPending={remove.isPending}
        onConfirm={async () => {
          if (!deleting) return;
          const deleted = await remove
            .mutateAsync({ id: deleting.id })
            .catch(() => null);
          if (deleted) setDeleting(null);
        }}
      />
      <ConfirmDialog
        open={bulkDeleting}
        onOpenChange={setBulkDeleting}
        title={`Delete ${selected.length === 1 ? "1 OAuth client" : `${selected.length} OAuth clients`}?`}
        description="Applications using them stop signing in at once."
        confirmLabel="Delete"
        pendingLabel="Deleting…"
        isPending={bulkDelete.isPending}
        onConfirm={() =>
          bulkDelete.mutate(selected, {
            onSuccess: (outcome) => {
              reportBulkOutcome({
                outcome,
                verb: "Deleted",
                failureVerb: "delete",
                noun: "OAuth client",
              });
              setBulkDeleting(false);
              if (outcome.failed.length === 0) selection.clearSelection();
            },
          })
        }
      />
      {shown && (
        <SecretDialog
          title="Client secret rotated"
          secret={shown}
          onClose={() => setShown(null)}
        />
      )}
    </div>
  );
}

// === Internal helpers

function ClientRow({
  client,
  checked,
  anySelected,
  onCheck,
  canUpdate,
  canDelete,
  lockedReason,
  onRotate,
  onDelete,
}: {
  client: Client;
  checked: boolean;
  anySelected: boolean;
  onCheck: (on: boolean) => void;
  canUpdate: boolean;
  canDelete: boolean;
  lockedReason: string | null | undefined;
  onRotate: () => void;
  onDelete: () => void;
}) {
  const forUsers = client.grantType === "authorization_code";
  const noPermission = "Your role can't change this OAuth client";
  return (
    <Tr selected={checked}>
      <Td>
        <div className="flex min-w-0 items-center gap-2">
          <TableRowSelect
            icon={<ClientIcon client={client} />}
            label={`Select ${client.name}`}
            checked={checked}
            anySelected={anySelected}
            onCheckedChange={onCheck}
          />
          <Link
            href={oauthClientHref(client.id)}
            className="min-w-0 rounded-sm outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/60"
          >
            <Truncate className="font-medium text-strong">
              {client.name}
            </Truncate>
            <Truncate className="text-xs text-muted-foreground">
              {forUsers ? "For its users" : "As itself"}
            </Truncate>
          </Link>
          {client.disabled && <Chip dot="hollow">Disabled</Chip>}
        </div>
      </Td>
      <Td className={COLUMN.apis}>
        <ClientApis scopes={client.scopes} />
      </Td>
      <Td className={cn(COLUMN.created, "text-muted-foreground")}>
        <Truncate>
          {new Date(client.createdAt).toLocaleDateString(undefined, {
            month: "short",
            day: "numeric",
            year: "numeric",
          })}
        </Truncate>
      </Td>
      <Td actions className="pr-4">
        <div className={cn("flex justify-end", TABLE_ROW_ACTION_CLASS)}>
          <Menu>
            <MenuTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                icon
                aria-label={`Actions for ${client.name}`}
              >
                <MoreHorizontal />
              </Button>
            </MenuTrigger>
            <MenuContent align="end">
              <MenuItem
                icon={<RotateCw />}
                reason={lockedReason || (canUpdate ? null : noPermission)}
                onSelect={onRotate}
              >
                Rotate secret
              </MenuItem>
              <MenuSeparator />
              <MenuItem
                destructive
                icon={<Trash2 />}
                reason={lockedReason || (canDelete ? null : noPermission)}
                onSelect={onDelete}
              >
                Delete
              </MenuItem>
            </MenuContent>
          </Menu>
        </div>
      </Td>
    </Tr>
  );
}

/** The client's own icon, or a mark for how it signs in until it has one. */
function ClientIcon({ client }: { client: Client }) {
  if (client.icon) return <AgentIcon icon={client.icon} size={16} />;
  const Icon = client.grantType === "authorization_code" ? Users : Server;
  return <Icon aria-hidden className="size-4 text-muted-foreground" />;
}

/** The APIs a client reaches, one chip each, in a fixed order. */
function ClientApis({ scopes }: { scopes: readonly string[] }) {
  const enabled = oauthCapabilities.filter(({ scope }) =>
    scopes.includes(scope),
  );
  if (enabled.length === 0)
    return <span className="text-muted-foreground">None</span>;
  return (
    <span className="flex flex-wrap gap-1">
      {enabled.map(({ scope, label, icon: Icon }) => (
        <Chip key={scope} icon={<Icon aria-hidden />}>
          {label}
        </Chip>
      ))}
    </span>
  );
}
