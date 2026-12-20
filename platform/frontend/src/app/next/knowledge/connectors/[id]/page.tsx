"use client";

import { CONNECTOR_TYPE_LABELS, type ConnectorType } from "@archestra/shared";
import {
  CalendarClock,
  FileText,
  History,
  MoreHorizontal,
  Pencil,
  Play,
  Plug,
  PlugZap,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  TriangleAlert,
  UserRound,
} from "lucide-react";
import { useState } from "react";
import { ConnectorDocumentOcrNotice } from "@/app/knowledge/connectors/_parts/connector-document-ocr-notice";
import { ConnectorDocumentsTable } from "@/app/knowledge/connectors/_parts/connector-documents-table";
import { ConnectorEmbeddingModelNotice } from "@/app/knowledge/connectors/_parts/connector-embedding-model-notice";
import { ConnectorMembersTable } from "@/app/knowledge/connectors/_parts/connector-members-table";
import { ConnectorUnassignedUsersAlert } from "@/app/knowledge/connectors/_parts/connector-unassigned-users-alert";
import { ConnectorUserGroupsTable } from "@/app/knowledge/connectors/_parts/connector-user-groups-table";
import { GoogleDriveConnectionCard } from "@/app/knowledge/connectors/_parts/gdrive-connection-card";
import {
  capitalizeNoun,
  WORKSPACE_ROSTER_NOUN,
} from "@/app/knowledge/connectors/_parts/roster-noun";
import { formatSyncFrequency } from "@/app/knowledge/connectors/_parts/run-results-summary";
import { ConnectorTypeIcon } from "@/app/knowledge/knowledge-bases/_parts/connector-icons";
import { EditConnectorDialog } from "@/app/knowledge/knowledge-bases/_parts/edit-connector-dialog";
import { creatorLabel } from "@/components/created-by-cell";
import { Button } from "@/components/kit/button";
import { Chip } from "@/components/kit/chip";
import { ConfirmDialog } from "@/components/kit/dialog";
import { EmptyCard } from "@/components/kit/empty-card";
import { LoadError } from "@/components/kit/load-error";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
} from "@/components/kit/menu";
import {
  PAGE_COLUMN_CLASS,
  PageBar,
  PageTitle,
} from "@/components/kit/page-header";
import { Skeleton } from "@/components/kit/skeleton";
import { Tooltip } from "@/components/kit/tooltip";
import Link from "@/components/link";
import { useAppName } from "@/lib/hooks/use-app-name";
import { useDialogFlagUrlParam } from "@/lib/hooks/use-dialog-url-param";
import { useIacManagedLockReason } from "@/lib/hooks/use-iac-managed-lock";
import {
  useConnector,
  useConnectorPermissionCoverage,
  useConnectorRuns,
  useForceResyncConnector,
  useSyncConnector,
  useTestConnectorConnection,
  useTriggerPermissionSync,
} from "@/lib/knowledge/connector.query";
import { useParams, useSearchParams } from "@/lib/navigation";
import { formatDate, formatRelativeTimeFromNow } from "@/lib/utils/date-time";
import { formatCronSchedule } from "@/lib/utils/format-cron";
import { cn } from "@/lib/utils/tailwind";
import {
  CONNECTORS_HREF,
  connectorHref,
  KNOWLEDGE_BASES_HREF,
} from "../../_parts/knowledge-links";
import { ConnectorStateChip } from "../../_parts/sync-status";
import { SyncRunsSection } from "./_parts/sync-runs-section";

type AnyConnector = NonNullable<ReturnType<typeof useConnector>["data"]>;
/** Every connector but the uploads-backed one, which has no page. */
type Connector = AnyConnector & {
  connectorType: Exclude<AnyConnector["connectorType"], "file_upload">;
};
const hasPage = (connector: AnyConnector | null | undefined) =>
  !!connector && connector.connectorType !== "file_upload";
type ConnectorTab = "overview" | "documents" | "users" | "groups";

/**
 * The old pages' tables (documents, users, groups) are laid out for their
 * 1024px column, so those tabs keep that width until they are redesigned.
 */
