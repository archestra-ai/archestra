"use client";

import * as PopoverPrimitive from "@radix-ui/react-popover";
import { cva } from "class-variance-authority";
import { Command as CommandPrimitive } from "cmdk";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  SearchIcon,
} from "lucide-react";
import * as React from "react";

import { matchesSearchTokens } from "@/lib/search-tokens";
import { cn } from "@/lib/utils/tailwind";

/** One choice in a `Select`. */
type SelectOption = {
  value: string;
  /** Plain text: shown in the list and the trigger, and searched. */
  label: string;
  /** A second line under the label, also searched. */
  description?: string;
  /** Shown before the label, in the list and the trigger. */
  icon?: React.ReactNode;
  /** A heading the option is listed under. Keep each group contiguous. */
  group?: string;
  /** Extra words that should find this option, e.g. its owner's name. */
  keywords?: string[];
  /** A short muted tag after the label, such as "Not synced". */
  badge?: string;
  disabled?: boolean;
};

/** A command listed under a `Select`'s options. */
type SelectAction = {
  label: string;
  description?: string;
  icon?: React.ReactNode;
  disabled?: boolean;
} & (
  | { onSelect: () => void; step?: undefined }
  | {
      /**
       * A second choice of its own. It takes the list's place, under its
       * title and a way back, until one is picked.
       */
      step: {
        title: string;
        options: SelectOption[];
        value: string;
        onValueChange: (value: string) => void;
      };
      onSelect?: undefined;
    }
);

type SelectBaseProps = {
  options: SelectOption[];
  placeholder?: string;
  /**
   * Show the search field. Defaults to on past `SEARCH_THRESHOLD` options, and
   * always on when the caller searches (`onSearchChange`).
   */
  searchable?: boolean;
  searchPlaceholder?: string;
  /** Shown when no option matches, or there are none. */
  emptyMessage?: string;
  /**
   * The caller searches (e.g. on the server): the query comes here and
   * `options` are shown as given, unfiltered.
   */
  onSearchChange?: (query: string) => void;
  /** Options are on their way; shown in place of the empty message. */
  loading?: boolean;
  /** Replaces the trigger's text, e.g. a summary of several values. */
  valueLabel?: React.ReactNode;
  /**
   * Single choice only: the typed search can be picked as a value that is
   * not in the list ('Use "gpt-5-mini"'), for ids the list may not know yet.
   * A value outside the options then shows as typed in the trigger.
   */
  allowCustom?: boolean;
  /**
   * One command under the options, behind a rule ("Make owner"). Picking it
   * runs `onSelect`, closes the list and leaves the value as it is. With a
   * `step` instead, it opens a second choice in the list's place ("Promote").
   */
  action?: SelectAction;
  /**
   * For a narrow trigger whose options need room (a level in a list row):
   * the list is 352px wide, lines up with the trigger's right edge, and
   * option descriptions wrap instead of being cut off.
   */
  wide?: boolean;
  onOpenChange?: (open: boolean) => void;
  disabled?: boolean;
  id?: string;
  className?: string;
  "aria-label"?: string;
  "aria-describedby"?: string;
  "aria-invalid"?: React.AriaAttributes["aria-invalid"];
  "data-testid"?: string;
};

type SelectProps = SelectBaseProps &
  (
    | {
        multiple?: false;
        value: string | null | undefined;
        onValueChange: (value: string) => void;
      }
    | {
        /** Picking toggles an option and keeps the list open. */
        multiple: true;
        value: string[];
        onValueChange: (value: string[]) => void;
      }
  );

/** Past this many options the search field turns on by itself. */
const SEARCH_THRESHOLD = 7;

/** Keeps the custom row's cmdk value apart from any option's value. */
const CUSTOM_PREFIX = "\u0000custom:";

/** The action row's cmdk value, apart from any option's value. */
const ACTION_VALUE = "\u0000action";

