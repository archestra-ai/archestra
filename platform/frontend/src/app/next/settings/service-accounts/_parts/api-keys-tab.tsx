"use client";

import {
  KeyRound,
  Loader2,
  MoreHorizontal,
  Power,
  PowerOff,
  Trash2,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { ExpirationDateTimeField } from "@/components/expiration-date-time-field";
import { Button } from "@/components/kit/button";
import { CodeBlock } from "@/components/kit/copy-button";
import { ConfirmDialog, Dialog } from "@/components/kit/dialog";
import { EmptyCard } from "@/components/kit/empty-card";
import { Field, Input, Label } from "@/components/kit/field";
import {
  FilterBar,
  type FilterCategory,
  FilterSingleChoice,
} from "@/components/kit/filter-bar";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
} from "@/components/kit/menu";
import { Pagination } from "@/components/kit/pagination";
import { SelectionAction, SelectionBar } from "@/components/kit/selection-bar";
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
import { Truncate } from "@/components/kit/truncate";
import { reportBulkOutcome } from "@/lib/bulk-action";
import { useBulkSelection } from "@/lib/hooks/use-bulk-selection";
import {
  getKeyStatus,
  KEY_STATUS_LABELS,
  type KeyStatus,
} from "@/lib/service-account-status";
import {
  type ServiceAccountDetail,
  type ServiceAccountToken,
  useBulkServiceAccountTokenAction,
  useCreateServiceAccountToken,
  useDeleteServiceAccountToken,
  useUpdateServiceAccountToken,
} from "@/lib/service-account.query";
import {
  formatRelativeTime,
  formatRelativeTimeFromNow,
} from "@/lib/utils/date-time";
import { cn } from "@/lib/utils/tailwind";
import { KeyStatusChip } from "./status-chips";

const PAGE_SIZES = [10, 20, 50];

const COLUMN = {
  lastUsed: "hidden @[37rem]:table-cell w-[128px]",
  expires: "hidden @[45rem]:table-cell w-[144px]",
};

/**
 * A service account's API keys: long-lived keys for scripts and tools that
 * can't use a federated credential. Made here (shown once), deactivated and
 * revoked one at a time or together.
 */
