"use client";

import type { SupportedProvider } from "@archestra/shared";
import {
  type CollisionDetection,
  closestCenter,
  DndContext,
  type DragEndEvent,
  DragOverlay,
  KeyboardSensor,
  MeasuringStrategy,
  PointerSensor,
  pointerWithin,
  type UniqueIdentifier,
  useDroppable,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import {
  SortableContext,
  type SortingStrategy,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  ArrowDown,
  ChevronsDownUp,
  ChevronsUpDown,
  GripVertical,
  Plus,
} from "lucide-react";
import { type ReactNode, useState } from "react";
import {
  poolModelName,
  suggestModelId,
} from "@/app/llm/model-pools/_parts/model-name";
import {
  isMemberNotListed,
  isValidWeight,
  MAX_WEIGHT,
  NOT_LISTED_NOTE,
  type PoolForm,
  type PoolOptions,
  type SavedMember,
} from "@/app/llm/model-pools/_parts/pool-form";
import {
  type OrderBucket,
  type OrderMember,
  useOrderBuckets,
} from "@/app/llm/model-pools/_parts/use-order-buckets";
import { Button } from "@/components/kit/button";
import { CARD_ACTION_CLASS } from "@/components/kit/card";
import { DisclosureCard } from "@/components/kit/disclosure";
import { Input } from "@/components/kit/field";
import { IconStack } from "@/components/kit/icon-stack";
import { Meter } from "@/components/kit/progress";
import {
  ROW_HANDLE_CLASS,
  ROW_SELECT_CLASS,
  RowList,
  RowListAdd,
  RowListItem,
} from "@/components/kit/row-list";
import { Switch } from "@/components/kit/switch";
import {
  type LlmModelSelectOption,
  LlmModelSearchableSelect,
} from "@/components/llm-model-select";
import { LlmProviderApiKeyDropdown } from "@/components/llm-provider-api-key-dropdown";
import { ProviderIcon } from "@/components/provider-icon";
import { cn } from "@/lib/utils/tailwind";
import { FoldedCooldown, MemberCooldownChip } from "./pool-status";

export type MemberFields = {
  form: PoolForm;
  options: PoolOptions;
  disabled: boolean;
  /** The saved members, with live cooldowns. Empty for a new pool. */
  savedMembers: SavedMember[];
};

/** Above this many members, the orders after the first open folded. */
const FOLD_ABOVE = 4;

/**
 * A picker inside a member row reads as its value until the section is
 * pointed at; then its border and chevron show.
 */
const ROW_PICKER_CLASS = cn(
  "h-8 border-transparent bg-transparent px-2 shadow-none hover:border-input focus-visible:ring-inset dark:bg-transparent",
  ROW_SELECT_CLASS,
);

type DropTarget =
  | { kind: "order"; order: number; position?: number }
  | { kind: "gap"; before: number };

/** What a drop on `id` means: a card, a gap between cards, or a member row. */
function dropTarget(
  id: UniqueIdentifier,
  buckets: OrderBucket[],
): DropTarget | null {
  const key = String(id);
  if (key.startsWith("zone:order:")) {
    return { kind: "order", order: Number(key.slice("zone:order:".length)) };
  }
  if (key.startsWith("zone:gap:")) {
    return { kind: "gap", before: Number(key.slice("zone:gap:".length)) };
  }
  for (const bucket of buckets) {
    const position = bucket.members.findIndex((member) => member.id === key);
    if (position >= 0) return { kind: "order", order: bucket.order, position };
  }
  return null;
}

// A member row under the pointer wins over the card that holds it.
const collision: CollisionDetection = (args) => {
  const hits = pointerWithin(args);
  const found = hits.length > 0 ? hits : closestCenter(args);
  const first =
    found.find((hit) => !String(hit.id).startsWith("zone:")) ?? found[0];
  return first ? [first] : [];
};

// Rows only make room for the dragged member inside its own card.
const withinOrder: SortingStrategy = (args) =>
  args.activeIndex < 0 || args.overIndex < 0
    ? null
    : verticalListSortingStrategy(args);

/**
 * The pool's members, one card per order. Requests try order 1 first;
 * members of an order share its traffic. Drag a member into another card,
 * or onto the gap between two cards for an order of its own. With several
 * orders each card folds to one line, so a big pool stays in view.
 *
 * Returns the cards and the Collapse all button, for the section's aside.
 */
export function useMembersEditor(fields: MemberFields) {
  const { disabled, options, form } = fields;
  const orders = useOrderBuckets(fields);
  const { buckets, count, canAdd } = orders;
  const weighted = form.watch("routingStrategy") !== "least-tokens";
  const [activeId, setActiveId] = useState<UniqueIdentifier | null>(null);
  const [overId, setOverId] = useState<UniqueIdentifier | null>(null);
  // Folding goes by member, not order number, so it survives orders being
  // renumbered, and an order a member is added or dragged into opens.
  const [foldedIds, setFoldedIds] = useState(
    () =>
      new Set(
        count > FOLD_ABOVE
          ? buckets.slice(1).flatMap((bucket) => idsOf(bucket))
          : [],
      ),
  );
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
    }),
  );

  const members = buckets.flatMap((bucket) => bucket.members);
  const active = members.find((member) => member.id === activeId) ?? null;
  const dragging = active !== null;
  const target = overId === null ? null : dropTarget(overId, buckets);
  const canDrag = !disabled && count > 1;
  const canFold = buckets.length > 1;
  // An order can't fold while a member keeps Save off, so the fix stays in
  // view.
  const canFoldOrder = (bucket: OrderBucket) =>
    canFold && !bucket.members.some(needsFixing);
  const isFolded = (bucket: OrderBucket) =>
    canFoldOrder(bucket) && idsOf(bucket).every((id) => foldedIds.has(id));
  const anyFolded = buckets.some(isFolded);
  const setFolded = (bucket: OrderBucket, folded: boolean) => {
    const next = new Set(foldedIds);
    for (const id of idsOf(bucket)) {
      if (folded) next.add(id);
      else next.delete(id);
    }
    setFoldedIds(next);
  };

  const endDrag = () => {
    setActiveId(null);
    setOverId(null);
  };
  const handleDragEnd = ({ active, over }: DragEndEvent) => {
    endDrag();
    const from = members.find((member) => member.id === active.id)?.index;
    if (from === undefined || !over || over.id === active.id) return;
    const drop = dropTarget(over.id, buckets);
    if (drop?.kind === "order") {
      orders.moveToOrder(from, drop.order, drop.position);
    }
    if (drop?.kind === "gap") orders.moveToNewOrderBefore(from, drop.before);
  };

  const addRow = (order: number, label: string) => (
    <RowListAdd
      disabled={disabled || !canAdd}
      aria-label={
        label === "Add member" && buckets.length > 1
          ? `Add member to order ${order}`
          : undefined
      }
      onClick={() => orders.addToOrder(order)}
    >
      {label}
    </RowListAdd>
  );

  const collapseAll = canFold ? (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      className={cn("text-muted-foreground", CARD_ACTION_CLASS)}
      onClick={() =>
        setFoldedIds(
          new Set(anyFolded ? [] : buckets.filter(canFoldOrder).flatMap(idsOf)),
        )
      }
    >
      {anyFolded ? (
        <ChevronsUpDown aria-hidden />
      ) : (
        <ChevronsDownUp aria-hidden />
      )}
      <span>{anyFolded ? "Expand all" : "Collapse all"}</span>
    </Button>
  ) : null;

  const rowsOf = (bucket: OrderBucket) => (
    <SortableContext
      items={bucket.members.map((member) => member.id)}
      strategy={withinOrder}
    >
      {bucket.members.map((member) => (
        <MemberRow
          key={member.id}
          row={member}
          order={bucket.order}
          fields={fields}
          shared={bucket.members.length > 1 && weighted}
          canDrag={canDrag}
          onRemove={() => orders.removeAt(member.index)}
        />
      ))}
    </SortableContext>
  );

  const cards =
    count === 0 ? (
      <RowList
        empty="Add the provider keys that serve this model."
        add={addRow(1, "Add member")}
      />
    ) : (
      <DndContext
        sensors={sensors}
        collisionDetection={collision}
        measuring={{ droppable: { strategy: MeasuringStrategy.Always } }}
        onDragStart={({ active }) => setActiveId(active.id)}
        onDragOver={({ over }) => setOverId(over?.id ?? null)}
        onDragEnd={handleDragEnd}
        onDragCancel={endDrag}
      >
        <div className="flex flex-col">
          <DropSlot
            id="zone:gap:1"
            active={dragging}
            label="Drop here for a new order 1"
          />
          {buckets.map((bucket) => (
            <div key={bucket.order}>
              {bucket.order > 1 && (
                <DropSlot
                  id={`zone:gap:${bucket.order}`}
                  active={dragging}
                  label={`Drop here for a new order between ${bucket.order - 1} and ${bucket.order}`}
                >
                  <p className="flex h-8 items-center gap-2 pl-4 text-xs text-muted-foreground">
                    <ArrowDown aria-hidden className="size-3.5" />
                    <span>If every member above is unavailable</span>
                  </p>
                </DropSlot>
              )}
              <OrderCard
                bucket={bucket}
                several={buckets.length > 1}
                canFold={canFoldOrder(bucket)}
                folded={isFolded(bucket)}
                onFold={(folded) => setFolded(bucket, folded)}
                highlighted={
                  dragging &&
                  target?.kind === "order" &&
                  target.order === bucket.order
                }
                summary={
                  <FoldedSummary
                    bucket={bucket}
                    options={options}
                    weighted={weighted}
                  />
                }
                add={addRow(bucket.order, "Add member")}
              >
                {rowsOf(bucket)}
              </OrderCard>
            </div>
          ))}
          <DragOverlay dropAnimation={null}>
            {active ? <DragPreview member={active} options={options} /> : null}
          </DragOverlay>
          <div className="pt-3">
            {/* Past the last card: a drop here makes a new last order. */}
            <DropSlot
              id={`zone:gap:${buckets.length + 1}`}
              active={dragging}
              label="Drop here for a new order"
            >
              <RowList add={addRow(buckets.length + 1, "Add fallback order")} />
            </DropSlot>
          </div>
        </div>
      </DndContext>
    );

  return { cards, collapseAll, count, canAdd };
}

