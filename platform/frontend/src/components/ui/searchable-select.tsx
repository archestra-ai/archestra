"use client";

import type { PopoverContentProps } from "@radix-ui/react-popover";
import { Check, ChevronDown, Search } from "lucide-react";
import * as React from "react";
import { Button } from "@/components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { useListboxNavigation } from "@/lib/hooks/use-listbox-navigation";
import { matchesSearchTokens } from "@/lib/search-tokens";
import { cn } from "@/lib/utils/tailwind";

interface SearchableSelectItem {
  value: string;
  label: string;
  description?: string;
  searchText?: string;
  content?: React.ReactNode;
  selectedContent?: React.ReactNode;
  disabled?: boolean;
  checked?: boolean;
  /**
   * A heading the option is listed under. Headings show only when the
   * (filtered) options span more than one group, or with `headingForOneGroup`;
   * options that follow one another with the same group share one heading,
   * so give them in group order.
   */
  group?: string;
  /** Shown before the label, e.g. the `Plus` on a "Create new" action. */
  icon?: React.ReactNode;
}

interface SearchableSelectProps {
  value: string;
  onValueChange: (value: string) => void;
  placeholder?: string;
  /** Applied to the trigger, so a sibling `<Label htmlFor>` can point at it. */
  id?: string;
  /**
   * Accessible name for the trigger. `role="combobox"` takes its name from the
   * author rather than from the trigger's contents, so without this the control
   * announces as an unnamed combobox.
   */
  ariaLabel?: string;
  /** Applied to the trigger, so tests can reach the control by test id. */
  "data-testid"?: string;
  /**
   * Forwarded to the trigger. A form wrapper (`FormControl`) injects these to
   * point the control at its description and error text; dropping them leaves
   * the message on screen but unannounced.
   */
  "aria-describedby"?: string;
  "aria-invalid"?: React.AriaAttributes["aria-invalid"];
  searchPlaceholder?: string;
  items: Array<SearchableSelectItem>;
  /**
   * Rendered above the search results and never filtered out — for standing
   * choices like "Unassigned" that must stay reachable while searching.
   */
  pinnedItems?: Array<SearchableSelectItem>;
  /**
   * Rendered below the results behind a divider and never filtered out — for
   * actions like "Create new key". Picking one calls `onValueChange` with its
   * value like any option, so the caller intercepts it.
   */
  footerItems?: Array<SearchableSelectItem>;
  /**
   * Show the heading even when every option is in one group, where it tells
   * the options apart from the pinned ones.
   */
  headingForOneGroup?: boolean;
  className?: string;
  size?: "default" | "sm";
  disabled?: boolean;
  allowCustom?: boolean;
  showSearchIcon?: boolean;
  /**
   * Set false where the options are a short fixed set — a filter over two or
   * three known values shows the reader everything already, so the search
   * field is the one thing in the popover with nothing to do.
   *
   * Deliberately the caller's call rather than a count: keying it off how many
   * options happen to exist would give a roster a search field in one
   * organization and not another, and the search-first pickers (users, models,
   * virtual keys) would lose theirs whenever the list happened to be short.
   */
  showSearch?: boolean;
  hint?: string;
  onSearchQueryChange?: (value: string) => void;
  emptyMessage?: string;
  multiline?: boolean;
  contentClassName?: string;
  contentSide?: PopoverContentProps["side"];
  contentAlign?: PopoverContentProps["align"];
  contentAvoidCollisions?: PopoverContentProps["avoidCollisions"];
  listClassName?: string;
  /** Called when the popover opens or closes, e.g. to load options lazily. */
  onOpenChange?: (open: boolean) => void;
}