export function ApiKeysTab({
  account,
  canUpdate,
  createOpen,
  onCreateOpenChange,
}: {
  account: ServiceAccountDetail;
  canUpdate: boolean;
  /** The create dialog, opened from the page bar's Create API key. */
  createOpen: boolean;
  onCreateOpenChange: (open: boolean) => void;
}) {
  const tokens = account.tokens;
  const update = useUpdateServiceAccountToken();
  const remove = useDeleteServiceAccountToken();
  const bulk = useBulkServiceAccountTokenAction();
  const [createdToken, setCreatedToken] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<ServiceAccountToken | null>(null);
  const [bulkRevoking, setBulkRevoking] = useState(false);
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState<KeyStatus | null>(null);
  const [pagination, setPagination] = useState({ pageIndex: 0, pageSize: 10 });

  const rows = useMemo(() => {
    const term = search.trim().toLowerCase();
    const now = new Date();
    return tokens.filter(
      (token) =>
        (!term ||
          token.name.toLowerCase().includes(term) ||
          token.tokenStart.toLowerCase().includes(term)) &&
        (!status || getKeyStatus(token, now) === status),
    );
  }, [tokens, search, status]);
  // A new search starts from the first page.
  useEffect(() => {
    setPagination((current) => ({ ...current, pageIndex: 0 }));
  }, [search, status]);

  const selection = useBulkSelection({
    rows,
    getId: (token) => token.id,
    filterSignature: `${account.id}|${search}|${status ?? ""}`,
  });
  const { pageIndex, pageSize } = pagination;
  const pageCount = Math.max(1, Math.ceil(rows.length / pageSize));
  const shownPage = Math.min(pageIndex, pageCount - 1);
  const pageRows = rows.slice(shownPage * pageSize, (shownPage + 1) * pageSize);
  const pageRowIds = pageRows.map((row) => row.id).join(",");
  const { onPageRowIdsChange } = selection;
  useEffect(() => {
    onPageRowIdsChange(pageRowIds ? pageRowIds.split(",") : []);
  }, [pageRowIds, onPageRowIdsChange]);
  const anySelected = selection.selected.length > 0;
  const pageAllSelected =
    pageRows.length > 0 &&
    pageRows.every((row) => selection.rowSelection[row.id]);
  const select = (ids: string[], on: boolean) =>
    selection.setRowSelection((current) => {
      const next = { ...current };
      for (const id of ids) {
        if (on) next[id] = true;
        else delete next[id];
      }
      return next;
    });

  const runBulk = (
    action: { type: "delete" } | { type: "setDisabled"; disabled: boolean },
    labels: { verb: string; failureVerb: string },
  ) =>
    bulk.mutate(
      { id: account.id, tokens: selection.selected, action },
      {
        onSuccess: (outcome) => {
          reportBulkOutcome({ outcome, ...labels, noun: "API key" });
          setBulkRevoking(false);
          if (outcome.failed.length === 0) selection.clearSelection();
        },
      },
    );

  const categories: FilterCategory[] = [
    {
      id: "status",
      label: "Status",
      summary: status ? KEY_STATUS_LABELS[status] : "Any status",
      active: status !== null,
      onClear: () => setStatus(null),
      panel: (
        <FilterSingleChoice
          options={[
            { value: "all", label: "Any status" },
            ...KEY_STATUS_FILTERS.map((value) => ({
              value,
              label: KEY_STATUS_LABELS[value],
            })),
          ]}
          value={status ?? "all"}
          onChange={(value) =>
            setStatus(value === "all" ? null : (value as KeyStatus))
          }
        />
      ),
    },
  ];

  return (
    <section aria-label="API keys" className="space-y-3">
      {tokens.length === 0 ? (
        <EmptyCard
          icon={KeyRound}
          title="Create the account's first API key"
          description="For a script or tool that can't use a federated credential."
          action={
            canUpdate ? (
              <Button
                type="button"
                variant="primary"
                onClick={() => onCreateOpenChange(true)}
              >
                Create API key
              </Button>
            ) : undefined
          }
        />
      ) : (
        <>
          <FilterBar
            search={{
              value: search,
              onChange: setSearch,
              placeholder: "Search by name or key",
            }}
            categories={categories}
            trailing={
              canUpdate && (
                <SelectionBar
                  count={selection.selected.length}
                  onClear={selection.clearSelection}
                >
                  <SelectionAction
                    disabled={bulk.isPending}
                    onClick={() =>
                      runBulk(
                        { type: "setDisabled", disabled: false },
                        { verb: "Activated", failureVerb: "activate" },
                      )
                    }
                  >
                    <Power aria-hidden />
                    <span>Activate</span>
                  </SelectionAction>
                  <SelectionAction
                    disabled={bulk.isPending}
                    onClick={() =>
                      runBulk(
                        { type: "setDisabled", disabled: true },
                        { verb: "Deactivated", failureVerb: "deactivate" },
                      )
                    }
                  >
                    <PowerOff aria-hidden />
                    <span>Deactivate</span>
                  </SelectionAction>
                  <SelectionAction
                    destructive
                    disabled={bulk.isPending}
                    onClick={() => setBulkRevoking(true)}
                  >
                    <Trash2 aria-hidden />
                    <span>Revoke</span>
                  </SelectionAction>
                </SelectionBar>
              )
            }
          />
          <TableCard>
            {rows.length === 0 ? (
              <TableEmpty
                title="No API keys match your filters"
                description="Try another search or filter."
                action={
                  <Button
                    type="button"
                    onClick={() => {
                      setSearch("");
                      setStatus(null);
                    }}
                  >
                    Clear filters
                  </Button>
                }
              />
            ) : (
              <Table>
                <TableHeader>
                  <Th>
                    <div className="flex items-center gap-2">
                      {canUpdate && (
                        <TableSelectAll
                          label="Select all API keys on this page"
                          checked={pageAllSelected}
                          anySelected={anySelected}
                          onCheckedChange={(on) =>
                            select(
                              pageRows.map((row) => row.id),
                              on,
                            )
                          }
                        />
                      )}
                      <span>Name</span>
                    </div>
                  </Th>
                  <Th className={COLUMN.lastUsed}>Last used</Th>
                  <Th className={COLUMN.expires}>Expires</Th>
                  {canUpdate && (
                    <Th className="w-[56px]">
                      <span className="sr-only">Actions</span>
                    </Th>
                  )}
                </TableHeader>
                <TableBody>
                  {pageRows.map((token) => (
                    <TokenRow
                      key={token.id}
                      token={token}
                      canUpdate={canUpdate}
                      checked={!!selection.rowSelection[token.id]}
                      anySelected={anySelected}
                      onCheck={(on) => select([token.id], on)}
                      onSetDisabled={(disabled) =>
                        update.mutate({
                          id: account.id,
                          tokenId: token.id,
                          body: { disabled },
                        })
                      }
                      onRevoke={() => setRevoking(token)}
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
              noun="keys"
              onChange={setPagination}
            />
          </TableCard>
        </>
      )}

      {createOpen && (
        <CreateKeyDialog
          account={account}
          onClose={() => onCreateOpenChange(false)}
          onCreated={(token) => {
            onCreateOpenChange(false);
            setCreatedToken(token);
          }}
        />
      )}
      {createdToken && (
        <CreatedKeyDialog
          token={createdToken}
          onClose={() => setCreatedToken(null)}
        />
      )}
      <ConfirmDialog
        open={revoking !== null}
        onOpenChange={(open) => !open && setRevoking(null)}
        title={`Revoke ${revoking?.name ?? "API key"}?`}
        description="Anything using it loses access at once. To stop it and keep it, deactivate it instead."
        confirmLabel="Revoke"
        pendingLabel="Revoking…"
        isPending={remove.isPending}
        onConfirm={async () => {
          if (!revoking) return;
          try {
            await remove.mutateAsync({
              id: account.id,
              tokenId: revoking.id,
            });
            setRevoking(null);
          } catch {
            // The mutation already said what went wrong.
          }
        }}
      />
      <ConfirmDialog
        open={bulkRevoking}
        onOpenChange={setBulkRevoking}
        title={`Revoke ${selection.selected.length === 1 ? "1 API key" : `${selection.selected.length} API keys`}?`}
        description="Anything using them loses access at once."
        confirmLabel="Revoke"
        pendingLabel="Revoking…"
        isPending={bulk.isPending}
        onConfirm={() =>
          runBulk(
            { type: "delete" },
            { verb: "Revoked", failureVerb: "revoke" },
          )
        }
      />
    </section>
  );
}

// === Internal helpers

/** Offered in severity order, the order the statuses are derived in. */
const KEY_STATUS_FILTERS: KeyStatus[] = [
  "expired",
  "expiring",
  "active",
  "disabled",
];

function TokenRow({
  token,
  canUpdate,
  checked,
  anySelected,
  onCheck,
  onSetDisabled,
  onRevoke,
}: {
  token: ServiceAccountToken;
  canUpdate: boolean;
  checked: boolean;
  anySelected: boolean;
  onCheck: (on: boolean) => void;
  onSetDisabled: (disabled: boolean) => void;
  onRevoke: () => void;
}) {
  const expired = !!token.expiresAt && new Date(token.expiresAt) <= new Date();
  return (
    <Tr selected={checked}>
      <Td>
        <div className="flex min-w-0 items-center gap-2">
          <TableRowSelect
            icon={<KeyRound aria-hidden />}
            label={`Select ${token.name}`}
            checked={checked}
            anySelected={anySelected}
            onCheckedChange={canUpdate ? onCheck : undefined}
          />
          <div className="min-w-0">
            <Truncate className="font-medium text-strong">
              {token.name}
            </Truncate>
            <Truncate className="font-mono text-xs text-muted-foreground">
              {`${token.tokenStart}…`}
            </Truncate>
          </div>
          <KeyStatusChip status={getKeyStatus(token)} />
        </div>
      </Td>
      <Td className={cn(COLUMN.lastUsed, "text-muted-foreground")}>
        <Truncate>
          {token.lastUsedAt
            ? formatRelativeTimeFromNow(token.lastUsedAt, { strict: true })
            : "Never"}
        </Truncate>
      </Td>
      <Td className={cn(COLUMN.expires, "text-muted-foreground")}>
        <Truncate>
          {expired && token.expiresAt
            ? `Expired ${formatRelativeTimeFromNow(token.expiresAt, { strict: true })}`
            : formatRelativeTime(token.expiresAt, { neverLabel: "Never" })}
        </Truncate>
      </Td>
      {canUpdate && (
        <Td actions className="pr-4">
          <div className={cn("flex justify-end", TABLE_ROW_ACTION_CLASS)}>
            <Menu>
              <MenuTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  icon
                  aria-label={`Actions for ${token.name}`}
                >
                  <MoreHorizontal />
                </Button>
              </MenuTrigger>
              <MenuContent align="end">
                <MenuItem
                  icon={token.disabled ? <Power /> : <PowerOff />}
                  onSelect={() => onSetDisabled(!token.disabled)}
                >
                  {token.disabled ? "Activate" : "Deactivate"}
                </MenuItem>
                <MenuSeparator />
                <MenuItem destructive icon={<Trash2 />} onSelect={onRevoke}>
                  Revoke
                </MenuItem>
              </MenuContent>
            </Menu>
          </div>
        </Td>
      )}
    </Tr>
  );
}

function CreateKeyDialog({
  account,
  onClose,
  onCreated,
}: {
  account: ServiceAccountDetail;
  onClose: () => void;
  onCreated: (token: string) => void;
}) {
  const create = useCreateServiceAccountToken();
  const [name, setName] = useState(`${account.name} key`);
  const [expiresAt, setExpiresAt] = useState<Date | null>(null);
  const [nameError, setNameError] = useState<string | null>(null);
  const submit = async () => {
    if (create.isPending) return;
    if (!name.trim()) {
      setNameError("Enter a name.");
      return;
    }
    const expiresIn = expiresAt
      ? Math.max(1, Math.floor((expiresAt.getTime() - Date.now()) / 1000))
      : null;
    const token = await create
      .mutateAsync({
        id: account.id,
        body: { name: name.trim(), expiresIn },
      })
      .catch(() => null);
    if (token?.token) onCreated(token.token);
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title="Create API key"
      onSubmit={() => void submit()}
      footer={
        <>
          <Button type="button" onClick={onClose} disabled={create.isPending}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" disabled={create.isPending}>
            {create.isPending && (
              <Loader2 aria-hidden className="animate-spin" />
            )}
            <span>Create key</span>
          </Button>
        </>
      }
    >
      <div className="grid gap-4">
        <Field label="Name" error={nameError}>
          <Input
            value={name}
            placeholder="Deployment key"
            onChange={(event) => {
              setName(event.target.value);
              setNameError(null);
            }}
          />
        </Field>
        {/* The app's expiry picker, until the kit has a date field. */}
        <ExpirationDateTimeField
          value={expiresAt}
          onChange={setExpiresAt}
          noExpirationText="Never expires"
          formatExpiration={formatRelativeTime}
        />
      </div>
    </Dialog>
  );
}

/** The new key, shown once, with a request that uses it. */
function CreatedKeyDialog({
  token,
  onClose,
}: {
  token: string;
  onClose: () => void;
}) {
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title="API key created"
      description="Copy it now. It won't be shown again after you close this."
      footer={
        <Button type="button" variant="primary" onClick={onClose}>
          Done
        </Button>
      }
    >
      <div className="grid gap-4">
        <CodeBlock code={token} label="API key" />
        <div className="grid gap-2">
          <Label>Use it in a request</Label>
          <CodeBlock
            code={`curl -H "Authorization: ${token}" ${window.location.origin}/api/config`}
            label="example request"
          />
        </div>
      </div>
    </Dialog>
  );
}