function needsFixing({ member, repeatsOrder }: OrderMember): boolean {
  return (
    !member.providerApiKeyId ||
    !member.modelId.trim() ||
    !isValidWeight(member.weight) ||
    repeatsOrder !== null
  );
}

function idsOf(bucket: OrderBucket): string[] {
  return bucket.members.map((member) => member.id);
}

/** A drop target that shows its normal content until a drag starts. */
function DropSlot({
  id,
  active,
  label,
  children,
}: {
  id: string;
  active: boolean;
  label: string;
  children?: ReactNode;
}) {
  const { setNodeRef, isOver } = useDroppable({ id });
  return (
    <div ref={setNodeRef}>
      {active ? (
        <div
          className={cn(
            "my-1 flex h-8 items-center justify-center gap-2 rounded-md border bg-card text-xs text-muted-foreground transition-colors motion-reduce:transition-none",
            isOver && "border-ring text-foreground ring-[3px] ring-ring/20",
          )}
        >
          <Plus aria-hidden className="size-3.5" />
          <span>{label}</span>
        </div>
      ) : (
        children
      )}
    </div>
  );
}

/**
 * One order's card. With one order it is a plain list; with several each
 * card is named "Order N" and folds to a one-line summary, unless a member
 * in it needs fixing.
 */
