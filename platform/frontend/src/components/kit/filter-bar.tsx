"use client";

import {
  Check,
  ChevronLeft,
  ChevronRight,
  ListFilter,
  Search,
  X,
} from "lucide-react";
import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import { Button } from "@/components/kit/button";
import {
  Popover,
  PopoverAnchor,
  PopoverContent,
  PopoverTrigger,
} from "@/components/kit/popover";
import { useDebouncedValue } from "@/lib/hooks/use-debounced-value";
import { cn } from "@/lib/utils/tailwind";

/** One filter of a list: what it is called, what it is set to, and its options. */
export type FilterCategory = {
  id: string;
  label: string;
  /**
   * The current value in a word or two, e.g. "Passthrough keys" or
   * "Mine +2". `summarizeSelection` builds the short form for lists.
   */
  summary: string;
  /** Set to something other than its default; shown as a chip. */
  active: boolean;
  /**
   * False leaves the filter out of the menu and the chips: for filters that
   * only make sense in a context the list is not in. Defaults to true.
   */
  visible?: boolean;
  onClear: () => void;
  /**
   * The options, shown in the menu in place of the list of filters. Rendered
   * only while open; `useFilterPanel()` inside it closes the menu.
   */
  panel: ReactNode;
};

/**
 * A list's search and filters on one line: a search box, one quiet "Filter"
 * button, and a chip for every filter that is set.
 *
 * The button's menu lists each filter with its current value; picking one
 * swaps the list for that filter's options. A chip reopens its filter, and
 * its × puts the filter back to its default. Chips that do not fit wrap
 * below the row once the search box has narrowed to 160px; the search box
 * keeps its place. `trailing` sits at the end
 * of the row, for bulk actions.
 *
 * A list the server cannot search (a record's run history) leaves `search`
 * out; the Filter button then leads the row.
 */