/** The step's way back, and its options, apart from the list's own. */
const BACK_VALUE = "\u0000back";
const STEP_PREFIX = "\u0000step:";

/**
 * The kit's one select: a 32px field that opens a list of options, with an
 * optional search field, group headings, descriptions and icons, and an
 * optional multi-value mode.
 *
 * The look is today's select trigger and command list. Focus stays in the
 * search field (read-only and visually hidden when search is off), which owns
 * the listbox through `aria-activedescendant`: arrows move, Enter picks,
 * Escape closes and returns focus to the trigger.
 */
const selectTriggerVariants = cva(
  "flex h-8 w-full min-w-0 items-center justify-between gap-2 rounded-md border border-input bg-transparent px-3 text-sm whitespace-nowrap transition-[color,box-shadow] outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-destructive/20 data-[placeholder]:text-muted-foreground dark:bg-input/30 dark:hover:bg-input/50 dark:aria-invalid:ring-destructive/40 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 [&_svg:not([class*='text-'])]:text-muted-foreground",
);

const selectOptionVariants = cva(
  "relative flex min-h-8 cursor-default items-center gap-2 rounded-sm px-2 py-1 text-sm outline-hidden select-none data-[disabled=true]:pointer-events-none data-[disabled=true]:opacity-50 data-[selected=true]:bg-accent data-[selected=true]:text-accent-foreground [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 [&_svg:not([class*='text-'])]:text-muted-foreground",
);