function OrderCard({
  bucket,
  several,
  canFold,
  folded,
  onFold,
  highlighted,
  summary,
  add,
  children,
}: {
  bucket: OrderBucket;
  several: boolean;
  canFold: boolean;
  folded: boolean;
  onFold: (folded: boolean) => void;
  highlighted: boolean;
  summary: ReactNode;
  add: ReactNode;
  children: ReactNode;
}) {
  const { order } = bucket;
  const { setNodeRef } = useDroppable({ id: `zone:order:${order}` });
  const list = (
    <RowList
      className={cn("@container", several && "rounded-none border-0")}
      highlighted={!several && highlighted}
      add={add}
    >
      {children}
    </RowList>
  );
  const title = (
    <>
      Order {order}
      {order === 1 && (
        <span className="ml-2 font-normal text-muted-foreground">
          tried first
        </span>
      )}
    </>
  );
  return (
    <section ref={setNodeRef} aria-label={`Order ${order}`}>
      {!several ? (
        list
      ) : canFold ? (
        <DisclosureCard
          title={title}
          summary={summary}
          open={!folded}
          onOpenChange={(open) => onFold(!open)}
          highlighted={highlighted}
        >
          {list}
        </DisclosureCard>
      ) : (
        <div
          data-highlighted={highlighted || undefined}
          className="overflow-hidden rounded-lg border bg-card text-sm transition-shadow data-[highlighted]:border-ring data-[highlighted]:ring-[3px] data-[highlighted]:ring-ring/20"
        >
          <h3 className="flex min-h-12 items-center px-4 font-medium text-strong">
            {title}
          </h3>
          <div className="border-t">{list}</div>
        </div>
      )}
    </section>
  );
}

