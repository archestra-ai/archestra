"use client";

import type { MyListResource } from "@archestra/shared";
import { ListMinus, ListPlus, X } from "lucide-react";
import { useState } from "react";
import type { MyListView } from "@/app/next/_parts/my-list";
import { Button } from "@/components/kit/button";
import { Chip } from "@/components/kit/chip";
import { MenuItem, MenuSeparator } from "@/components/kit/menu";
import { Notice } from "@/components/kit/notice";
import { TABLE_ROW_ACTION_CLASS, TableEmpty } from "@/components/kit/table";
import Link from "@/components/link";
import { useSession } from "@/lib/auth/auth.query";
import { useMyListItems, useSetInMyList } from "@/lib/my-list.query";
import { cn } from "@/lib/utils/tailwind";

/** The thing a row shows, as the reader's list knows it. */
export type MyListRowItem = {
  resource: MyListResource;
  id: string;
  name: string;
  authorId: string | null | undefined;
};

/** The Actions column, where it also has Add, or Add and Dismiss. */
export const MY_LIST_ACTIONS_WIDTH: Record<MyListView, string> = {
  mine: "",
  others: "",
  all: "@lg:w-[176px]",
  new: "w-[160px]",
};

/** "Required", or "New" in the registry, beside the row's name. */
export function MyListChip({
  item,
  view,
}: {
  item: MyListRowItem;
  view: MyListView;
}) {
  const state = useRowState(item);
  if (state === "required")
    return (
      <Chip tone="muted" className="shrink-0">
        Required
      </Chip>
    );
  if (state === "new" && item.resource === "mcpRegistry")
    return view === "all" ? (
      <Chip tone="info" className="shrink-0">
        Suggested
      </Chip>
    ) : null;
  // Among the new ones every row is.
  if (state === "new" && view === "all")
    return (
      <Chip tone="info" className="shrink-0">
        New
      </Chip>
    );
  return null;
}

/**
 * A row's buttons. A suggestion is only answered, with Add or Dismiss. In the
 * registry, Add comes before the row's other actions; a phone has it in the
 * menu only.
 */
export function MyListActions({
  item,
  view,
  children,
}: {
  /** Null for a row nobody lists on its own, such as a server's skill. */
  item: MyListRowItem | null;
  view: MyListView;
  children: React.ReactNode;
}) {
  if (!item || view === "mine") return children;
  return (
    <div className="flex items-center justify-end gap-1">
      <AddButtons item={item} view={view} />
      {view !== "new" && children}
    </div>
  );
}

/** The row menu's way in or out of the list, for things of other people's. */
export function MyListMenuItem({ item }: { item: MyListRowItem }) {
  const state = useRowState(item);
  const set = useSetInMyList();
  if (state === "own") return null;
  const inList = state === "added" || state === "required";
  return (
    <>
      <MenuItem
        icon={inList ? <ListMinus /> : <ListPlus />}
        reason={
          state === "required"
            ? "Required for you, so it can't be removed"
            : undefined
        }
        onSelect={() =>
          set.mutate({ resource: item.resource, id: item.id, inList: !inList })
        }
      >
        {inList ? "Remove from my list" : "Add to my list"}
      </MenuItem>
      <MenuSeparator />
    </>
  );
}

/** "3 new skills available to add", until it is reviewed or put away. */
export function MyListNotice({
  count,
  view,
  one,
  many,
  reviewHref,
}: {
  count: number;
  view: MyListView;
  one: string;
  many: string;
  reviewHref: string;
}) {
  // Put away for this visit: an unanswered suggestion stays new.
  const [hidden, setHidden] = useState(false);
  if (count === 0 || hidden || view !== "mine") return null;
  return (
    <Notice
      tone="info"
      action={
        <>
          <Button size="sm" asChild>
            <Link href={reviewHref}>Review</Link>
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            icon
            aria-label="Hide"
            onClick={() => setHidden(true)}
          >
            <X />
          </Button>
        </>
      }
    >
      {count} new {count === 1 ? one : many} available to add
    </Notice>
  );
}

/** What is suggested, once every suggestion is answered. */
export function NothingNew({ onBack }: { onBack: () => void }) {
  return (
    <TableEmpty
      title="Nothing new"
      action={
        <Button type="button" onClick={onBack}>
          Back to my list
        </Button>
      }
    />
  );
}

// === Internal helpers

function AddButtons({ item, view }: { item: MyListRowItem; view: MyListView }) {
  const state = useRowState(item);
  const set = useSetInMyList();
  if (state && state !== "new") return null;
  const answer = (inList: boolean) =>
    set.mutate({ resource: item.resource, id: item.id, inList });
  return (
    <span
      className={cn(
        "flex shrink-0 items-center gap-1",
        view === "all" && ["hidden @lg:flex", TABLE_ROW_ACTION_CLASS],
      )}
    >
      <Button
        type="button"
        size="sm"
        disabled={set.isPending}
        aria-label={`Add ${item.name} to my list`}
        onClick={() => answer(true)}
      >
        Add
      </Button>
      {view === "new" && (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={set.isPending}
          aria-label={`Dismiss ${item.name}`}
          onClick={() => answer(false)}
        >
          Dismiss
        </Button>
      )}
    </span>
  );
}

/** How a thing is in the reader's list: theirs, added, required or new to them. */
export function useRowState(item: MyListRowItem) {
  const { data: session } = useSession();
  const { data = [] } = useMyListItems();
  if (item.authorId && item.authorId === session?.user?.id) return "own";
  return data.find(
    (each) => each.resource === item.resource && each.id === item.id,
  )?.state;
}
