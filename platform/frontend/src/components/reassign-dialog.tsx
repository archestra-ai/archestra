"use client";

import { ArrowRight, Ban, type LucideIcon, Trash2 } from "lucide-react";
import type { ReactNode } from "react";
import { FormDialog } from "@/components/form-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { DialogBody, DialogStickyFooter } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { cn } from "@/lib/utils/tailwind";

export type ReassignItem = {
  id: string;
  name: ReactNode;
  /** Shown on the right of the row, such as who the item is shared with. */
  detail?: ReactNode;
  /** A line under the row, such as why the item can't move. */
  note?: ReactNode;
};

export type ReassignGroup = {
  key: string;
  label: string;
  icon: LucideIcon;
  items: ReassignItem[];
};

export type ReassignDeletedCount = {
  key: string;
  label: string;
  icon: LucideIcon;
  count: number;
};

/**
 * Confirms removing something that other objects depend on. The objects that
 * survive move to a destination the person picks; the ledger lists what moves
 * and, optionally, what is deleted along with it.
 */
export function ReassignDialog({
  onOpenChange,
  title,
  description,
  picker,
  notice,
  blocked,
  moving,
  deleted,
  empty,
  details,
  footerNote,
  headerExtra,
  confirm,
  progress,
}: {
  onOpenChange: (open: boolean) => void;
  title: string;
  description: ReactNode;
  headerExtra?: ReactNode;
  /** The destination control. Omit it when nothing needs a new home. */
  picker?: {
    label: string;
    htmlFor?: string;
    control: ReactNode;
    /** Helper text under the control; `error` replaces it in red. */
    hint?: ReactNode;
    error?: ReactNode;
  };
  /** Shown above the picker, such as what the move changes. */
  notice?: ReactNode;
  /**
   * Objects the destination refuses, listed first so their reasons are in
   * view right under the picker.
   */
  blocked?: { title: ReactNode; groups: ReassignGroup[] };
  moving?: { title: ReactNode; groups: ReassignGroup[] };
  deleted?: { counts: ReassignDeletedCount[]; note: ReactNode };
  /** The ledger's only line when nothing moves and nothing is deleted. */
  empty?: ReactNode;
  /** Shown under the ledger, such as what else the move changes. */
  details?: ReactNode;
  /** Shown under the ledger, such as a failed attempt's message. */
  footerNote?: ReactNode;
  /**
   * Once confirmed, for a run the dialog follows step by step: the run takes
   * the form's place, under its own title and with its own footer.
   */
  progress?: { title: string; body: ReactNode; footer: ReactNode };
  confirm: {
    label: string;
    disabled: boolean;
    onConfirm: () => void;
  };
}) {
  const countOf = (groups?: ReassignGroup[]) =>
    groups?.reduce((sum, group) => sum + group.items.length, 0) ?? 0;
  const blockedCount = countOf(blocked?.groups);
  const movingCount = countOf(moving?.groups);
  const deletedTotal =
    deleted?.counts.reduce((sum, item) => sum + item.count, 0) ?? 0;

  return (
    <FormDialog
      open
      onOpenChange={onOpenChange}
      title={progress?.title ?? title}
      description={progress ? undefined : description}
      headerExtra={headerExtra}
      size={movingCount + blockedCount > 0 || progress ? "medium" : "small"}
      // A run it follows closes from its own footer only, never by a stray
      // click or key: what it shows could not be opened again.
      preventCloseOnInteractOutside={!!progress}
      preventCloseOnEscape={!!progress}
    >
      {progress ? (
        <>
          <DialogBody>{progress.body}</DialogBody>
          <DialogStickyFooter className="mt-0">
            {progress.footer}
          </DialogStickyFooter>
        </>
      ) : (
        <>
          <DialogBody className="space-y-5">
            {notice}

            {picker && (
              <div className="space-y-2">
                <Label htmlFor={picker.htmlFor}>{picker.label}</Label>
                {picker.control}
                {picker.error ? (
                  <p className="text-destructive text-xs">{picker.error}</p>
                ) : picker.hint ? (
                  <p className="text-muted-foreground text-xs">{picker.hint}</p>
                ) : null}
              </div>
            )}

            <div className="overflow-hidden rounded-md border">
              {blocked && blockedCount > 0 && (
                // Told as plainly as what moves: it is a list to read, not an error.
                <section className="min-w-0">
                  <ReassignLedgerHeader
                    icon={<Ban className="size-4" />}
                    title={blocked.title}
                    count={blockedCount}
                  />
                  <ReassignLedgerGroups
                    groups={blocked.groups}
                    className="max-h-56"
                  />
                </section>
              )}

              {moving && movingCount > 0 && (
                <section
                  className={cn("min-w-0", blockedCount > 0 && "border-t")}
                >
                  <ReassignLedgerHeader
                    icon={<ArrowRight className="size-4" />}
                    title={moving.title}
                    count={movingCount}
                  />
                  <ReassignLedgerGroups
                    groups={moving.groups}
                    className="max-h-72"
                  />
                </section>
              )}

              {deleted && deletedTotal > 0 && (
                <section
                  className={cn(
                    "min-w-0 bg-destructive/[0.03]",
                    movingCount + blockedCount > 0 && "border-t",
                  )}
                >
                  <ReassignLedgerHeader
                    icon={<Trash2 className="size-4" />}
                    title={<span>Deleted</span>}
                    count={deletedTotal}
                    destructive
                  />
                  <ul className="space-y-1 px-3 py-2">
                    {deleted.counts.map((item) => (
                      <li
                        key={item.key}
                        className="flex items-center gap-2 py-1 text-sm"
                      >
                        <item.icon className="size-3.5 shrink-0 text-muted-foreground" />
                        <span className="flex-1">{item.label}</span>
                        <span className="font-medium text-destructive tabular-nums">
                          {item.count}
                        </span>
                      </li>
                    ))}
                  </ul>
                  <p className="px-3 pb-3 text-muted-foreground text-xs">
                    {deleted.note}
                  </p>
                </section>
              )}

              {movingCount + blockedCount === 0 &&
                deletedTotal === 0 &&
                empty && (
                  <p className="px-3 py-3 text-muted-foreground text-sm">
                    {empty}
                  </p>
                )}
            </div>

            {details}

            {footerNote}
          </DialogBody>
          <DialogStickyFooter className="mt-0">
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={confirm.disabled}
              onClick={confirm.onConfirm}
            >
              {confirm.label}
            </Button>
          </DialogStickyFooter>
        </>
      )}
    </FormDialog>
  );
}