/** A folded order's line: who is in it, how traffic splits, how many are off. */
function FoldedSummary({
  bucket,
  options,
  weighted,
}: {
  bucket: OrderBucket;
  options: PoolOptions;
  weighted: boolean;
}) {
  const { members } = bucket;
  const names = [
    ...new Set(
      members.map(
        ({ member, saved }) =>
          options.keysById.get(member.providerApiKeyId)?.name ??
          saved?.providerApiKeyName ??
          "Provider key",
      ),
    ),
  ];
  const off = members.filter(({ member }) => !member.enabled).length;
  const shares = members.flatMap(({ share }) =>
    share === null ? [] : [share],
  );
  const only = members.length === 1 ? members[0] : null;
  const facts = [
    names.join(", "),
    members.length > 3
      ? `${members.length} members`
      : weighted && shares.length > 1
        ? shares.map((share) => `${share}%`).join(" / ")
        : null,
    off > 0 ? `${off} off` : null,
  ].filter((fact): fact is string => !!fact);

  return (
    <>
      <IconStack
        max={4}
        items={members.flatMap(({ id, member, saved }) => {
          const key = options.keysById.get(member.providerApiKeyId);
          const provider = key?.provider ?? saved?.provider;
          return provider
            ? [
                {
                  key: id,
                  icon: <ProviderIcon provider={provider} size={12} />,
                  label: `${key?.name ?? saved?.providerApiKeyName ?? "Provider key"}, ${member.modelId}`,
                },
              ]
            : [];
        })}
      />
      <span className="min-w-0 truncate">{facts.join(", ")}</span>
      {only && (
        <span className="min-w-0 max-w-48 shrink truncate font-mono">
          {only.member.modelId}
        </span>
      )}
      <FoldedCooldown
        saved={members.flatMap(({ saved }) => (saved ? [saved] : []))}
      />
    </>
  );
}

/**
 * One member: its provider key and model id, read as text until pointed at,
 * then its weight and share of the order, on or off, and remove. A second
 * line says what needs attention.
 */
