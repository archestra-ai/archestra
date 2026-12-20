"use client";

import { formatMemory, type McpRuntimeTierSize } from "@archestra/shared";
import { Ellipsis, Pencil, Trash2 } from "lucide-react";
import { useState } from "react";
import { McpRuntimeTierDialog } from "@/app/settings/mcp/_parts/mcp-runtime-tier-dialog";
import { mcpRuntimeTierInput } from "@/app/settings/mcp/_parts/mcp-runtime-tier-form";
import { Button } from "@/components/kit/button";
import { ConfirmDialog } from "@/components/kit/dialog";
import { LoadError } from "@/components/kit/load-error";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
} from "@/components/kit/menu";
import { RowListAdd } from "@/components/kit/row-list";
import { Section } from "@/components/kit/section";
import { Skeleton } from "@/components/kit/skeleton";
import {
  TABLE_ROW_ACTION_CLASS,
  Table,
  TableBody,
  TableCard,
  TableHeader,
  Td,
  Th,
  Tr,
} from "@/components/kit/table";
import {
  useMcpRuntimeTiers,
  useSaveMcpRuntimeTiers,
} from "@/lib/organization.query";
import { cn } from "@/lib/utils/tailwind";

/**
 * The CPU and memory tiers self-hosted MCP servers run on: a table of the
 * tiers in effect, with a dialog that creates or edits one and a confirm
 * that deletes one. Each saves at once.
 */
export function RuntimeTiersSection({ canEdit }: { canEdit: boolean }) {
  const query = useMcpRuntimeTiers();
  const save = useSaveMcpRuntimeTiers();
  // Kept through the dialog's exit, so its title doesn't flip to "Create".
  const [editing, setEditing] = useState<{
    tier: McpRuntimeTierSize | null;
    open: boolean;
  } | null>(null);
  const [deleting, setDeleting] = useState<McpRuntimeTierSize | null>(null);
  const [deleteFailure, setDeleteFailure] = useState<string | null>(null);
  const tiers = query.data?.tiers ?? [];

  const closeDelete = () => {
    setDeleting(null);
    setDeleteFailure(null);
  };
  const confirmDelete = async () => {
    if (!deleting) return;
    try {
      await save.mutateAsync({
        tiers: tiers
          .filter((tier) => tier.name !== deleting.name)
          .map(mcpRuntimeTierInput),
      });
      closeDelete();
    } catch (error) {
      setDeleteFailure(
        error instanceof Error && error.message
          ? error.message
          : "The tier couldn't be deleted.",
      );
    }
  };

  return (
    <Section
      title="Runtime tiers"
      description="Servers on a tier you change need a reinstall."
    >
      {query.isError ? (
        <LoadError
          title="Couldn't load runtime tiers"
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      ) : (
        <TableCard aria-busy={query.isPending || undefined}>
          <Table aria-label="Runtime tiers">
            <TableHeader>
              <Th>Tier</Th>
              <Th align="end" className={COLUMN.cpu}>
                CPU
              </Th>
              <Th align="end" className={COLUMN.cpuLimit}>
                CPU limit
              </Th>
              <Th align="end" className={COLUMN.memory}>
                Memory
              </Th>
              {canEdit && (
                <Th className={COLUMN.actions}>
                  <span className="sr-only">Actions</span>
                </Th>
              )}
            </TableHeader>
            <TableBody>
              {query.isPending
                ? [0, 1, 2].map((index) => (
                    <Tr key={index}>
                      <Td>
                        <Skeleton className="h-4 w-24" />
                      </Td>
                      <Td className={COLUMN.cpu} />
                      <Td className={COLUMN.cpuLimit} />
                      <Td className={COLUMN.memory} />
                      {canEdit && <Td />}
                    </Tr>
                  ))
                : tiers.map((tier) => (
                    <Tr key={tier.name}>
                      <Td className="font-medium text-strong">{tier.name}</Td>
                      <Td align="end" className={COLUMN.cpu}>
                        {tier.cpuRequest}
                      </Td>
                      <Td align="end" className={COLUMN.cpuLimit}>
                        {tier.cpuLimit === null ? (
                          <span className="text-muted-foreground">
                            No limit
                          </span>
                        ) : (
                          tier.cpuLimit
                        )}
                      </Td>
                      <Td align="end" className={COLUMN.memory}>
                        {formatMemory(tier.memoryRequestMiB)}
                        <span className="text-muted-foreground">
                          {" "}
                          / {formatMemory(tier.memoryLimitMiB)}
                        </span>
                      </Td>
                      {canEdit && (
                        <Td actions className="pr-4">
                          <div
                            className={cn(
                              "flex justify-end",
                              TABLE_ROW_ACTION_CLASS,
                            )}
                          >
                            <Menu>
                              <MenuTrigger asChild>
                                <Button
                                  type="button"
                                  variant="ghost"
                                  icon
                                  aria-label={`Actions for ${tier.name}`}
                                >
                                  <Ellipsis />
                                </Button>
                              </MenuTrigger>
                              <MenuContent align="end">
                                <MenuItem
                                  icon={<Pencil />}
                                  onSelect={() =>
                                    setEditing({ tier, open: true })
                                  }
                                >
                                  Edit
                                </MenuItem>
                                <MenuSeparator />
                                <MenuItem
                                  destructive
                                  icon={<Trash2 />}
                                  reason={
                                    tiers.length === 1
                                      ? "Keep at least one tier"
                                      : null
                                  }
                                  onSelect={() => {
                                    setDeleteFailure(null);
                                    setDeleting(tier);
                                  }}
                                >
                                  Delete
                                </MenuItem>
                              </MenuContent>
                            </Menu>
                          </div>
                        </Td>
                      )}
                    </Tr>
                  ))}
            </TableBody>
          </Table>
          {canEdit && query.data && (
            <RowListAdd
              className="rounded-b-lg"
              onClick={() => setEditing({ tier: null, open: true })}
            >
              Create tier
            </RowListAdd>
          )}
        </TableCard>
      )}
      {query.data && (
        <McpRuntimeTierDialog
          open={editing?.open ?? false}
          onOpenChange={(open) =>
            setEditing((current) => current && { ...current, open })
          }
          tier={editing?.tier ?? null}
          tiers={query.data}
          onSave={async (settings) => {
            await save.mutateAsync(settings);
            setEditing((current) => current && { ...current, open: false });
          }}
        />
      )}
      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(open) => {
          if (!open) closeDelete();
        }}
        title={`Delete tier ${deleting?.name ?? ""}?`}
        description={
          <>
            Servers on this tier have to move to another tier first: a tier in
            use can't be deleted.
            {deleteFailure && (
              <span role="alert" className="mt-2 block text-danger">
                {deleteFailure}
              </span>
            )}
          </>
        }
        isPending={save.isPending}
        onConfirm={() => void confirmDelete()}
        confirmLabel="Delete tier"
      />
    </Section>
  );
}

// === Internal helpers

/**
 * Columns leave as the card narrows, least useful first, so the tier's name
 * keeps 240px.
 */
const COLUMN = {
  cpu: "w-[80px]",
  cpuLimit: "hidden @[40rem]:table-cell w-[104px]",
  memory: "hidden @[34rem]:table-cell w-[160px]",
  actions: "w-[56px]",
};
