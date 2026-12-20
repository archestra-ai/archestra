"use client";

import { E2eTestId, formatSecretStorageType } from "@archestra/shared";
import { KeyRound, Pencil, Trash2 } from "lucide-react";
import Image from "@/components/image";
import { Button } from "@/components/kit/button";
import { Chip } from "@/components/kit/chip";
import {
  TABLE_ROW_ACTION_CLASS,
  Table,
  TableBody,
  TableHeader,
  TableRowSelect,
  TableSelectAll,
  Td,
  Th,
  Tr,
} from "@/components/kit/table";
import { Tooltip } from "@/components/kit/tooltip";
import { LabelTags } from "@/components/label-tags";
import Link from "@/components/link";
import {
  type LlmProviderApiKeyResponse,
  PROVIDER_CONFIG,
} from "@/components/llm-provider-api-key-form";
import { cn } from "@/lib/utils/tailwind";
import { GatedButton } from "./gated-button";

/**
 * Columns leave as the table's card narrows, least useful first, so the
 * table never scrolls sideways and Name keeps about 200px. Below the
 * Provider column's width, the provider shows under the name instead.
 */
const COLUMN = {
  provider: "hidden @lg:table-cell",
  status: "hidden @2xl:table-cell",
  storage: "hidden @[47.75rem]:table-cell",
};

/** What the table needs to know about each row, worked out by the page. */
export type KeyRowFacts = {
  apiKey: LlmProviderApiKeyResponse;
  providerLabel: string;
  turnedOff: boolean;
  configured: boolean;
  /** Where Edit goes; null when Edit opens a dialog instead. */
  editHref: string | null;
  onEdit: () => void;
  editReason: string | null;
  deleteReason: string | null;
  /** Why the row can't be selected for bulk delete; null when it can. */
  selectReason: string | null;
  onDelete: () => void;
};

/** The provider keys table: the rows of one page, with their select boxes. */
export function ApiKeysTable({
  rows,
  docsUrl,
  isSelected,
  anySelected,
  pageAllSelected,
  onSelectPage,
  onSelect,
}: {
  rows: KeyRowFacts[];
  docsUrl: string | null;
  isSelected: (id: string) => boolean;
  anySelected: boolean;
  pageAllSelected: boolean;
  onSelectPage: (on: boolean) => void;
  onSelect: (id: string, on: boolean) => void;
}) {
  return (
    <Table>
      <TableHeader>
        <Th>
          <div className="flex items-center gap-2">
            <TableSelectAll
              label="Select all deletable keys on this page"
              checked={pageAllSelected}
              anySelected={anySelected}
              onCheckedChange={onSelectPage}
            />
            Name
          </div>
        </Th>
        <Th className={cn("w-[176px]", COLUMN.provider)}>Provider</Th>
        <Th className={cn("w-[144px]", COLUMN.status)}>Status</Th>
        <Th className={cn("w-[112px]", COLUMN.storage)}>Storage</Th>
        <Th className="w-[88px]">
          <span className="sr-only">Actions</span>
        </Th>
      </TableHeader>
      <TableBody>
        {rows.map((row) => (
          <KeyRow
            key={row.apiKey.id}
            row={row}
            docsUrl={docsUrl}
            checked={isSelected(row.apiKey.id)}
            anySelected={anySelected}
            onCheck={(on) => onSelect(row.apiKey.id, on)}
          />
        ))}
      </TableBody>
    </Table>
  );
}