export function FilterBar({
  search,
  categories,
  trailing,
  className,
}: {
  search?: {
    value: string;
    /** Called once typing pauses, with the whole term. */
    onChange: (value: string) => void;
    placeholder: string;
    /** The list is fetching; shown only while there is a term. */
    loading?: boolean;
  };
  categories: FilterCategory[];
  trailing?: ReactNode;
  className?: string;
}) {
  const shown = categories.filter((category) => category.visible !== false);
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<string | null>(null);
  const current = shown.find((category) => category.id === view);
  // The menu lines up under whatever opened it: the button or a chip.
  // A new object on every open: the popover takes a new anchor only when the
  // ref object it is given changes.
  const [anchor, setAnchor] = useState<{ current: HTMLElement | null }>({
    current: null,
  });
  // A menu closed with the mouse leaves focus where the mouse put it, so the
  // button does not light up with a keyboard focus ring afterwards.
  const pointerUsed = useRef(false);

  const close = () => setOpen(false);
  const openAt = (element: HTMLElement, id: string | null) => {
    setAnchor({ current: element });
    setView(id);
    setOpen(true);
  };

  return (
    <div className={cn("flex min-w-0 flex-wrap items-center gap-2", className)}>
      {search && <SearchBox {...search} />}
      <Popover
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) setView(null);
        }}
      >
        <PopoverAnchor virtualRef={anchor as { current: HTMLElement }} />
        {/* A list with nothing to filter by shows its search alone. */}
        {shown.length > 0 && (
          <PopoverTrigger asChild>
            <Button
              variant="ghost"
              type="button"
              className="font-normal text-muted-foreground"
              onPointerDown={() => {
                pointerUsed.current = true;
              }}
              onKeyDown={() => {
                pointerUsed.current = false;
              }}
              onClick={(event) => {
                event.preventDefault();
                if (open) close();
                else openAt(event.currentTarget, null);
              }}
            >
              <ListFilter />
              Filter
            </Button>
          </PopoverTrigger>
        )}
        {shown
          .filter((category) => category.active)
          .map((category) => (
            <span
              key={category.id}
              className="inline-flex h-8 max-w-full min-w-0 items-center overflow-hidden rounded-md border border-input bg-card text-sm"
            >
              <Button
                variant="ghost"
                type="button"
                onPointerDown={() => {
                  pointerUsed.current = true;
                }}
                onKeyDown={() => {
                  pointerUsed.current = false;
                }}
                onClick={(event) => openAt(event.currentTarget, category.id)}
                className="h-full min-w-0 shrink rounded-none font-normal"
              >
                <span className="shrink-0 text-muted-foreground">
                  {category.label}
                </span>
                <span className="max-w-40 min-w-0 truncate">
                  {category.summary}
                </span>
              </Button>
              <Button
                variant="ghost"
                icon
                type="button"
                aria-label={`Remove ${category.label} filter`}
                onClick={category.onClear}
                className="h-full rounded-none border-l border-input text-muted-foreground"
              >
                <X className="size-4" />
              </Button>
            </span>
          ))}
        <PopoverContent
          align="start"
          className="w-72 p-1"
          onPointerDown={() => {
            pointerUsed.current = true;
          }}
          onKeyDown={() => {
            pointerUsed.current = false;
          }}
          onPointerDownOutside={() => {
            pointerUsed.current = true;
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (!pointerUsed.current) anchor.current?.focus();
          }}
        >
          <PanelContext.Provider value={{ close }}>
            {current ? (
              <div>
                <Button
                  variant="ghost"
                  type="button"
                  onClick={() => setView(null)}
                  className="w-full justify-start font-normal text-muted-foreground"
                >
                  <ChevronLeft className="size-4" />
                  {current.label}
                </Button>
                {current.panel}
              </div>
            ) : (
              <div role="menu" aria-label="Filter by">
                {shown.map((category) => (
                  <Button
                    variant="ghost"
                    key={category.id}
                    type="button"
                    role="menuitem"
                    onClick={() => setView(category.id)}
                    className="w-full justify-start font-normal"
                  >
                    <span className="shrink-0">{category.label}</span>
                    <span className="ml-auto min-w-0 truncate text-muted-foreground">
                      {category.summary}
                    </span>
                    <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
                  </Button>
                ))}
              </div>
            )}
          </PanelContext.Provider>
        </PopoverContent>
      </Popover>
      {trailing && (
        <div className="ml-auto flex items-center gap-2">{trailing}</div>
      )}
    </div>
  );
}

/** Inside a filter's panel: closes the filter menu. */
export function useFilterPanel() {
  return useContext(PanelContext);
}

/**
 * A short summary of a multi-value filter: the first value, then how many
 * more ("Mine +2"). Empty when nothing is picked.
 */
export function summarizeSelection(labels: string[]) {
  if (labels.length === 0) return "";
  if (labels.length === 1) return labels[0];
  return `${labels[0]} +${labels.length - 1}`;
}

type FilterOption = { value: string; label: string };

/**
 * A filter that takes one value: rows with a check; picking one closes the
 * menu. An option's `description` is a grey second line ("Under 75% used"),
 * its `hint` grey text on the right, such as how many rows match.
 */
export function FilterSingleChoice({
  options,
  value,
  onChange,
}: {
  options: (FilterOption & { description?: string; hint?: string })[];
  value: string;
  onChange: (value: string) => void;
}) {
  const { close } = useFilterPanel();
  return (
    <div className="max-h-72 overflow-y-auto">
      {options.map((option) => (
        <OptionRow
          key={option.value}
          label={option.label}
          description={option.description}
          hint={option.hint}
          role="menuitemradio"
          selected={option.value === value}
          indicator="check"
          onClick={() => {
            onChange(option.value);
            close();
          }}
        />
      ))}
    </div>
  );
}

/** A filter that takes several values: rows with a checkbox; the menu stays open. */
export function FilterMultiChoice({
  options,
  values,
  onChange,
}: {
  options: FilterOption[];
  values: string[];
  /** Receives the new selection, in the options' order. */
  onChange: (values: string[]) => void;
}) {
  return (
    <div className="max-h-72 overflow-y-auto">
      {options.map((option) => {
        const on = values.includes(option.value);
        return (
          <OptionRow
            key={option.value}
            label={option.label}
            role="menuitemcheckbox"
            selected={on}
            indicator="checkbox"
            onClick={() =>
              onChange(
                options
                  .map((each) => each.value)
                  .filter((each) =>
                    each === option.value ? !on : values.includes(each),
                  ),
              )
            }
          />
        );
      })}
    </div>
  );
}