function Select(props: SelectProps) {
  const {
    options,
    placeholder = "Select…",
    searchable,
    searchPlaceholder = "Search…",
    emptyMessage = "No results found.",
    onSearchChange,
    loading = false,
    valueLabel,
    allowCustom = false,
    action,
    wide = false,
    onOpenChange,
    disabled,
    id,
    className,
    "aria-label": ariaLabel,
    "aria-describedby": ariaDescribedBy,
    "aria-invalid": ariaInvalid,
    "data-testid": testId,
  } = props;
  const [open, setOpenState] = React.useState(false);
  const [search, setSearch] = React.useState("");
  const listRef = React.useRef<HTMLDivElement>(null);
  const [stepOpen, setStepOpen] = React.useState(false);
  const step = stepOpen ? action?.step : undefined;
  // The highlighted option (cmdk's "value"), held here for typeahead.
  const [active, setActive] = React.useState("");
  const typeahead = React.useRef({ text: "", at: 0 });

  const selected: string[] = props.multiple
    ? props.value
    : props.value
      ? [props.value]
      : [];
  const customAllowed = allowCustom && !props.multiple;
  const showSearch =
    customAllowed ||
    (searchable ??
      (onSearchChange !== undefined || options.length > SEARCH_THRESHOLD));

  const setOpen = (next: boolean) => {
    // Open on the current choice rather than the first row.
    if (next) {
      setActive(selected[0] ?? "");
      setStepOpen(false);
    }
    setOpenState(next);
    onOpenChange?.(next);
    if (!next && search) changeSearch("");
  };
  const changeSearch = (next: string) => {
    setSearch(next);
    onSearchChange?.(next);
    // A new query is a new list: show it from the top.
    if (listRef.current) listRef.current.scrollTop = 0;
  };

  const shown =
    onSearchChange || !search
      ? options
      : options.filter((option) =>
          matchesSearchTokens(search, [
            option.label,
            option.description,
            ...(option.keywords ?? []),
          ]),
        );

  const openStep = () => {
    if (!action?.step) return;
    setActive(`${STEP_PREFIX}${action.step.value}`);
    setStepOpen(true);
  };
  const closeStep = () => {
    setActive(ACTION_VALUE);
    setStepOpen(false);
  };
  const pickAction = () => {
    if (action?.step) {
      openStep();
      return;
    }
    setOpen(false);
    action?.onSelect?.();
  };
  const pickStep = (value: string) => {
    setOpen(false);
    action?.step?.onValueChange(value);
  };

  const pick = (value: string) => {
    if (props.multiple) {
      props.onValueChange(
        props.value.includes(value)
          ? props.value.filter((v) => v !== value)
          : [...props.value, value],
      );
      return;
    }
    props.onValueChange(value);
    setOpen(false);
  };

  const selectedOptions = options.filter((option) =>
    selected.includes(option.value),
  );
  // A custom value shows as typed until the list learns it.
  const customValue =
    customAllowed && selected.length === 1 && selectedOptions.length === 0
      ? selected[0]
      : undefined;
  if (customValue !== undefined)
    selectedOptions.push({ value: customValue, label: customValue });
  const single = selectedOptions.length === 1 ? selectedOptions[0] : undefined;
  const typed = search.trim();
  const offerCustom =
    customAllowed &&
    typed !== "" &&
    !loading &&
    !options.some(
      (option) =>
        option.value === typed ||
        option.label.toLowerCase() === typed.toLowerCase(),
    );
  const empty = selected.length === 0 && valueLabel === undefined;

  return (
    <PopoverPrimitive.Root open={open} onOpenChange={setOpen}>
      <PopoverPrimitive.Trigger
        data-kit
        data-slot="select-trigger"
        id={id}
        type="button"
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={ariaLabel}
        aria-describedby={ariaDescribedBy}
        aria-invalid={ariaInvalid}
        data-testid={testId}
        data-placeholder={empty ? "" : undefined}
        disabled={disabled}
        className={cn(selectTriggerVariants(), className)}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            setOpen(true);
          }
        }}
      >
        {/* Keyed by the selection so a change swaps the element instead of
            reconciling an icon beside a bare text node, which crashes React
            once Chrome page-translate has wrapped that text
            (facebook/react#11538). */}
        <span
          key={selected.join("\u0000")}
          data-kit
          data-slot="select-value"
          className="flex min-w-0 flex-1 items-center gap-2 text-left"
        >
          {valueLabel !== undefined ? (
            valueLabel
          ) : single ? (
            <>
              {single.icon}
              <span className="truncate">{single.label}</span>
            </>
          ) : selectedOptions.length > 1 ? (
            <span className="truncate">
              {selectedOptions.map((option) => option.label).join(", ")}
            </span>
          ) : (
            <span className="truncate">{placeholder}</span>
          )}
        </span>
        <ChevronDownIcon className="size-4 opacity-50" aria-hidden />
      </PopoverPrimitive.Trigger>
      <PopoverPrimitive.Portal>
        <PopoverPrimitive.Content
          data-kit
          data-slot="select-content"
          align={wide ? "end" : "start"}
          sideOffset={4}
          className={cn(
            "z-50 max-h-(--radix-popover-content-available-height) min-w-48",
            wide
              ? "w-[min(22rem,calc(100vw-2rem))]"
              : "w-(--radix-popover-trigger-width)",
            " origin-(--radix-popover-content-transform-origin) overflow-hidden rounded-md border bg-popover text-popover-foreground shadow-md outline-hidden data-[side=bottom]:slide-in-from-top-2 data-[side=top]:slide-in-from-bottom-2 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95",
          )}
          // A modal dialog blocks wheel and touch scrolling that starts
          // outside it; this list portals out of the dialog, so keep its own.
          onWheel={(event) => event.stopPropagation()}
          onTouchMove={(event) => event.stopPropagation()}
        >
          <CommandPrimitive
            data-kit
            data-slot="select-command"
            shouldFilter={false}
            loop
            label={ariaLabel ?? placeholder}
            value={active}
            onValueChange={setActive}
            className="flex flex-col"
          >
            <div
              data-kit
              data-slot="select-search"
              className={cn(
                "flex h-9 items-center gap-2 border-b px-3",
                !showSearch && "sr-only",
              )}
            >
              <SearchIcon className="size-4 shrink-0 opacity-50" aria-hidden />
              <CommandPrimitive.Input
                value={search}
                onValueChange={changeSearch}
                readOnly={!showSearch}
                placeholder={showSearch ? searchPlaceholder : undefined}
                onKeyDown={(event) => {
                  if (step) {
                    if (event.key === "ArrowLeft") {
                      event.preventDefault();
                      closeStep();
                    } else if (event.key === " ") {
                      event.preventDefault();
                      if (active === BACK_VALUE) closeStep();
                      else pickStep(active.slice(STEP_PREFIX.length));
                    }
                    return;
                  }
                  if (active === ACTION_VALUE && event.key === "ArrowRight") {
                    event.preventDefault();
                    openStep();
                    return;
                  }
                  if (showSearch) return;
                  const next = keyWithoutSearch(
                    event,
                    shown,
                    active,
                    typeahead.current,
                  );
                  if (next === undefined) return;
                  event.preventDefault();
                  if (event.key === " ") pick(next);
                  else setActive(next);
                }}
                className="flex h-full w-full bg-transparent text-sm outline-hidden placeholder:text-placeholder"
              />
            </div>
            <CommandPrimitive.List
              ref={listRef}
              label={ariaLabel ?? placeholder}
              aria-multiselectable={props.multiple || undefined}
              className="max-h-[min(300px,calc(var(--radix-popover-content-available-height)-48px))] overflow-x-hidden overflow-y-auto p-1"
            >
              {step ? (
                <>
                  <CommandPrimitive.Item
                    data-kit
                    data-slot="select-back"
                    value={BACK_VALUE}
                    onSelect={closeStep}
                    className={cn(selectOptionVariants(), "font-medium")}
                  >
                    <ChevronLeftIcon aria-hidden />
                    <span className="min-w-0 flex-1 truncate">
                      {step.title}
                    </span>
                    <span className="sr-only">Back</span>
                  </CommandPrimitive.Item>
                  <CommandPrimitive.Separator className="-mx-1 my-1 h-px bg-border" />
                  {step.options.map((option) => (
                    <CommandPrimitive.Item
                      key={option.value}
                      data-kit
                      data-slot="select-option"
                      value={`${STEP_PREFIX}${option.value}`}
                      disabled={option.disabled}
                      onSelect={() => pickStep(option.value)}
                      className={selectOptionVariants()}
                    >
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span className="truncate">{option.label}</span>
                        {option.description && (
                          <span className="text-xs text-pretty text-muted-foreground">
                            {option.description}
                          </span>
                        )}
                      </span>
                      <CheckIcon
                        aria-hidden
                        className={cn(
                          "size-4",
                          step.value === option.value
                            ? "opacity-100"
                            : "opacity-0",
                        )}
                      />
                    </CommandPrimitive.Item>
                  ))}
                </>
              ) : loading ? (
                <CommandPrimitive.Loading className="py-6 text-center text-sm text-muted-foreground">
                  Loading…
                </CommandPrimitive.Loading>
              ) : (
                <CommandPrimitive.Empty className="py-6 text-center text-sm text-muted-foreground">
                  {emptyMessage}
                </CommandPrimitive.Empty>
              )}
              {!step && offerCustom && (
                <CommandPrimitive.Item
                  data-kit
                  data-slot="select-custom"
                  value={`${CUSTOM_PREFIX}${typed}`}
                  onSelect={() => pick(typed)}
                  className={selectOptionVariants()}
                >
                  <span className="min-w-0 flex-1 truncate">Use "{typed}"</span>
                </CommandPrimitive.Item>
              )}
              {!step &&
                !loading &&
                groupOptions(shown).map(({ heading, options: groupItems }) => (
                  <CommandPrimitive.Group
                    key={heading ?? groupItems[0]?.value}
                    heading={heading}
                    className="[&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:pt-2 [&_[cmdk-group-heading]]:pb-1 [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-muted-foreground"
                  >
                    {groupItems.map((option) => {
                      const isSelected = selected.includes(option.value);
                      return (
                        <CommandPrimitive.Item
                          key={option.value}
                          data-kit
                          data-slot="select-option"
                          value={option.value}
                          disabled={option.disabled}
                          aria-checked={props.multiple ? isSelected : undefined}
                          onSelect={() => pick(option.value)}
                          className={selectOptionVariants()}
                        >
                          {option.icon && (
                            <span className="flex shrink-0" aria-hidden>
                              {option.icon}
                            </span>
                          )}
                          <span className="flex min-w-0 flex-1 flex-col">
                            <span className="truncate">{option.label}</span>
                            {option.description && (
                              <span
                                className={cn(
                                  "text-xs text-muted-foreground",
                                  wide ? "text-pretty" : "truncate",
                                )}
                              >
                                {option.description}
                              </span>
                            )}
                          </span>
                          {option.badge && (
                            <span className="shrink-0 rounded-sm bg-secondary px-1 text-xs text-muted-foreground">
                              {option.badge}
                            </span>
                          )}
                          <CheckIcon
                            aria-hidden
                            className={cn(
                              "size-4",
                              isSelected ? "opacity-100" : "opacity-0",
                            )}
                          />
                        </CommandPrimitive.Item>
                      );
                    })}
                  </CommandPrimitive.Group>
                ))}
              {!step && action && !loading && (
                <>
                  <CommandPrimitive.Separator className="-mx-1 my-1 h-px bg-border" />
                  <CommandPrimitive.Item
                    data-kit
                    data-slot="select-action"
                    value={ACTION_VALUE}
                    disabled={action.disabled}
                    onSelect={pickAction}
                    className={selectOptionVariants()}
                  >
                    {action.icon && (
                      <span className="flex shrink-0" aria-hidden>
                        {action.icon}
                      </span>
                    )}
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate">{action.label}</span>
                      {action.description && (
                        <span
                          className={cn(
                            "text-xs text-muted-foreground",
                            wide ? "text-pretty" : "truncate",
                          )}
                        >
                          {action.description}
                        </span>
                      )}
                    </span>
                    {action.step && <ChevronRightIcon aria-hidden />}
                  </CommandPrimitive.Item>
                </>
              )}
            </CommandPrimitive.List>
          </CommandPrimitive>
        </PopoverPrimitive.Content>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  );
}