function KeyRow({
  row,
  docsUrl,
  checked,
  anySelected,
  onCheck,
}: {
  row: KeyRowFacts;
  docsUrl: string | null;
  checked: boolean;
  anySelected: boolean;
  onCheck: (on: boolean) => void;
}) {
  const { apiKey } = row;
  const logo = PROVIDER_CONFIG[apiKey.provider]?.icon;
  return (
    <Tr selected={checked}>
      <Td>
        <div className="flex min-w-0 items-center gap-2">
          <TableRowSelect
            icon={<KeyRound aria-hidden />}
            label={`Select ${apiKey.name}`}
            checked={checked}
            anySelected={anySelected}
            onCheckedChange={row.selectReason ? undefined : onCheck}
            disabledReason={row.selectReason ?? undefined}
          />
          <div className="min-w-0">
            <div
              className="flex min-w-0 items-center gap-2"
              data-testid={`${E2eTestId.ChatApiKeyRow}-${apiKey.name}`}
            >
              {row.editHref ? (
                <Link
                  href={row.editHref}
                  title={apiKey.name}
                  className="truncate font-medium text-strong underline-offset-4 hover:underline"
                >
                  {apiKey.name}
                </Link>
              ) : (
                <span
                  title={apiKey.name}
                  className="truncate font-medium text-strong"
                >
                  {apiKey.name}
                </span>
              )}
              {apiKey.isPrimary && <Chip tone="muted">Primary</Chip>}
              <LabelTags labels={apiKey.labels ?? []} />
            </div>
            <div className="truncate text-xs text-muted-foreground @lg:hidden">
              {row.providerLabel}
            </div>
          </div>
        </div>
      </Td>
      <Td className={COLUMN.provider}>
        <div className="flex min-w-0 items-center gap-2">
          {logo && (
            <Image
              src={logo}
              alt=""
              width={16}
              height={16}
              className="shrink-0 rounded-sm dark:invert"
            />
          )}
          <span className="truncate" title={row.providerLabel}>
            {row.providerLabel}
          </span>
          {row.turnedOff && <Chip>Turned off</Chip>}
        </div>
      </Td>
      <Td className={COLUMN.status}>
        {row.configured ? (
          <Chip tone="success" dot>
            Configured
          </Chip>
        ) : (
          <Chip dot="hollow">Not configured</Chip>
        )}
      </Td>
      <Td className={COLUMN.storage}>
        <span className="block truncate whitespace-nowrap text-muted-foreground">
          {apiKey.isSystem ? (
            <>
              Env vars
              {docsUrl && (
                <>
                  {" "}
                  <a
                    href={`${docsUrl}#using-vertex-ai`}
                    target="_blank"
                    rel="noreferrer"
                    className="text-link underline-offset-4 hover:underline"
                  >
                    Docs
                  </a>
                </>
              )}
            </>
          ) : (
            formatSecretStorageType(apiKey.secretStorageType)
          )}
        </span>
      </Td>
      <Td actions className="pr-4">
        <div className="flex justify-end">
          <div className={cn("flex", TABLE_ROW_ACTION_CLASS)}>
            {row.editHref && !row.editReason ? (
              <Tooltip content="Edit">
                <Button
                  icon
                  asChild
                  aria-label={`Edit ${apiKey.name}`}
                  className="rounded-r-none"
                  data-testid={`${E2eTestId.EditChatApiKeyButton}-${apiKey.name}`}
                >
                  <Link href={row.editHref}>
                    <Pencil aria-hidden />
                  </Link>
                </Button>
              </Tooltip>
            ) : (
              <GatedButton
                icon
                aria-label={`Edit ${apiKey.name}`}
                hint="Edit"
                reason={row.editReason}
                className="rounded-r-none"
                data-testid={`${E2eTestId.EditChatApiKeyButton}-${apiKey.name}`}
                onClick={row.onEdit}
              >
                <Pencil aria-hidden />
              </GatedButton>
            )}
            <GatedButton
              icon
              aria-label={`Delete ${apiKey.name}`}
              hint="Delete"
              reason={row.deleteReason}
              className="rounded-l-none border-l-0 text-destructive hover:text-destructive"
              data-testid={`${E2eTestId.DeleteChatApiKeyButton}-${apiKey.name}`}
              onClick={row.onDelete}
            >
              <Trash2 aria-hidden />
            </GatedButton>
          </div>
        </div>
      </Td>
    </Tr>
  );
}