function MemberRow({
  row,
  order,
  fields,
  shared,
  canDrag,
  onRemove,
}: {
  row: OrderMember;
  order: number;
  fields: MemberFields;
  /** Other members share this order by weight. */
  shared: boolean;
  canDrag: boolean;
  onRemove: () => void;
}) {
  const { form, options, disabled } = fields;
  const { index, member, repeatsOrder } = row;
  const {
    attributes,
    isDragging,
    listeners,
    setNodeRef,
    transform,
    transition,
  } = useSortable({ id: row.id, disabled: !canDrag });
  const { availableKeys, keysById, modelIdsByKey, modelIdsByProvider } =
    options;
  const poolName = form.watch("name").trim();
  const key = keysById.get(member.providerApiKeyId);
  // Another person's personal connection: kept, but only they can change it.
  const retainedOnly = !!row.saved && !key;
  const provider = key?.provider ?? row.saved?.provider;
  const keyName =
    key?.name ?? row.saved?.providerApiKeyName ?? "Personal connection";
  const modelOptions = toModelOptions({
    provider,
    keyModels: modelIdsByKey.get(member.providerApiKeyId) ?? [],
    providerModels: provider ? (modelIdsByProvider.get(provider) ?? []) : [],
  });
  const modelName = provider
    ? poolModelName(provider, member.modelId)
    : member.modelId;
  // Only warn when both names are ones the catalog knows: a typed id or a
  // pool named after no model says nothing either way.
  const otherModel =
    member.modelId.trim() !== "" &&
    options.modelNames.includes(poolName) &&
    options.modelNames.includes(modelName) &&
    modelName !== poolName;
  const repeated = repeatsOrder !== null;
  const weightValid = isValidWeight(member.weight);

  const notes: ReactNode[] = [];
  if (row.saved)
    notes.push(<MemberCooldownChip key="cooldown" saved={row.saved} />);
  if (retainedOnly)
    notes.push(
      <span key="retained">
        Another person's connection, only they can change it
      </span>,
    );
  if (repeated)
    notes.push(
      <span key="repeated" role="alert" className="text-danger">
        {repeatsOrder === order
          ? "Already in this order with this key and model."
          : `Already in order ${repeatsOrder} with this key and model.`}
      </span>,
    );
  if (otherModel)
    notes.push(
      <span key="other" className="text-warning">
        Not the same model as {poolName}.
      </span>,
    );
  if (
    isMemberNotListed({
      member,
      saved: row.saved,
      keyModels: options.listedModelIdsByKey.get(member.providerApiKeyId),
    })
  )
    notes.push(
      <span key="not-listed" className="text-warning">
        {NOT_LISTED_NOTE}
      </span>,
    );
  if (shared && !weightValid)
    notes.push(
      <span key="weight" role="alert" className="text-danger">
        Use a weight from 1 to {MAX_WEIGHT}.
      </span>,
    );
  if (shared && row.share !== null)
    notes.push(
      <span key="share" className="tabular-nums @md:hidden">
        {row.share}% of traffic
      </span>,
    );

  return (
    <RowListItem
      ref={setNodeRef}
      style={{ transform: CSS.Transform.toString(transform), transition }}
      className={cn(isDragging && "opacity-50")}
      handle={
        canDrag ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            icon
            aria-label={`Drag ${keyName} ${member.modelId} into another order`}
            className={ROW_HANDLE_CLASS}
            {...attributes}
            {...listeners}
          >
            <GripVertical />
          </Button>
        ) : undefined
      }
      icon={
        provider ? (
          <ProviderIcon provider={provider as SupportedProvider} />
        ) : (
          <span className="size-4 rounded-sm bg-muted" />
        )
      }
      title={
        <div className="flex min-w-0 flex-col font-normal @md:flex-row @md:items-center @md:gap-2">
          {retainedOnly ? (
            <>
              <span
                className="truncate px-2 leading-8 font-medium"
                title="Only the owner can change this connection or its model."
              >
                {keyName}
              </span>
              <span className="truncate px-2 font-mono leading-8 text-muted-foreground">
                {member.modelId}
              </span>
            </>
          ) : (
            <>
              <div className="min-w-0 @md:w-2/5 @md:shrink-0">
                <LlmProviderApiKeyDropdown
                  triggerVariant="kit"
                  availableKeys={availableKeys}
                  selectedApiKeyId={member.providerApiKeyId || null}
                  open={false}
                  onOpenChange={() => {}}
                  disabled={disabled}
                  onSelectKey={(keyId) => {
                    form.setValue(`members.${index}.providerApiKeyId`, keyId, {
                      shouldDirty: true,
                    });
                    form.setValue(
                      `members.${index}.modelId`,
                      suggestModelId(
                        poolName,
                        keysById.get(keyId)?.provider,
                        modelIdsByKey.get(keyId),
                      ),
                      { shouldDirty: true },
                    );
                  }}
                  emptyTriggerLabel="Choose a provider key"
                  triggerClassName={cn(
                    ROW_PICKER_CLASS,
                    "font-medium text-strong",
                    // A blank picker shows its border, so it reads as one.
                    !member.providerApiKeyId && "border-input",
                    repeated && "border-destructive",
                  )}
                  triggerAriaLabel="Provider key"
                />
              </div>
              <div className="min-w-0 flex-1">
                <LlmModelSearchableSelect
                  variant="kit"
                  options={modelOptions}
                  value={member.modelId}
                  onValueChange={(value) =>
                    form.setValue(`members.${index}.modelId`, value, {
                      shouldDirty: true,
                    })
                  }
                  disabled={disabled || !member.providerApiKeyId}
                  allowCustom
                  ariaLabel="Model ID"
                  placeholder="Choose or type a model ID"
                  searchPlaceholder="Search or type a model ID"
                  emptyMessage="This key has no synced models. Type the model ID."
                  className={cn(
                    ROW_PICKER_CLASS,
                    "font-mono",
                    !member.modelId && "border-input",
                    repeated && "border-destructive",
                  )}
                />
              </div>
            </>
          )}
        </div>
      }
      description={
        notes.length > 0 ? (
          <span className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 pl-2">
            {notes}
          </span>
        ) : undefined
      }
      trailing={
        <>
          {shared && (
            <Input
              type="number"
              min={1}
              max={MAX_WEIGHT}
              aria-label={`Weight for ${keyName} ${member.modelId}`}
              className="w-16 font-mono tabular-nums"
              disabled={disabled}
              aria-invalid={!weightValid || undefined}
              {...form.register(`members.${index}.weight`, {
                valueAsNumber: true,
              })}
            />
          )}
          {shared && (
            <span className="hidden w-16 @md:block">
              {row.share === null ? (
                <span className="text-sm text-muted-foreground">Off</span>
              ) : (
                <Meter value={row.share} />
              )}
            </span>
          )}
          <Switch
            checked={member.enabled}
            onCheckedChange={(on) =>
              form.setValue(`members.${index}.enabled`, on, {
                shouldDirty: true,
              })
            }
            disabled={disabled}
            aria-label={`${keyName} ${member.modelId} on`}
          />
        </>
      }
      onRemove={disabled ? undefined : onRemove}
      removeLabel={`Remove ${keyName} ${member.modelId}`}
      holdRemove={disabled}
    />
  );
}