/** One row of a searchable list. */
export type FilterListOption = FilterOption & {
  /** A second line in grey, such as a person's email. */
  description?: string;
  /** Right-aligned grey text, such as how many values are picked under it. */
  hint?: string;
  /** Consecutive rows with the same group share a heading. */
  group?: string;
};

/**
 * A long set of values behind a search box: owners, teams, labels.
 *
 * Without `onSearchChange` the list filters itself by label. With it, the
 * caller searches (the term arrives once typing pauses) and passes the
 * results; `loading` shows that a search is running.
 *
 * `kind`: `multiple` toggles checkboxes and keeps the menu open, `single`
 * picks one value and closes it, `navigate` opens the row (a label key's
 * values) and shows a chevron.
 */
export function FilterSearchList({
  options,
  values = [],
  onSelect,
  kind = "multiple",
  placeholder,
  onSearchChange,
  loading = false,
  emptyText = "No matches.",
  error,
}: {
  options: FilterListOption[];
  values?: string[];
  /** Receives the row's value; the caller toggles or navigates. */
  onSelect: (value: string) => void;
  kind?: "multiple" | "single" | "navigate";
  placeholder: string;
  onSearchChange?: (term: string) => void;
  loading?: boolean;
  emptyText?: string;
  /** Shown in place of the rows when the options could not load. */
  error?: ReactNode;
}) {
  const { close } = useFilterPanel();
  const [term, setTerm] = useState("");
  const debounced = useDebouncedValue(term, 250);
  const onSearchRef = useRef(onSearchChange);
  onSearchRef.current = onSearchChange;
  useEffect(() => {
    onSearchRef.current?.(debounced);
  }, [debounced]);

  const needle = term.trim().toLowerCase();
  const rows =
    onSearchChange || !needle
      ? options
      : options.filter((option) => option.label.toLowerCase().includes(needle));
  const searching = loading || (!!onSearchChange && debounced !== term);

  return (
    <div className="flex flex-col">
      <div className="flex h-8 items-center gap-2 border-b px-2">
        <Search aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        <input
          // The list opens to search; the menu's own focus is on its frame.
          // oxlint-disable-next-line jsx-a11y/no-autofocus -- the panel is opened to search it
          autoFocus
          aria-label={placeholder}
          placeholder={placeholder}
          value={term}
          onChange={(event) => setTerm(event.target.value)}
          className="w-full min-w-0 bg-transparent text-sm outline-none placeholder:text-placeholder"
        />
      </div>
      {error ?? (
        <div className="max-h-72 overflow-y-auto pt-1">
          {rows.map((option, index) => {
            const heading =
              option.group && option.group !== rows[index - 1]?.group
                ? option.group
                : null;
            return (
              <div key={option.value}>
                {heading && (
                  <div
                    aria-hidden
                    className="px-2 pt-2 pb-1 text-xs font-medium text-muted-foreground"
                  >
                    {heading}
                  </div>
                )}
                <OptionRow
                  label={option.label}
                  description={option.description}
                  hint={option.hint}
                  role={
                    kind === "multiple"
                      ? "menuitemcheckbox"
                      : kind === "single"
                        ? "menuitemradio"
                        : "menuitem"
                  }
                  selected={values.includes(option.value)}
                  indicator={
                    kind === "multiple"
                      ? "checkbox"
                      : kind === "single"
                        ? "check"
                        : "chevron"
                  }
                  onClick={() => {
                    onSelect(option.value);
                    if (kind === "single") close();
                  }}
                />
              </div>
            );
          })}
          {rows.length === 0 && (
            <output className="block px-2 py-4 text-center text-sm text-muted-foreground">
              {searching ? "Searching…" : emptyText}
            </output>
          )}
        </div>
      )}
    </div>
  );
}