// === Internal helpers

/**
 * What a key does when there is no search field, as in a native select:
 * Space picks the highlighted option, and typing jumps to the next option
 * whose label starts with what was typed in the last half second. Returns the
 * option to pick or highlight, or undefined to leave the key alone.
 */
function keyWithoutSearch(
  event: React.KeyboardEvent<HTMLInputElement>,
  options: SelectOption[],
  active: string,
  typed: { text: string; at: number },
) {
  if (event.ctrlKey || event.altKey || event.metaKey) return undefined;
  const now = Date.now();
  const typing = now - typed.at < 500;
  if (event.key === " " && !typing) return active || undefined;
  if (event.key.length !== 1) return undefined;
  typed.text = typing ? typed.text + event.key : event.key;
  typed.at = now;
  const query = typed.text.toLowerCase();
  const enabled = options.filter((option) => !option.disabled);
  const start = enabled.findIndex((option) => option.value === active);
  // A repeated single letter cycles; a longer prefix stays on a match.
  const from = query.length === 1 ? start + 1 : Math.max(start, 0);
  const ordered = [...enabled.slice(from), ...enabled.slice(0, from)];
  return ordered.find((option) => option.label.toLowerCase().startsWith(query))
    ?.value;
}

/** Contiguous runs of options that share a group heading. */
function groupOptions(options: SelectOption[]) {
  const groups: { heading?: string; options: SelectOption[] }[] = [];
  for (const option of options) {
    const last = groups.at(-1);
    if (last && last.heading === option.group) last.options.push(option);
    else groups.push({ heading: option.group, options: [option] });
  }
  return groups;
}

export { Select, type SelectAction, type SelectOption, type SelectProps };