const WIDE_COLUMN_CLASS = cn(PAGE_COLUMN_CLASS, "max-w-[66rem]");

/**
 * /next: one connector. The bar, title, facts, sync runs and actions are the
 * kit; its documents, users and groups tabs are the old page's tables until
 * they are redesigned.
 */
export default function NextConnectorPage() {
  const { id } = useParams<{ id: string }>();
  const searchParams = useSearchParams();
  const back =
    searchParams.get("from") === "knowledge-bases"
      ? { label: "Knowledge", href: KNOWLEDGE_BASES_HREF }
      : { label: "Knowledge", href: CONNECTORS_HREF };
  const {
    data: connector,
    isPending,
    isLoadingError,
    error,
    refetch,
  } = useConnector(id);

  // The uploads-backed connector has no source, credentials or schedule; its
  // documents live under Files. It is never listed, so it reads as unknown.
  if (hasPage(connector)) {
    const source = connector as Connector;
    return <ConnectorPage key={source.id} connector={source} back={back} />;
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageBar back={back} />
      <div className={cn(PAGE_COLUMN_CLASS, "pt-8")}>
        {isPending ? (
          <div className="flex flex-col gap-4" aria-busy>
            <Skeleton className="h-10 w-1/2" />
            <Skeleton className="h-32 w-full" />
          </div>
        ) : isLoadingError ? (
          <LoadError
            title="Couldn't load this connector"
            error={error}
            onRetry={() => void refetch()}
          />
        ) : (
          <EmptyCard
            icon={Plug}
            title="Connector not found"
            description="It may have been deleted, or it isn't shared with you."
            action={
              <Button asChild>
                <Link href={CONNECTORS_HREF}>All connectors</Link>
              </Button>
            }
          />
        )}
      </div>
    </div>
  );
}

