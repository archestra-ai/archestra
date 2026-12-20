"use client";

import {
  builtInProviderLabel,
  MAX_INTEGRATION_DISPLAY_NAME_LENGTH,
  type SupportedProvider,
  subscriptionKindForProvider,
} from "@archestra/shared";
import { Pencil, Search } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  CARDS,
  cardId,
  cardLabel,
  cardName,
  cardNameField,
  cardNote,
  type DraftEntry,
  EMPTY_DRAFT_ENTRY,
  isPersonalCard,
  type ProviderCard,
} from "@/app/settings/llm/_parts/model-provider-cards";
import { Button } from "@/components/kit/button";
import { Input } from "@/components/kit/field";
import {
  ROW_ACTION_CLASS,
  RowList,
  RowListItem,
} from "@/components/kit/row-list";
import { Switch } from "@/components/kit/switch";
import { ProviderIcon } from "@/components/provider-icon";
import { SubscriptionBrandIcon } from "@/components/subscription-brand-icon";
import { providerSearchHaystack } from "@/lib/provider-search";
import { cn } from "@/lib/utils/tailwind";

export type ProvidersDraft = Record<SupportedProvider, DraftEntry>;

/**
 * Which model providers the deployment offers, and the name it shows each
 * under: one row per provider, or per plan of a provider with more than one
 * way in (OpenAI API keys beside ChatGPT). A provider switched off leaves
 * every picker, and the API refuses to configure it; keys that already exist
 * keep working. The name is renamed in place; a renamed row keeps its own
 * name beside the new one. The search also finds a provider by the name
 * people here know it by.
 */
export function ModelProvidersList({
  draft,
  onChange,
  disabled,
}: {
  draft: ProvidersDraft;
  onChange: (provider: SupportedProvider, changes: Partial<DraftEntry>) => void;
  disabled: boolean;
}) {
  const [search, setSearch] = useState("");
  const query = search.trim().toLowerCase();
  const visible = CARDS.filter((card) =>
    providerSearchHaystack({
      provider: card.provider,
      labels: [
        cardLabel(card),
        cardName(draft[card.provider] ?? EMPTY_DRAFT_ENTRY, card),
        cardNote(card),
        isPersonalCard(card) ? builtInProviderLabel(card.provider) : null,
      ],
    })
      .toLowerCase()
      .includes(query),
  );
  return (
    <div className="space-y-3">
      <Input
        type="search"
        aria-label="Search providers"
        placeholder="Search providers"
        prefix={<Search aria-hidden className="size-4" />}
        value={search}
        onChange={(event) => setSearch(event.target.value)}
      />
      <RowList
        aria-label="Model providers"
        className="max-h-[480px] overflow-y-auto"
        empty={`No providers match "${search.trim()}".`}
      >
        {visible.map((card) => {
          const entry = draft[card.provider] ?? EMPTY_DRAFT_ENTRY;
          const { plan } = card;
          return (
            <ProviderRow
              key={cardId(card)}
              card={card}
              name={cardName(entry, card)}
              available={plan ? !entry.hiddenPlans[plan] : !entry.hidden}
              disabled={disabled}
              onAvailableChange={(on) =>
                onChange(
                  card.provider,
                  plan
                    ? { hiddenPlans: { ...entry.hiddenPlans, [plan]: !on } }
                    : { hidden: !on },
                )
              }
              onRename={(name) =>
                onChange(card.provider, { [cardNameField(card)]: name })
              }
            />
          );
        })}
      </RowList>
    </div>
  );
}

// === Internal helpers

/**
 * One provider: its logo, the name it shows under, what kind of access the
 * row is (API keys, a personal subscription), and its switch. Rename turns
 * the name into a field: Enter or leaving it applies, Esc puts it back, and
 * Reset returns to the provider's own name.
 */
function ProviderRow({
  card,
  name,
  available,
  disabled,
  onAvailableChange,
  onRename,
}: {
  card: ProviderCard;
  name: string;
  available: boolean;
  disabled: boolean;
  onAvailableChange: (available: boolean) => void;
  onRename: (name: string) => void;
}) {
  const label = cardLabel(card);
  const note = cardNote(card);
  // "ChatGPT personal subscription", "OpenAI API keys".
  const fullLabel = note
    ? `${label} ${note.replace(/^[A-Z][a-z]/, (start) => start.toLowerCase())}`
    : label;
  const customName = name.trim();
  const renamed = customName !== "" && customName !== label;
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(name);
  const renameButton = useRef<HTMLButtonElement>(null);
  const resetButton = useRef<HTMLButtonElement>(null);
  // Esc ends the edit before the field loses focus; the blur that follows
  // must not keep what Esc threw away.
  const cancelled = useRef(false);
  // Enter and Esc hand focus back to Rename, for the keyboard.
  const refocus = useRef(false);
  useEffect(() => {
    if (editing || !refocus.current) return;
    refocus.current = false;
    renameButton.current?.focus();
  }, [editing]);

  const finish = () => {
    if (!cancelled.current) onRename(value.trim());
    cancelled.current = true;
    setEditing(false);
  };

  return (
    <RowListItem
      data-testid={`model-provider-row-${cardId(card)}`}
      data-hidden={!available || undefined}
      wrap
      icon={
        <span className={cn(!available && "opacity-50")}>
          {isPersonalCard(card) ? (
            <SubscriptionBrandIcon
              provider={card.provider}
              kind={subscriptionKindForProvider(card.provider)}
              size={16}
            />
          ) : (
            <ProviderIcon provider={card.provider} size={16} />
          )}
        </span>
      }
      title={
        editing ? (
          <Input
            autoFocus
            aria-label={`${fullLabel} display name`}
            className="h-7 max-w-xs"
            value={value}
            placeholder={label}
            maxLength={MAX_INTEGRATION_DISPLAY_NAME_LENGTH}
            onChange={(event) => setValue(event.target.value)}
            onBlur={(event) => {
              // Moving to Reset keeps the edit open for it.
              if (event.relatedTarget === resetButton.current) return;
              finish();
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                refocus.current = true;
                finish();
              } else if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                cancelled.current = true;
                refocus.current = true;
                setEditing(false);
              }
            }}
          />
        ) : (
          <span className={cn(!available && "text-muted-foreground")}>
            {renamed ? customName : label}
          </span>
        )
      }
      description={
        note || renamed ? (
          <span>
            {[note, renamed && !editing ? `renamed from ${label}` : null]
              .filter(Boolean)
              .join(", ")}
          </span>
        ) : undefined
      }
      trailing={
        <>
          {editing && renamed ? (
            <Button
              ref={resetButton}
              type="button"
              variant="ghost"
              size="sm"
              // Keeps focus in the field, so the click lands before the
              // edit closes on blur.
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                cancelled.current = true;
                refocus.current = true;
                onRename("");
                setEditing(false);
              }}
            >
              Reset to {label}
            </Button>
          ) : null}
          <Button
            ref={renameButton}
            type="button"
            variant="ghost"
            size="sm"
            icon
            className={cn("text-muted-foreground", ROW_ACTION_CLASS)}
            aria-label={`Rename ${fullLabel}`}
            disabled={disabled || editing}
            onClick={() => {
              cancelled.current = false;
              setValue(name);
              setEditing(true);
            }}
          >
            <Pencil aria-hidden />
          </Button>
          <Switch
            aria-label={`Offer ${fullLabel}`}
            checked={available}
            disabled={disabled}
            onCheckedChange={onAvailableChange}
          />
        </>
      }
    />
  );
}