/** A back row for a panel that opens a second level, such as a label key. */
export function FilterPanelBack({
  label,
  onClick,
}: {
  label: string;
  onClick: () => void;
}) {
  return (
    <Button
      variant="ghost"
      type="button"
      onClick={onClick}
      className="w-full justify-start border-t font-normal text-muted-foreground rounded-none"
    >
      <ChevronLeft className="size-4" />
      <span className="min-w-0 truncate">{label}</span>
    </Button>
  );
}

// ===

const PanelContext = createContext<{ close: () => void }>({
  close: () => {},
});

function OptionRow({
  label,
  description,
  hint,
  role,
  selected,
  indicator,
  onClick,
}: {
  label: string;
  description?: string;
  hint?: string;
  role: "menuitem" | "menuitemradio" | "menuitemcheckbox";
  selected: boolean;
  indicator: "check" | "checkbox" | "chevron";
  onClick: () => void;
}) {
  return (
    <Button
      variant="ghost"
      type="button"
      role={role}
      aria-checked={role === "menuitem" ? undefined : selected}
      onClick={onClick}
      className={cn(
        "w-full justify-start font-normal",
        description && "h-auto py-2",
      )}
    >
      {indicator === "checkbox" && (
        <span
          aria-hidden
          className={cn(
            "flex size-4 shrink-0 items-center justify-center rounded-[4px] border border-input",
            selected && "border-selected bg-selected text-selected-foreground",
          )}
        >
          {selected && <Check className="size-3" />}
        </span>
      )}
      <span className="flex min-w-0 flex-1 flex-col text-left">
        <span className="truncate">{label}</span>
        {description && (
          <span className="truncate text-xs text-muted-foreground">
            {description}
          </span>
        )}
      </span>
      {hint && <span className="shrink-0 text-muted-foreground">{hint}</span>}
      {indicator === "check" && (
        <Check
          aria-hidden
          className={cn(
            "size-4 shrink-0",
            selected ? "opacity-100" : "opacity-0",
          )}
        />
      )}
      {indicator === "chevron" && (
        <ChevronRight
          aria-hidden
          className="size-4 shrink-0 text-muted-foreground"
        />
      )}
    </Button>
  );
}

/**
 * The search box: keeps what is typed and hands it on once typing pauses, so
 * the list is not refetched on every key. A new value from outside (filters
 * cleared, back button) replaces what is shown.
 */
function SearchBox({
  value,
  onChange,
  placeholder,
  loading = false,
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  loading?: boolean;
}) {
  const [draft, setDraft] = useState(value);
  const sent = useRef(value);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  useEffect(() => {
    if (value === sent.current) return;
    sent.current = value;
    setDraft(value);
  }, [value]);

  useEffect(() => {
    if (draft === sent.current) return;
    const timer = setTimeout(() => {
      sent.current = draft;
      onChangeRef.current(draft);
    }, 400);
    return () => clearTimeout(timer);
  }, [draft]);

  const busy = draft !== value || (loading && value !== "");

  return (
    <div className="relative max-w-64 min-w-40 shrink grow basis-40">
      <span className="pointer-events-none absolute top-1/2 left-3 block size-4 -translate-y-1/2">
        <Search
          aria-hidden
          className={cn(
            "absolute inset-0 size-4 text-muted-foreground transition-opacity",
            busy && "opacity-0",
          )}
        />
        <span
          aria-hidden
          className={cn(
            "absolute inset-0 rounded-full border-2 border-muted-foreground/25 border-t-foreground transition-opacity motion-safe:animate-spin",
            busy ? "opacity-100" : "opacity-0",
          )}
        />
      </span>
      <input
        type="search"
        aria-label={placeholder}
        aria-busy={busy}
        placeholder={placeholder}
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        className="h-8 w-full min-w-0 rounded-md border border-input bg-transparent pr-3 pl-9 text-sm transition-[color,box-shadow] outline-none placeholder:text-placeholder focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 dark:bg-input/30"
      />
    </div>
  );
}
