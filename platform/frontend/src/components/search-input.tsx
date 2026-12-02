"use client";

import { Search, X } from "lucide-react";
import {
  forwardRef,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
} from "react";
import { Button } from "@/components/ui/button";
import { useReportSearchInFlight } from "@/lib/hooks/use-is-app-loading";
import type { QueryParamsAdapter } from "@/lib/hooks/use-query-params-adapter";
import { usePathname, useRouter, useSearchParams } from "@/lib/navigation";
import { cn } from "@/lib/utils/tailwind";
import { DebouncedInput } from "./debounced-input";

type SearchInputProps = {
  placeholder?: string;
  objectNamePlural?: string;
  searchFields?: string[];
  paramName?: string;
  debounceMs?: number;
  className?: string;
  inputClassName?: string;
  onSearchChange?: (value: string) => void;
  value?: string;
  syncQueryParams?: boolean;
  paginationMode?: "offset" | "cursor";
  /** Optional logical-to-URL adapter shared by a page section. */
  queryParamsAdapter?: QueryParamsAdapter;
  /**
   * Whether the list this box filters is currently fetching.
   *
   * The box already lights up on its own for the debounce and the commit that
   * follows it; this extends the same indicator across the request the commit
   * triggers, so one continuous signal covers keystroke to results. Pass the
   * query's `isFetching` — the same flag the table gets as `isLoading`.
   *
   * Only ever consulted while the box actually holds a search term. Callers
   * pass `isFetching`, which is true for the list's first load and for every
   * background refetch as well, so taking it at face value lit the magnifier
   * on pages nobody was searching — and, worse, told `useReportSearchInFlight`
   * a search was running, which is what suppresses the sidebar toggle's
   * spinner. An ordinary page load would light this box and silence the one
   * indicator that was supposed to report it.
   */
  isLoading?: boolean;
  /** Longest term the list's API accepts; the box stops taking input there. */
  maxLength?: number;
};

export const SearchInput = forwardRef<HTMLInputElement, SearchInputProps>(
  function SearchInput(
    {
      placeholder = "Search...",
      objectNamePlural,
      searchFields,
      paramName = "search",
      debounceMs = 400,
      className,
      inputClassName,
      maxLength,
      onSearchChange,
      value,
      syncQueryParams = true,
      paginationMode = "offset",
      queryParamsAdapter,
      isLoading = false,
    }: SearchInputProps,
    ref,
  ) {
    const router = useRouter();
    const searchParams = useSearchParams();
    const pathname = usePathname();
    const [isCommitPending, setIsCommitPending] = useState(false);

    const activeSearchParams = queryParamsAdapter?.searchParams ?? searchParams;
    const searchValue = value ?? activeSearchParams.get(paramName) ?? "";
    const [liveValue, setLiveValue] = useState(searchValue);
    const [resetKey, setResetKey] = useState(0);
    useEffect(() => {
      setLiveValue(searchValue);
    }, [searchValue]);
    const showClearButton = liveValue.length > 0;
    // "Search service accounts by name or description" names the list and
    // the fields a term is matched against. When that sentence is longer than
    // the search box shows, the list's name goes (the page title already says
    // it) and the fields stay, because they are the part nothing else on the
    // page tells: "Search by name or description". The full sentence remains
    // the field's accessible name either way.
    const fullDescription =
      objectNamePlural && searchFields?.length
        ? `Search ${objectNamePlural} by ${formatSearchFields(searchFields)}`
        : undefined;
    const shortDescription =
      fullDescription === undefined
        ? undefined
        : `Search by ${formatSearchFields(searchFields ?? [])}`;
    // Longest first; the box shows the first one it has room for.
    const placeholderCandidates = useMemo(
      () =>
        fullDescription === undefined || shortDescription === undefined
          ? [placeholder]
          : [fullDescription, shortDescription, "Search..."],
      [fullDescription, shortDescription, placeholder],
    );
    const [inputElement, setInputElement] = useState<HTMLInputElement | null>(
      null,
    );
    const computedPlaceholder = useFittingText(
      inputElement,
      placeholderCandidates,
    );
    const setInputRef = useCallback(
      (element: HTMLInputElement | null) => {
        setInputElement(element);
        if (typeof ref === "function") ref(element);
        else if (ref) ref.current = element;
      },
      [ref],
    );

    // Typing was the part with no feedback at all: the debounce, the commit and
    // the request that follows it all used to pass under a static magnifier.
    // An empty box is not searching, whatever the list behind it is doing.
    const isBusy = isCommitPending || (isLoading && searchValue !== "");

    // The sidebar toggle's spinner reports that the app itself is loading. This
    // wait is already reported twice over, right where the user is looking, so
    // it sits this one out.
    useReportSearchInFlight(isBusy);

    const handleChange = useCallback(
      (value: string) => {
        onSearchChange?.(value);
        if (!syncQueryParams) return;
        if (queryParamsAdapter) {
          queryParamsAdapter.updateQueryParams(
            paginationMode === "cursor"
              ? {
                  [paramName]: value || null,
                  cursor: null,
                  page: null,
                  pageSize: null,
                }
              : { [paramName]: value || null, page: "1" },
          );
          return;
        }
        const params = new URLSearchParams(searchParams.toString());
        if (value) {
          params.set(paramName, value);
        } else {
          params.delete(paramName);
        }
        if (paginationMode === "cursor") {
          params.delete("cursor");
          params.delete("page");
          params.delete("pageSize");
        } else {
          params.set("page", "1");
        }
        const query = params.toString();
        router.push(query ? `${pathname}?${query}` : pathname, {
          scroll: false,
        });
      },
      [
        onSearchChange,
        paginationMode,
        paramName,
        pathname,
        queryParamsAdapter,
        router,
        searchParams,
        syncQueryParams,
      ],
    );

    const handleClear = useCallback(() => {
      setResetKey((current) => current + 1);
      setLiveValue("");
      setIsCommitPending(false);
      // Skip the committed empty-string no-op only if the URL/caller never had
      // a term yet (e.g. clearing while still inside the first debounce window).
      if (searchValue !== "" || value !== undefined) {
        handleChange("");
      }
      inputElement?.focus();
    }, [handleChange, inputElement, searchValue, value]);

    return (
      // `relative` and `pl-9` are structural: the magnifier is absolutely
      // positioned inside the wrapper and the input reserves room for it. They
      // are applied here rather than left to the caller's `className` /
      // `inputClassName` — a caller that overrode either without repeating them
      // detached the icon from the input entirely. Caller classes still come
      // last so sizing and colours win.
      <search
        className={cn(
          "relative block",
          className ?? "w-full sm:w-[320px] sm:max-w-[320px]",
        )}
      >
        {/* The spinner takes the magnifier's exact place rather than sitting
            beside it, so a search in flight reads as the icon changing state
            and nothing in the field moves. Both are always mounted and cross
            fade; swapping the elements instead made the icon flicker on every
            keystroke, and the box is at most one debounce away from busy. */}
        <span className="pointer-events-none absolute left-3 top-1/2 z-10 block size-4 -translate-y-1/2">
          <Search
            aria-hidden
            className={cn(
              "absolute inset-0 size-4 text-muted-foreground transition-opacity duration-150",
              isBusy && "opacity-0",
            )}
          />
          <span
            aria-hidden
            className={cn(
              "absolute inset-0 transition-opacity duration-150",
              isBusy ? "opacity-100" : "opacity-0",
            )}
          >
            <span className="absolute inset-0 rounded-full border-2 border-muted-foreground/25" />
            <span className="absolute inset-0 animate-spin rounded-full border-2 border-transparent border-t-foreground motion-reduce:animate-none" />
          </span>
        </span>
        <DebouncedInput
          ref={setInputRef}
          initialValue={searchValue}
          onChange={handleChange}
          onLiveChange={setLiveValue}
          resetKey={resetKey}
          onPendingChange={setIsCommitPending}
          // The spinner is decorative; the field carries the state itself so
          // assistive tech hears it without a live region announcing every
          // keystroke's pause.
          aria-busy={isBusy}
          autoCorrect="off"
          autoCapitalize="none"
          spellCheck={false}
          placeholder={computedPlaceholder}
          aria-label={fullDescription}
          className={cn(
            "pl-9",
            showClearButton && "pr-8",
            inputClassName ?? "w-full",
          )}
          debounceMs={debounceMs}
          maxLength={maxLength}
        />
        {showClearButton && (
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label="Clear search"
            onClick={handleClear}
            className="absolute top-1/2 right-1 -translate-y-1/2 text-muted-foreground hover:text-foreground"
          >
            <X />
          </Button>
        )}
      </search>
    );
  },
);
SearchInput.displayName = "SearchInput";