export function SearchableSelect({
  value,
  onValueChange,
  placeholder = "Select...",
  id,
  ariaLabel,
  "data-testid": testId,
  "aria-describedby": ariaDescribedBy,
  "aria-invalid": ariaInvalid,
  searchPlaceholder = "Search...",
  items,
  pinnedItems,
  footerItems,
  headingForOneGroup = false,
  className,
  size = "default",
  disabled = false,
  allowCustom = false,
  showSearchIcon = true,
  showSearch = true,
  hint,
  onSearchQueryChange,
  emptyMessage = "No results found.",
  multiline = false,
  contentClassName,
  contentSide,
  contentAlign,
  contentAvoidCollisions,
  listClassName,
  onOpenChange,
}: SearchableSelectProps) {
  const [open, setOpenState] = React.useState(false);
  const setOpen = React.useCallback(
    (next: boolean) => {
      setOpenState(next);
      onOpenChange?.(next);
    },
    [onOpenChange],
  );
  const [searchQuery, setSearchQuery] = React.useState("");

  const filteredItems = React.useMemo(() => {
    if (!searchQuery) return items;

    return items.filter((item) =>
      matchesSearchTokens(searchQuery, [
        item.searchText ?? item.label,
        item.description,
      ]),
    );
  }, [items, searchQuery]);

  // The options as they are listed: each run of one group under its heading.
  const groupId = React.useId();
  const runs = React.useMemo(() => {
    const listed: Array<{ group?: string; items: SearchableSelectItem[] }> = [];
    const groups = new Set(
      filteredItems.map((item) => item.group).filter(Boolean),
    ).size;
    const grouped = groups > 1 || (groups === 1 && headingForOneGroup);
    if (!grouped) return [{ items: filteredItems }];
    for (const item of filteredItems) {
      const last = listed.at(-1);
      if (last && last.group === item.group) last.items.push(item);
      else listed.push({ group: item.group, items: [item] });
    }
    return listed;
  }, [filteredItems, headingForOneGroup]);

  const selectedItem = [...(pinnedItems ?? []), ...items].find(
    (item) => item.value === value,
  );

  const selectItem = (nextValue: string) => {
    onValueChange(nextValue);
    setOpen(false);
    setSearchQuery("");
  };
  const navigation = useListboxNavigation({
    open,
    onOpenChange: setOpen,
    values: [...(pinnedItems ?? []), ...filteredItems, ...(footerItems ?? [])]
      .filter((item) => !item.disabled)
      .map((item) => item.value),
    selectedValue: searchQuery ? undefined : value,
    onSelect: selectItem,
  });

  const renderOption = (item: SearchableSelectItem) => (
    <button
      key={item.value}
      {...navigation.getOptionProps(item.value)}
      role="option"
      type="button"
      disabled={item.disabled}
      aria-disabled={item.disabled}
      aria-selected={value === item.value || !!item.checked}
      onClick={() => {
        if (!item.disabled) selectItem(item.value);
      }}
      className={cn(
        "relative flex w-full cursor-default select-none items-center justify-between rounded-sm px-2 py-1.5 text-left text-sm outline-none transition-colors hover:bg-accent hover:text-accent-foreground focus:bg-accent focus:text-accent-foreground",
        value === item.value && "bg-accent/50",
        navigation.activeValue === item.value &&
          "bg-accent text-accent-foreground",
        item.disabled &&
          "cursor-not-allowed opacity-60 hover:bg-transparent hover:text-inherit",
      )}
    >
      <span className="flex min-w-0 flex-1 items-center gap-2">
        {item.icon && (
          <span className="flex shrink-0 [&_svg]:size-4" aria-hidden>
            {item.icon}
          </span>
        )}
        <span className="min-w-0 flex-1">
          {item.content ?? item.label}
          {item.description && (
            <span className="block text-xs text-muted-foreground truncate">
              {item.description}
            </span>
          )}
        </span>
      </span>
      <Check
        className={cn(
          "ml-2 h-4 w-4 shrink-0",
          value === item.value || item.checked ? "opacity-100" : "opacity-0",
        )}
      />
    </button>
  );

  const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (
      event.defaultPrevented ||
      event.nativeEvent.isComposing ||
      event.keyCode === 229 ||
      event.ctrlKey ||
      event.altKey ||
      event.metaKey
    )
      return;
    // Free-form model names remain selectable without first navigating a match.
    if (
      allowCustom &&
      event.key === "Enter" &&
      searchQuery &&
      open &&
      navigation.activeValue === null
    ) {
      event.preventDefault();
      selectItem(searchQuery);
      return;
    }
    navigation.inputProps.onKeyDown(event);
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          id={id}
          variant="outline"
          size={size}
          role="combobox"
          aria-expanded={open}
          aria-label={ariaLabel}
          aria-describedby={ariaDescribedBy}
          aria-invalid={ariaInvalid}
          data-testid={testId}
          disabled={disabled}
          onKeyDown={navigation.onTriggerKeyDown}
          className={cn(
            multiline
              ? "border-input h-auto min-h-9 w-[200px] justify-between bg-transparent py-2 font-normal shadow-xs hover:bg-transparent hover:text-foreground"
              : "border-input w-[200px] justify-between bg-transparent font-normal shadow-xs hover:bg-transparent hover:text-foreground",
            !value && "text-muted-foreground",
            className,
          )}
        >
          {/* Keyed by the selection so changing it swaps this whole element
              instead of reconciling its children in place. Selected content is
              typically an icon beside a bare label, and reconciling that pair
              inserts the new icon before the label's text node — which crashes
              React once Chrome page-translate has re-parented that text into a
              <font> wrapper (facebook/react#11538). */}
          <span
            key={selectedItem?.value ?? value ?? ""}
            className="min-w-0 flex-1 truncate text-left"
          >
            {selectedItem
              ? (selectedItem.selectedContent ??
                selectedItem.content ??
                selectedItem.label)
              : value || placeholder}
          </span>
          <ChevronDown className="ml-2 h-4 w-4 shrink-0 opacity-50" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        className={cn(
          "max-h-[var(--radix-popover-content-available-height)] w-[var(--radix-popover-trigger-width)] overflow-hidden p-0",
          contentClassName,
        )}
        align={contentAlign ?? "start"}
        side={contentSide}
        avoidCollisions={contentAvoidCollisions}
      >
        {showSearch && (
          <div className="flex items-center border-b px-3 py-2">
            {showSearchIcon && (
              <Search className="mr-2 h-4 w-4 shrink-0 opacity-50" />
            )}
            <input
              {...navigation.inputProps}
              aria-label={searchPlaceholder || "Search options"}
              placeholder={searchPlaceholder}
              value={searchQuery}
              onChange={(e) => {
                setSearchQuery(e.target.value);
                onSearchQueryChange?.(e.target.value);
              }}
              onKeyDown={handleKeyDown}
              className="flex w-full bg-transparent text-sm outline-none placeholder:text-muted-foreground"
            />
          </div>
        )}
        {hint && (
          <div className="mt-2 px-3 pb-1.5 text-xs text-muted-foreground">
            {hint}
          </div>
        )}
        <div
          {...navigation.listboxProps}
          role="listbox"
          aria-label={ariaLabel ?? placeholder}
          tabIndex={showSearch ? undefined : 0}
          className={cn(
            "max-h-[min(300px,calc(var(--radix-popover-content-available-height)-3rem))] overflow-y-auto p-1",
            listClassName,
          )}
          onWheelCapture={(event) => event.stopPropagation()}
        >
          {(pinnedItems ?? []).map(renderOption)}
          {filteredItems.length === 0 ? (
            // An empty message is none: pinned items can be the whole list.
            !emptyMessage && !(allowCustom && searchQuery) ? null : (
              <div className="px-4 py-6 text-center text-sm text-muted-foreground">
                {allowCustom && searchQuery ? (
                  <>
                    Press{" "}
                    <kbd className="px-2 py-1 text-xs bg-muted rounded">
                      Enter
                    </kbd>{" "}
                    to use &quot;{searchQuery}&quot;
                  </>
                ) : (
                  emptyMessage
                )}
              </div>
            )
          ) : (
            runs.map((run, index) =>
              run.group === undefined ? (
                run.items.map(renderOption)
              ) : (
                <div
                  key={`${run.group}:${run.items[0].value}`}
                  // oxlint-disable-next-line archestra/use-semantic-elements -- a listbox groups its options with role="group"; a fieldset holds form controls
                  role="group"
                  aria-labelledby={`${groupId}-${index}`}
                >
                  <div
                    id={`${groupId}-${index}`}
                    className="px-2 pb-1 pt-2.5 text-xs font-medium text-muted-foreground"
                  >
                    {run.group}
                  </div>
                  {run.items.map(renderOption)}
                </div>
              ),
            )
          )}
        </div>
        {footerItems && footerItems.length > 0 && (
          <div className="border-t p-1">{footerItems.map(renderOption)}</div>
        )}
      </PopoverContent>
    </Popover>
  );
}
