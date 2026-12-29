"use client";

import { DocsPage } from "@archestra/shared";
import { BookOpen, MoreHorizontal, Plus, Shuffle, Trash2 } from "lucide-react";
import { useState } from "react";
import { routerStatus } from "@/app/llm/auto-routing/_parts/router-status";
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
import { Notice } from "@/components/kit/notice";
import { PAGE_COLUMN_CLASS, PageBar } from "@/components/kit/page-header";
import { Pagination } from "@/components/kit/pagination";
import { SetupSteps, setupOpen } from "@/components/kit/setup-steps";
import { Skeleton } from "@/components/kit/skeleton";
import {
  TABLE_ROW_ACTION_CLASS,
  Table,
  TableBody,
  TableCard,
  TableEmpty,
  TableHeader,
  Td,
  Th,
  Tr,
} from "@/components/kit/table";
import { Tooltip } from "@/components/kit/tooltip";
import Link from "@/components/link";
import { useHasPermissions } from "@/lib/auth/auth.query";
import {
  type AutoRouter,
  useAutoRouters,
  useAutoRoutingState,
  useDeleteAutoRouter,
} from "@/lib/auto-routing.query";
import { getFrontendDocsUrl, getVisibleDocsUrl } from "@/lib/docs/docs";
import { useDataTableQueryParams } from "@/lib/hooks/use-data-table-query-params";
import { cn } from "@/lib/utils/tailwind";
import { routerHref, useRememberRouterOrder } from "./_parts/list-order";
import { firstRouterSetupSteps } from "./_parts/router-setup";
import {
  budgetLabel,
  STATUS_CHIP,
  STATUS_FILTERS,
  usagePhrase,
} from "./_parts/router-words";

const NEW_HREF = "/next/llm/auto-routing/new";

/**
 * Columns leave as the table's card narrows, least useful first, so the
 * table never scrolls sideways and Name keeps at least ~200px.
 */
const COLUMN = {
  budget: "hidden @[34rem]:table-cell",
};