function ReassignLedgerGroups({
  groups,
  className,
}: {
  groups: ReassignGroup[];
  className?: string;
}) {
  return (
    <div className={cn("overflow-y-auto", className)}>
      {groups.map((group) => (
        <div key={group.key} className="border-b last:border-b-0">
          <div className="flex items-center gap-2 bg-muted/40 px-3 py-1.5 font-medium text-muted-foreground text-xs">
            <group.icon className="size-3.5 shrink-0 text-muted-foreground" />
            <span>{group.label}</span>
            <span className="ml-auto tabular-nums">{group.items.length}</span>
          </div>
          <ul>
            {group.items.map((item) => (
              <li key={item.id} className="px-3 py-2 text-sm">
                <div className="flex items-center gap-3">
                  <span className="min-w-0 flex-1 truncate font-medium">
                    {item.name}
                  </span>
                  {item.detail && (
                    <span className="flex shrink-0 items-center gap-1 text-muted-foreground text-xs">
                      {item.detail}
                    </span>
                  )}
                </div>
                {item.note && <div className="mt-0.5 text-xs">{item.note}</div>}
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}

export function ReassignLedgerHeader({
  icon,
  title,
  count,
  destructive,
}: {
  icon: ReactNode;
  title: ReactNode;
  count: number;
  destructive?: boolean;
}) {
  return (
    <div
      className={cn(
        "flex items-center gap-2 border-b px-3 py-2.5 font-semibold text-sm",
        destructive ? "text-destructive" : "text-muted-foreground",
      )}
    >
      {icon}
      <span className="min-w-0 flex-1 truncate">{title}</span>
      <Badge
        variant="outline"
        className={cn(
          "tabular-nums",
          destructive && "border-destructive/40 text-destructive",
        )}
      >
        {count}
      </Badge>
    </div>
  );
}