/**
 * The first of `candidates` (longest first) that fits the input's text area,
 * measured in the input's own font against its own width, so the answer holds
 * for every box size and screen width, and follows the box when it resizes.
 * When none fits, the last and shortest one is shown.
 *
 * Before the box has a size (the server render, a hidden tab, a test without
 * layout) there is nothing to measure: the longest one is shown when it is
 * short enough for the filter bar's standard box, otherwise the next one.
 */
function useFittingText(
  input: HTMLInputElement | null,
  candidates: string[],
): string {
  const [measured, setMeasured] = useState<string | null>(null);
  useLayoutEffect(() => {
    if (!input || candidates.length < 2) {
      setMeasured(null);
      return;
    }
    const measure = () => {
      const style = getComputedStyle(input);
      const room =
        input.clientWidth -
        (Number.parseFloat(style.paddingLeft) || 0) -
        (Number.parseFloat(style.paddingRight) || 0);
      const context = room > 0 ? measuringContext() : null;
      if (!context) {
        setMeasured(null);
        return;
      }
      context.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
      const fitting = candidates.find(
        (candidate) => context.measureText(candidate).width <= room,
      );
      setMeasured(fitting ?? candidates[candidates.length - 1]);
    };
    measure();
    const observer =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(measure);
    observer?.observe(input);
    // The width of a sentence changes when the web font replaces the fallback.
    void document.fonts?.ready.then(measure);
    return () => observer?.disconnect();
  }, [input, candidates]);

  if (measured !== null) return measured;
  const [longest, shorter = longest] = candidates;
  return longest.length <= UNMEASURED_PLACEHOLDER_LENGTH ? longest : shorter;
}

let measuringCanvas: HTMLCanvasElement | null = null;
function measuringContext(): CanvasRenderingContext2D | null {
  measuringCanvas ??= document.createElement("canvas");
  try {
    return measuringCanvas.getContext("2d");
  } catch {
    return null;
  }
}

/**
 * Only for a box that cannot be measured: the filter bar's box is 20rem wide
 * at most (`filterSearchClass`), which leaves about 270px of text at 14px.
 */
const UNMEASURED_PLACEHOLDER_LENGTH = 38;

function formatSearchFields(searchFields: string[]) {
  if (searchFields.length === 1) {
    return searchFields[0];
  }

  // "or", not "and": a term has to match one of the fields, not all of them.
  if (searchFields.length === 2) {
    return `${searchFields[0]} or ${searchFields[1]}`;
  }

  const allButLast = searchFields.slice(0, -1).join(", ");
  const last = searchFields.at(-1);

  return `${allButLast}, or ${last}`;
}