/** /next: the organization's auto routers, each a model name of its own. */
export default function NextAutoRoutersPage() {
  const query = useAutoRouters();
  const routers = query.data ?? [];
  const {
    searchParams,
    pageIndex,
    pageSize,
    updateQueryParams,
    setPagination,
  } = useDataTableQueryParams();
  const search = (searchParams.get("search") ?? "").trim();
  const statusParam = searchParams.get("status");
  const status =
    STATUS_FILTERS.find((option) => option.value === statusParam) ?? null;
  const filtered = Boolean(search || status);
  const clearFilters = () =>
    updateQueryParams({ search: null, status: null, page: "1" });

  const visible = routers.filter(
    (router) =>
      (!search || router.name.toLowerCase().includes(search.toLowerCase())) &&
      (!status || routerStatus(router) === status.label),
  );
  const pageRows = visible.slice(
    pageIndex * pageSize,
    pageIndex * pageSize + pageSize,
  );
  useRememberRouterOrder({
    filters: { search, status: status?.value ?? null },
    ids: visible.map((router) => router.id),
    ready: query.isSuccess,
  });

  const { data: canUpdate, isPending: permissionPending } = useHasPermissions({
    llmProxy: ["update"],
  });
  const [deleting, setDeleting] = useState<AutoRouter | null>(null);
  const deleteRouter = useDeleteAutoRouter();

  // The organization switch: from any router, or asked for when there is none.
  const listedNone = query.isSuccess && routers.length === 0;
  const { data: autoRoutingState, isPending: statePending } =
    useAutoRoutingState({
      enabled: listedNone,
    });
  const organizationOff = listedNone
    ? autoRoutingState?.enabled === false
    : routers.length > 0 && !routers[0].enabled;
  // Nothing to list and nothing searched: the page explains auto routing
  // instead of showing an empty table, or, for whoever can create a router,
  // lists the setup left before the first one routes.
  const isFirstUse = listedNone && !filtered;
  // While the answers load the page waits, so the empty state doesn't flash.
  const setupSteps =
    isFirstUse && canUpdate === true && autoRoutingState
      ? firstRouterSetupSteps(autoRoutingState)
      : null;
  const docsUrl = getVisibleDocsUrl(
    getFrontendDocsUrl(DocsPage.PlatformLlmProxyAutoRouting),
  );

  const filterCategories: FilterCategory[] = [
    {
      id: "status",
      label: "Status",
      summary: status?.label ?? "All statuses",
      active: status !== null,
      onClear: () => updateQueryParams({ status: null, page: "1" }),
      panel: (
        <FilterSingleChoice
          options={[
            { value: "all", label: "All statuses" },
            ...STATUS_FILTERS.map(({ value, label }) => ({ value, label })),
          ]}
          value={status?.value ?? "all"}
          onChange={(value) =>
            updateQueryParams({
              status: value === "all" ? null : value,
              page: "1",
            })
          }
        />
      ),
    },
  ];

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageBar
        title="Auto Routing"
        actions={
          <>
            {docsUrl && (
              <Tooltip content="How auto routing works">
                <Button variant="ghost" icon asChild>
                  <a
                    href={docsUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    aria-label="How auto routing works (opens in new tab)"
                  >
                    <BookOpen />
                  </a>
                </Button>
              </Tooltip>
            )}
            <CreateButton
              canCreate={canUpdate}
              pending={permissionPending}
              variant={setupOpen(setupSteps) ? "secondary" : "primary"}
            />
          </>
        }
      />

      <div
        className={cn(
          PAGE_COLUMN_CLASS,
          "flex min-h-0 flex-1 flex-col gap-3 pt-8",
        )}
      >
        {organizationOff && !setupSteps && (
          <Notice tone="warning" title="Auto routing is off">
            No router is offered or answers requests until it is turned on in{" "}
            <Link
              href="/settings/llm"
              className="text-link underline-offset-4 hover:underline"
            >
              Settings
            </Link>
            .
          </Notice>
        )}

        {query.isLoadingError ? (
          <LoadError
            title="Couldn't load your auto routers"
            error={query.error}
            onRetry={() => void query.refetch()}
          />
        ) : setupSteps ? (
          <SetupSteps steps={setupSteps} />
        ) : isFirstUse &&
          canUpdate !== false &&
          statePending ? null : isFirstUse ? (
          <EmptyCard
            icon={Shuffle}
            title="Send each session to the right model"
            description={
              canUpdate === false
                ? "Your admins haven't created an auto router yet."
                : "An auto router sends easy work to a cheap model and hard work to a smart one, within a daily budget."
            }
            action={
              canUpdate === true && (
                <Button variant="primary" asChild>
                  <Link href={NEW_HREF}>
                    <Plus />
                    <span>New auto router</span>
                  </Link>
                </Button>
              )
            }
            secondaryAction={
              docsUrl && (
                <Button asChild>
                  <a href={docsUrl} target="_blank" rel="noopener noreferrer">
                    How auto routing works
                    <span className="sr-only">(opens in new tab)</span>
                  </a>
                </Button>
              )
            }
          />
        ) : (
          <>
            <FilterBar
              search={{
                value: search,
                onChange: (value) =>
                  updateQueryParams({ search: value || null, page: "1" }),
                placeholder: "Search by name",
              }}
              categories={filterCategories}
            />
            <TableCard aria-busy={query.isPending || undefined}>
              {query.isPending ? (
                <div className="flex flex-col gap-4 p-4">
                  <Skeleton className="h-4 w-48" />
                  <Skeleton className="h-4 w-40" />
                  <Skeleton className="h-4 w-56" />
                </div>
              ) : visible.length === 0 ? (
                <TableEmpty
                  title={
                    search
                      ? "No auto routers match your search"
                      : "No auto routers match"
                  }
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
                    <Th>Name</Th>
                    <Th className={cn("w-[136px]", COLUMN.budget)}>
                      Daily budget
                    </Th>
                    <Th className="w-[112px]">Status</Th>
                    <Th className="w-[48px]">
                      <span className="sr-only">Actions</span>
                    </Th>
                  </TableHeader>
                  <TableBody>
                    {pageRows.map((router) => (
                      <RouterRow
                        key={router.id}
                        router={router}
                        canDelete={canUpdate === true}
                        onDelete={() => setDeleting(router)}
                      />
                    ))}
                  </TableBody>
                </Table>
              )}
              <Pagination
                total={visible.length}
                pageIndex={pageIndex}
                pageSize={pageSize}
                onChange={setPagination}
                noun="auto routers"
              />
            </TableCard>
          </>
        )}
      </div>

      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(open) => {
          if (!open) setDeleting(null);
        }}
        title={`Delete ${deleting?.name ?? "auto router"}?`}
        description="Its plans and what it learned go with it. Agents and chats on it go back to their own model, and requests for this name are refused."
        isPending={deleteRouter.isPending}
        onConfirm={() => {
          if (!deleting) return;
          deleteRouter.mutate(deleting.id, {
            onSuccess: () => setDeleting(null),
          });
        }}
      />
    </div>
  );
}