function ConnectorPage({
  connector,
  back,
}: {
  connector: Connector;
  back: { label: string; href: string };
}) {
  const appName = useAppName();
  const searchParams = useSearchParams();
  const tabParam = searchParams.get("tab");
  const isAutoSync = Boolean(connector.syncPermissionsFromSource);
  // Old deep links: "permissions" and "user-groups" land on Users (where the
  // fixes live); "permission-runs" lands on the runs, narrowed to permissions.
  const tab: ConnectorTab =
    tabParam === "documents"
      ? "documents"
      : isAutoSync &&
          (tabParam === "users" ||
            tabParam === "permissions" ||
            tabParam === "user-groups")
        ? "users"
        : isAutoSync && tabParam === "groups"
          ? "groups"
          : "overview";
  // Notion's one roster row is the workspace itself.
  const rosterNoun =
    connector.connectorType === "notion" ? WORKSPACE_ROSTER_NOUN : undefined;
  const from = searchParams.get("from") === "knowledge-bases";
  const base = connectorHref(connector.id, { fromKnowledgeBases: from });
  const tabHref = (value: string) =>
    `${base}${base.includes("?") ? "&" : "?"}tab=${value}`;

  // Syncing and testing stay open on a connector managed as code; editing it
  // does not.
  const lockedReason = useIacManagedLockReason(connector.labels);
  const sync = useSyncConnector();
  const testConnection = useTestConnectorConnection();
  const forceResync = useForceResyncConnector();
  const triggerPermissionSync = useTriggerPermissionSync();
  const { data: coverage } = useConnectorPermissionCoverage({
    connectorId: connector.id,
    enabled: isAutoSync,
  });
  const permissionSyncRunning = coverage?.permissionSyncRunning ?? false;
  // The first page of runs says whether a sync waits for a worker.
  const { data: runsHead } = useConnectorRuns({
    connectorId: connector.id,
    limit: 1,
  });
  const contentQueued = runsHead?.queued?.content ?? false;
  const permissionQueued = runsHead?.queued?.permission ?? false;
  const syncing = connector.lastSyncStatus === "running";
  const { open: editOpen, setOpen: setEditOpen } =
    useDialogFlagUrlParam("edit");
  const [confirmResync, setConfirmResync] = useState(false);

  const typeLabel =
    CONNECTOR_TYPE_LABELS[connector.connectorType as ConnectorType] ??
    connector.connectorType;
  const schedule = formatCronSchedule(connector.schedule);
  const docs = connector.totalDocsIngested;
  const lockedDocs = coverage?.failClosedDocuments ?? 0;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageBar
        back={back}
        tabs={{
          "aria-label": connector.name,
          value: tab,
          items: [
            { value: "overview", label: "Overview", href: base },
            {
              value: "documents",
              label: "Documents",
              href: tabHref("documents"),
            },
            ...(isAutoSync
              ? [
                  { value: "users", label: "Users", href: tabHref("users") },
                  {
                    value: "groups",
                    label: rosterNoun
                      ? capitalizeNoun(rosterNoun.plural)
                      : "Groups",
                    href: tabHref("groups"),
                  },
                ]
              : []),
          ],
        }}
        actions={
          <>
            <Button
              type="button"
              disabled={sync.isPending || contentQueued || syncing}
              onClick={() => sync.mutate(connector.id)}
            >
              <Play />
              <span>
                {sync.isPending
                  ? "Starting…"
                  : contentQueued
                    ? "Queued…"
                    : syncing
                      ? "Syncing…"
                      : "Sync now"}
              </span>
            </Button>
            <Menu>
              <MenuTrigger asChild>
                <Button
                  variant="ghost"
                  icon
                  type="button"
                  aria-label="More actions"
                >
                  <MoreHorizontal />
                </Button>
              </MenuTrigger>
              <MenuContent align="end" className="w-64">
                {isAutoSync && (
                  <MenuItem
                    icon={<RefreshCw />}
                    reason={
                      permissionQueued
                        ? "A permissions sync is queued"
                        : permissionSyncRunning
                          ? "Permissions are syncing now"
                          : triggerPermissionSync.isPending
                            ? "Starting…"
                            : undefined
                    }
                    onSelect={() => triggerPermissionSync.mutate(connector.id)}
                  >
                    Sync permissions now
                  </MenuItem>
                )}
                <MenuItem
                  icon={<PlugZap />}
                  reason={testConnection.isPending ? "Testing…" : undefined}
                  onSelect={() => testConnection.mutate(connector.id)}
                >
                  Test connection
                </MenuItem>
                <MenuItem
                  icon={<Pencil />}
                  reason={lockedReason}
                  onSelect={() => setEditOpen(true)}
                >
                  Edit
                </MenuItem>
                <MenuSeparator />
                <MenuItem
                  destructive
                  icon={<RotateCcw />}
                  reason={
                    syncing
                      ? "Wait for the running sync to finish"
                      : forceResync.isPending
                        ? "Starting…"
                        : undefined
                  }
                  onSelect={() => setConfirmResync(true)}
                >
                  Force re-sync
                </MenuItem>
              </MenuContent>
            </Menu>
          </>
        }
      />

      <div
        className={cn(
          tab === "overview" ? PAGE_COLUMN_CLASS : WIDE_COLUMN_CLASS,
          "flex flex-col gap-8 pt-8",
        )}
      >
        <PageTitle
          title={connector.name}
          description={
            connector.description ? (
              <span className="line-clamp-2">{connector.description}</span>
            ) : undefined
          }
          chips={
            <>
              <Chip
                icon={
                  <ConnectorTypeIcon
                    type={connector.connectorType}
                    className="size-3.5"
                  />
                }
              >
                {typeLabel}
              </Chip>
              <ConnectorStateChip
                enabled={connector.enabled}
                lastSyncStatus={connector.lastSyncStatus}
              />
              <Tooltip
                content={
                  connector.lastSyncAt
                    ? formatDate({ date: connector.lastSyncAt })
                    : null
                }
              >
                <Chip icon={<History aria-hidden />} tabIndex={0}>
                  {connector.lastSyncAt
                    ? `Synced ${formatRelativeTimeFromNow(connector.lastSyncAt, { strict: true })}`
                    : "Never synced"}
                </Chip>
              </Tooltip>
              <Chip icon={<CalendarClock aria-hidden />}>
                Syncs {lowerFirst(schedule)}
              </Chip>
              <Chip icon={<FileText aria-hidden />}>
                {docs.toLocaleString()} {docs === 1 ? "document" : "documents"}
              </Chip>
              {connector.createdBy && (
                <Chip icon={<UserRound aria-hidden />}>
                  Created by {creatorLabel(connector.createdBy)}
                </Chip>
              )}
              {isAutoSync && (
                <Tooltip
                  content={
                    connector.lastPermissionSyncAt
                      ? formatDate({ date: connector.lastPermissionSyncAt })
                      : null
                  }
                >
                  <Chip icon={<ShieldCheck aria-hidden />} tabIndex={0}>
                    {permissionSyncRunning
                      ? "Permissions syncing now"
                      : connector.lastPermissionSyncAt
                        ? `Permissions synced ${formatRelativeTimeFromNow(connector.lastPermissionSyncAt, { strict: true })}`
                        : "Permissions never synced"}
                  </Chip>
                </Tooltip>
              )}
              {isAutoSync && (
                <Chip icon={<RefreshCw aria-hidden />}>
                  Permissions sync{" "}
                  {lowerFirst(
                    formatSyncFrequency(
                      connector.permissionSyncIntervalSeconds,
                    ),
                  )}
                </Chip>
              )}
              {/* Only while documents are actually unreachable: full coverage
                  is the steady state and needs no fact. */}
              {isAutoSync && lockedDocs > 0 && (
                <Tooltip
                  content={`Their source permissions grant only accounts ${appName} hasn't matched to a user, so no one can read them yet. Map those accounts in Users; they also resolve once the source shares their emails. Another permissions sync alone won't change this.`}
                >
                  <Chip
                    tone="warning"
                    icon={<TriangleAlert aria-hidden />}
                    tabIndex={0}
                  >
                    {lockedDocs.toLocaleString()}{" "}
                    {lockedDocs === 1 ? "document" : "documents"} with no
                    readers yet
                  </Chip>
                </Tooltip>
              )}
            </>
          }
        />

        {(tab === "overview" || isAutoSync) && (
          <div className="flex flex-col gap-3 empty:hidden">
            {tab === "overview" && (
              <>
                <GoogleDriveConnectionCard connector={connector} />
                <ConnectorEmbeddingModelNotice
                  connectorType={connector.connectorType}
                />
                <ConnectorDocumentOcrNotice
                  connectorType={connector.connectorType}
                />
              </>
            )}
            {/* On every tab: whoever lands anywhere learns about users who
                resolve to no one. Renders nothing while everyone resolves. */}
            {isAutoSync && (
              <ConnectorUnassignedUsersAlert
                connectorId={connector.id}
                connectorType={connector.connectorType}
              />
            )}
          </div>
        )}

        {tab === "documents" ? (
          <ConnectorDocumentsTable
            connectorId={connector.id}
            showGroupFilter={isAutoSync}
            noun={rosterNoun}
          />
        ) : tab === "users" ? (
          <ConnectorMembersTable
            connectorId={connector.id}
            noun={rosterNoun}
            lockedReason={lockedReason}
          />
        ) : tab === "groups" ? (
          <ConnectorUserGroupsTable
            connectorId={connector.id}
            noun={rosterNoun}
          />
        ) : (
          <SyncRunsSection
            connectorId={connector.id}
            isAutoSync={isAutoSync}
            rosterNoun={rosterNoun}
            initialRunType={
              tabParam === "permission-runs" ? "permission" : "all"
            }
          />
        )}
      </div>

      <EditConnectorDialog
        connector={connector}
        open={editOpen}
        onOpenChange={setEditOpen}
      />
      <ConfirmDialog
        open={confirmResync}
        onOpenChange={setConfirmResync}
        title="Force a full re-sync?"
        description="Every document, chunk and sync run of this connector is deleted, then a fresh sync starts. This can't be undone."
        confirmLabel="Force re-sync"
        onConfirm={() => {
          forceResync.mutate(connector.id);
          setConfirmResync(false);
        }}
      />
    </div>
  );
}

/** "Every hour" reads as "every hour" after "Syncs". */
function lowerFirst(text: string) {
  return text.charAt(0).toLowerCase() + text.slice(1);
}