/**
 * The model ids a member can pick: the ones its key has synced, or, when it
 * has synced none, every one its provider's keys list, marked as such.
 */
function toModelOptions({
  provider,
  keyModels,
  providerModels,
}: {
  provider: SupportedProvider | undefined;
  keyModels: string[];
  providerModels: string[];
}): LlmModelSelectOption[] {
  if (!provider) return [];
  const unsynced = keyModels.length === 0;
  return (unsynced ? providerModels : keyModels).map((modelId) => ({
    value: modelId,
    model: modelId,
    provider,
    badge: unsynced ? "Not synced" : undefined,
  }));
}

/** The chip that follows the pointer while a member is dragged. */
function DragPreview({
  member,
  options,
}: {
  member: OrderMember;
  options: PoolOptions;
}) {
  const key = options.keysById.get(member.member.providerApiKeyId);
  const provider = key?.provider ?? member.saved?.provider;
  return (
    <div className="flex w-fit max-w-80 cursor-grabbing items-center gap-2 rounded-md border bg-popover px-3 py-2 text-sm shadow-lg">
      <GripVertical aria-hidden className="size-4 text-muted-foreground" />
      {provider && <ProviderIcon provider={provider} size={16} />}
      <span className="truncate">
        {key?.name ?? member.saved?.providerApiKeyName ?? "Provider key"}
      </span>
      <span className="truncate font-mono text-xs text-muted-foreground">
        {member.member.modelId}
      </span>
    </div>
  );
}