/** "New auto router", or why it can't be used. */
function CreateButton({
  canCreate,
  pending,
  variant,
}: {
  canCreate: boolean | undefined;
  pending: boolean;
  /** Secondary while Complete setup holds the screen's primary button. */
  variant: "primary" | "secondary";
}) {
  if (pending) return null;
  if (!canCreate) {
    return (
      <Tooltip content="Only people who manage the LLM proxy can create auto routers">
        <Button
          variant="primary"
          type="button"
          aria-disabled
          onClick={(event) => event.preventDefault()}
        >
          <Plus />
          <span>New auto router</span>
        </Button>
      </Tooltip>
    );
  }
  return (
    <Button variant={variant} asChild>
      <Link href={NEW_HREF}>
        <Plus />
        <span>New auto router</span>
      </Link>
    </Button>
  );
}

function RouterRow({
  router,
  canDelete,
  onDelete,
}: {
  router: AutoRouter;
  canDelete: boolean;
  onDelete: () => void;
}) {
  const href = routerHref(router.id);
  const status = routerStatus(router);
  return (
    <Tr>
      <Td>
        <div className="min-w-0">
          <Link
            href={href}
            title={router.name}
            className="block truncate font-mono font-medium text-strong underline-offset-4 hover:underline"
          >
            {router.name}
          </Link>
          <div className="truncate text-xs text-muted-foreground">
            {usagePhrase(router)}
          </div>
        </div>
      </Td>
      <Td className={cn("whitespace-nowrap", COLUMN.budget)}>
        <span
          className={cn(
            "block truncate",
            router.budgetPreset === null &&
              router.budgetUsdPerDay === null &&
              "text-muted-foreground",
          )}
        >
          {budgetLabel(router)}
        </span>
      </Td>
      <Td>
        <Chip {...STATUS_CHIP[status]}>{status}</Chip>
      </Td>
      <Td actions className="px-2">
        <div className={cn("flex justify-end", TABLE_ROW_ACTION_CLASS)}>
          <Menu>
            <MenuTrigger asChild>
              <Button
                variant="ghost"
                size="sm"
                icon
                type="button"
                aria-label={`Actions for ${router.name}`}
              >
                <MoreHorizontal />
              </Button>
            </MenuTrigger>
            <MenuContent align="end">
              <MenuItem asChild>
                <Link href={href}>{canDelete ? "Open and edit" : "Open"}</Link>
              </MenuItem>
              {canDelete && (
                <>
                  <MenuSeparator />
                  <MenuItem destructive icon={<Trash2 />} onSelect={onDelete}>
                    Delete
                  </MenuItem>
                </>
              )}
            </MenuContent>
          </Menu>
        </div>
      </Td>
    </Tr>
  );
}
