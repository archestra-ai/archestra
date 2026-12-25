"use client";

import { getRoleDisplayName } from "@archestra/shared";
import { Check, ChevronDown } from "lucide-react";
import { type ReactNode, useState } from "react";
import { Button, type ButtonProps } from "@/components/ui/button";
import {
  Command,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { buildUserSelectItem } from "@/components/user-select-option";
import { useDebouncedValue } from "@/lib/hooks/use-debounced-value";
import { useImpersonationCandidatesPage } from "@/lib/impersonation.query";
import {
  useInteractionUserOptions,
  useInteractionUserReferences,
} from "@/lib/interactions/interaction.query";
import {
  useMemberOptionsPage,
  useMemberOptionsReferences,
} from "@/lib/member-options.query";

import { cn } from "@/lib/utils/tailwind";

/**
 * A lazy user picker whose search and navigation retain every candidate.
 * `source` picks the users offered: organization members (paged), users
 * with LLM logs (most active first, capped; search finds the rest), or
 * users the caller can impersonate (paged, labelled "Name · Role").
 */
export function RemoteUserSelect({
  value,
  onValueChange,
  placeholder = "Select user",
  ariaLabel,
  className,
  pinnedOption,
  searchMode = "name_or_email",
  source = "members",
  disabled,
  excludeIds,
  valuePrefix,
  icon,
  searchPlaceholder,
  size,
}: {
  /** Put before the chosen user's name on the trigger, e.g. "Owned by". */
  valuePrefix?: string;
  /** A leading icon in the trigger, such as a person for an owner chip. */
  icon?: ReactNode;
  /** The picker's search placeholder; defaults to "Search users". */
  searchPlaceholder?: string;
  value: string;
  onValueChange: (value: string) => void;
  placeholder?: string;
  ariaLabel?: string;
  className?: string;
  pinnedOption?: { value: string; label: string };
  searchMode?: "name" | "name_or_email";
  source?: UserOptionSource;
  disabled?: boolean;
  /** Users left out of the list, such as someone who cannot be chosen here. */
  excludeIds?: string[];
  /** For a trigger outside a form, such as a chip in a page header. */
  size?: ButtonProps["size"];
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [pageIndex, setPageIndex] = useState(0);
  const debouncedSearch = useDebouncedValue(search, 200);
  const pageQuery = useUserOptionPages({
    source,
    search: debouncedSearch,
    searchMode,
    enabled: open,
  });
  const selectedQuery = useUserOptionReferences({
    source,
    ids: value && value !== pinnedOption?.value ? [value] : [],
  });
  // The row just picked labels the trigger until the lookup by id returns.
  const [picked, setPicked] = useState<UserOption>();
  const selected =
    selectedQuery.data?.find((row) => row.id === value) ??
    (picked?.id === value ? picked : undefined);
  const page = Math.min(
    pageIndex,
    Math.max(0, (pageQuery.pages?.length ?? 1) - 1),
  );
  // A pinned option that names a user stands in for that user's row, so the
  // row is left out rather than listed (and checked) twice.
  const rows = (
    search === debouncedSearch ? (pageQuery.pages?.[page] ?? []) : []
  ).filter(
    (row) => row.id !== pinnedOption?.value && !excludeIds?.includes(row.id),
  );
  const hasNext =
    search === debouncedSearch &&
    (page + 1 < (pageQuery.pages?.length ?? 0) || pageQuery.hasNextPage);
  const triggerLabel =
    value === pinnedOption?.value
      ? pinnedOption.label
      : selected?.name ||
        (searchMode === "name_or_email" ? selected?.email : undefined) ||
        value ||
        placeholder;
  const select = (id: string, row?: UserOption) => {
    setPicked(row);
    onValueChange(id);
    setOpen(false);
    setSearch("");
    setPageIndex(0);
  };
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="outline"
          role="combobox"
          size={size}
          aria-label={ariaLabel ?? placeholder}
          aria-expanded={open}
          className={cn("justify-between", className)}
          disabled={disabled}
        >
          {icon}
          <span>
            {valuePrefix && value
              ? `${valuePrefix} ${triggerLabel}`
              : triggerLabel}
          </span>
          <ChevronDown />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        className="w-[var(--radix-popover-trigger-width)] min-w-[min(20rem,calc(100vw-2rem))] p-0"
        align="start"
      >
        <Command shouldFilter={false}>
          <CommandInput
            placeholder={searchPlaceholder ?? "Search users"}
            value={search}
            onValueChange={(next) => {
              setSearch(next);
              setPageIndex(0);
            }}
          />
          <CommandList>
            {pinnedOption && (
              <CommandGroup>
                <CommandItem
                  value={pinnedOption.value}
                  onSelect={() => select(pinnedOption.value)}
                >
                  <span>{pinnedOption.label}</span>
                  {value === pinnedOption.value && <Check />}
                </CommandItem>
              </CommandGroup>
            )}
            {pageQuery.isPending || search !== debouncedSearch ? (
              <p className="p-3 text-sm">
                <span>Searching…</span>
              </p>
            ) : pageQuery.isError ? (
              <Button
                type="button"
                variant="link"
                onClick={() => pageQuery.refetch()}
              >
                Retry loading users
              </Button>
            ) : (
              <CommandGroup>
                {rows.map((row) => {
                  const item = buildUserSelectItem({
                    user: { userId: row.id, name: row.name, email: row.email },
                  });
                  return (
                    <CommandItem
                      key={row.id}
                      value={row.id}
                      onSelect={() => select(row.id, row)}
                    >
                      {item.content}
                      {value === row.id && <Check />}
                    </CommandItem>
                  );
                })}
                {rows.length === 0 && (search || !pinnedOption) && (
                  <p className="p-3 text-sm">
                    <span>No matching users</span>
                  </p>
                )}
              </CommandGroup>
            )}
          </CommandList>
        </Command>
        {(page > 0 || hasNext) && (
          <nav
            aria-label="User pages"
            className="flex items-center justify-between border-t p-2"
          >
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={page === 0}
              onClick={() => setPageIndex(page - 1)}
            >
              Previous users
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={
                !hasNext ||
                pageQuery.isFetchingNextPage ||
                search !== debouncedSearch
              }
              onClick={async () => {
                setPageIndex(page + 1);
                if (page + 1 >= (pageQuery.pages?.length ?? 0))
                  await pageQuery.fetchNextPage();
              }}
            >
              Next users
            </Button>
          </nav>
        )}
        {selectedQuery.isError && (
          <Button
            type="button"
            variant="link"
            onClick={() => selectedQuery.refetch()}
          >
            Retry selected user
          </Button>
        )}
      </PopoverContent>
    </Popover>
  );
}

// =============================================================================
// Internal helpers
// =============================================================================

type UserOptionSource = "members" | "logs" | "impersonable";
type UserOption = { id: string; name: string; email?: string };

/** One shape for both sources, so the picker renders them the same way. */
function useUserOptionPages({
  source,
  search,
  searchMode,
  enabled,
}: {
  source: UserOptionSource;
  search: string;
  searchMode: "name" | "name_or_email";
  enabled: boolean;
}) {
  const members = useMemberOptionsPage({
    search,
    searchMode,
    enabled: enabled && source === "members",
  });
  const logUsers = useInteractionUserOptions({
    search,
    enabled: enabled && source === "logs",
  });
  const impersonable = useImpersonationCandidatesPage({
    search,
    enabled: enabled && source === "impersonable",
  });
  if (source === "impersonable") {
    return {
      pages: impersonable.data?.pages.map((row): UserOption[] =>
        row.data.map((candidate) => ({
          id: candidate.id,
          name: candidate.role
            ? `${candidate.name} · ${getRoleDisplayName(candidate.role)}`
            : candidate.name,
          email: candidate.email,
        })),
      ),
      hasNextPage: impersonable.hasNextPage,
      isFetchingNextPage: impersonable.isFetchingNextPage,
      fetchNextPage: impersonable.fetchNextPage,
      isPending: impersonable.isPending,
      isError: impersonable.isError,
      refetch: impersonable.refetch,
    };
  }
  if (source === "logs") {
    const rows: UserOption[] | undefined = logUsers.data;
    return {
      pages: rows ? [rows] : undefined,
      hasNextPage: false,
      isFetchingNextPage: false,
      fetchNextPage: async () => {},
      isPending: logUsers.isPending,
      isError: logUsers.isError,
      refetch: logUsers.refetch,
    };
  }
  return {
    pages: members.data?.pages.map((row): UserOption[] => row.data),
    hasNextPage: members.hasNextPage,
    isFetchingNextPage: members.isFetchingNextPage,
    fetchNextPage: members.fetchNextPage,
    isPending: members.isPending,
    isError: members.isError,
    refetch: members.refetch,
  };
}

function useUserOptionReferences({
  source,
  ids,
}: {
  source: UserOptionSource;
  ids: string[];
}): {
  data: UserOption[] | undefined;
  isError: boolean;
  refetch: () => unknown;
} {
  const members = useMemberOptionsReferences({
    ids: source === "members" ? ids : [],
  });
  const logUsers = useInteractionUserReferences({
    ids: source === "logs" ? ids : [],
  });
  // Impersonation has no lookup by id; the picked row labels the trigger.
  if (source === "impersonable") return NO_REFERENCES;
  return source === "logs" ? logUsers : members;
}

const NO_REFERENCES = {
  data: undefined,
  isError: false,
  refetch: () => undefined,
};
