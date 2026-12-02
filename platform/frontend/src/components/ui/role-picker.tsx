// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
"use client";

import {
  Check,
  ChevronDown,
  Lock,
  Search,
  SlidersHorizontal,
  UserCheck,
  UserCog,
  X,
} from "lucide-react";
import {
  type KeyboardEvent,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { DialogContentContext } from "@/components/ui/dialog-content-context";
import { Input } from "@/components/ui/input";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { UnstyledButton } from "@/components/ui/unstyled-button";
import {
  type RoleGroup,
  type RoleOption,
  type RolePickerProps,
  type RolePickerState,
  roleKindLabels,
  useRolePicker,
} from "@/components/ui/use-role-picker";
import { useIsMobile } from "@/lib/hooks/use-mobile";
import { cn } from "@/lib/utils/tailwind";

type SectionId = "preset" | "custom" | "granular";

const DEFAULT_OPEN_SECTIONS: Record<SectionId, boolean> = {
  preset: true,
  custom: false,
  granular: false,
};

/**
 * Single-column role selector with collapsible sections.
 *
 * Opens onto a unified single-column list with Preset roles expanded by default
 * (showing plain-English summaries and 1-click "Only" switching) and Custom
 * roles and Granular permissions collapsed below it. Any section can be
 * collapsed or expanded inline, and typing in the search field flattens all
 * matching roles and permissions into one instant list.
 */
export function RolePicker(props: RolePickerProps) {
  const {
    maxBadgeDisplay = 3,
    placeholder = "Select roles",
    id,
    ariaLabel = "Roles",
    className,
    "data-testid": testId,
    "aria-describedby": ariaDescribedBy,
    "aria-invalid": ariaInvalid,
  } = props;
  const picker = useRolePicker(props);
  const { disabled, groups, selected } = picker;
  const compact = useIsMobile();

  const withinDialog = useContext(DialogContentContext);
  const [open, setOpen] = useState(false);
  const [side, setSide] = useState<"top" | "bottom">("bottom");
  const [query, setQuery] = useState("");
  const [openSections, setOpenSections] = useState<Record<SectionId, boolean>>(
    DEFAULT_OPEN_SECTIONS,
  );
  const [openAreaId, setOpenAreaId] = useState<string | null>(null);
  const [expandedRole, setExpandedRole] = useState<string | null>(null);

  const triggerRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listScrollRef = useRef<HTMLDivElement>(null);

  const customGroup = groups.find((group) => group.kind === "custom");
  const trimmed = query.trim();
  const results = trimmed ? picker.search(trimmed) : [];

  useLayoutEffect(() => {
    if (listScrollRef.current) {
      listScrollRef.current.scrollTop = 0;
    }
  }, [trimmed]);

  const presetSelectedCount = picker.presets.filter((option) =>
    picker.isSelected(option.value),
  ).length;
  const customSelectedCount = customGroup
    ? picker.groupState(customGroup).selectedCount
    : 0;
  const granularSelectedCount = picker.granularGroups.reduce(
    (sum, group) => sum + picker.groupState(group).selectedCount,
    0,
  );

  const handleOpenChange = (next: boolean) => {
    if (disabled) return;
    setOpen(next);
    if (next) {
      setSide(
        withinDialog
          ? sideClearOfDialogFooter(triggerRef.current, compact)
          : "bottom",
      );
      setQuery("");
      setOpenSections(DEFAULT_OPEN_SECTIONS);
      setExpandedRole(null);
      const firstGranular = selected
        .map((role) => picker.optionsByValue.get(role))
        .find((option) => option?.kind === "granular");
      setOpenAreaId(firstGranular?.groupId ?? null);
    }
  };

  // Escape closes the dropdown without closing any surrounding Dialog.
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      setOpen(false);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open]);

  const setSectionOpen = (
    section: SectionId,
    nextOpen: boolean,
    headerEl?: HTMLElement | null,
  ) => {
    setOpenSections((current) => {
      if (current[section] === nextOpen) return current;
      if (nextOpen && headerEl) {
        requestAnimationFrame(() => {
          const scroller = listScrollRef.current;
          if (!scroller) return;
          const headerRect = headerEl.getBoundingClientRect();
          const scrollerRect = scroller.getBoundingClientRect();
          const relativeTop = headerRect.top - scrollerRect.top;
          if (relativeTop > scroller.clientHeight * 0.45) {
            const prefersReduced =
              typeof window !== "undefined" &&
              window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
            scroller.scrollBy?.({
              top: relativeTop - 12,
              behavior: prefersReduced ? "auto" : "smooth",
            });
          }
        });
      }
      return { ...current, [section]: nextOpen };
    });
  };

  const onInputKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    const root = rootRef.current;
    if (!root || event.key !== "ArrowDown") return;
    event.preventDefault();
    focusFirst(root);
  };

  const onNavKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!(event.target instanceof HTMLElement)) return;
    const target = event.target;
    const nav = target.dataset.nav;
    if (!nav) return;
    const root = rootRef.current;

    if (nav === "details") {
      if (!event.key.startsWith("Arrow") || event.key === "ArrowRight") return;
      event.preventDefault();
      const row = roleRow(root, target.dataset.role);
      row?.focus();
      if (row && event.key !== "ArrowLeft") {
        moveFocus({
          root,
          from: row,
          delta: event.key === "ArrowDown" ? 1 : -1,
        });
      }
      return;
    }

    const section = target.dataset.section as SectionId | undefined;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const moved = moveFocus({
        root,
        from: target,
        delta: event.key === "ArrowDown" ? 1 : -1,
      });
      if (!moved && event.key === "ArrowUp") inputRef.current?.focus();
    } else if (event.key === "ArrowRight" && section) {
      if (!openSections[section]) {
        event.preventDefault();
        setSectionOpen(section, true, target);
      }
    } else if (event.key === "ArrowLeft" && section) {
      if (openSections[section]) {
        event.preventDefault();
        setSectionOpen(section, false);
      }
    } else if (event.key === "ArrowRight" && target.dataset.area) {
      event.preventDefault();
      setOpenAreaId(target.dataset.area);
    } else if (
      event.key === "ArrowLeft" &&
      target.dataset.area &&
      openAreaId === target.dataset.area
    ) {
      event.preventDefault();
      setOpenAreaId(null);
    } else if (event.key === "ArrowRight" && target.dataset.role) {
      event.preventDefault();
      setExpandedRole(target.dataset.role);
    } else if (
      event.key === "ArrowLeft" &&
      target.dataset.role &&
      expandedRole === target.dataset.role
    ) {
      event.preventDefault();
      setExpandedRole(null);
    } else if (event.key === " " && target.dataset.area) {
      const group = groups.find((entry) => entry.id === target.dataset.area);
      if (group?.kind !== "granular") return;
      event.preventDefault();
      picker.toggleGroup(group);
    }
  };

  const handleSelectOnly = (option: RoleOption) => {
    if (picker.isLocked(option)) return;
    picker.selectOnly(option);
    setOpen(false);
  };

  const stopScrollChaining = {
    onWheelCapture: (event: { stopPropagation: () => void }) =>
      event.stopPropagation(),
    onTouchMoveCapture: (event: { stopPropagation: () => void }) =>
      event.stopPropagation(),
  };

  const { maxListRem, chromeRem } = compact ? COMPACT_MENU : WIDE_MENU;
  const listStyle = {
    maxHeight: `min(${maxListRem}rem, calc(var(--radix-popover-content-available-height) - ${chromeRem}rem))`,
  };

  const renderRole = (
    option: RoleOption,
    options: { showDescription?: boolean; showGroup?: boolean } = {},
  ) => (
    <RoleRow
      key={option.value}
      option={option}
      picker={picker}
      compact={compact}
      showDescription={options.showDescription ?? false}
      showGroup={options.showGroup ?? false}
      expanded={expandedRole === option.value}
      onSelect={() => picker.toggle(option)}
      onSelectOnly={() => handleSelectOnly(option)}
      onToggleExpanded={() =>
        setExpandedRole((current) =>
          current === option.value ? null : option.value,
        )
      }
    />
  );

  const renderGranularArea = (group: RoleGroup) => {
    const state = picker.groupState(group);
    const isAreaOpen = openAreaId === group.id;
    return (
      <div key={group.id} className="rounded-md">
        <div
          className={cn(
            "flex items-center rounded-md pl-2.5 transition-colors hover:bg-accent/60 has-[>[data-nav=item]:focus-visible]:bg-accent has-[>[data-nav=item]:focus-visible]:ring-1 has-[>[data-nav=item]:focus-visible]:ring-ring/50",
            compact ? "min-h-10" : "min-h-8",
            isAreaOpen && "bg-accent/40",
          )}
        >
          <Checkbox
            aria-label={`Select all ${group.name} roles`}
            checked={state.checked}
            disabled={disabled || state.disabled}
            onCheckedChange={() => picker.toggleGroup(group)}
            className="relative after:absolute after:-inset-1.5"
          />
          <UnstyledButton
            data-nav="item"
            data-area={group.id}
            aria-expanded={isAreaOpen}
            onClick={() =>
              setOpenAreaId((current) =>
                current === group.id ? null : group.id,
              )
            }
            className="flex min-w-0 flex-1 cursor-pointer select-none items-center gap-2 self-stretch rounded-md pr-2.5 pl-2.5 text-left text-sm outline-none"
          >
            <span
              className={cn(
                "min-w-0 flex-1 truncate",
                (state.selectedCount > 0 || isAreaOpen) && "font-medium",
              )}
            >
              {group.name}
            </span>
            {state.selectedCount > 0 ? (
              <span className="shrink-0 rounded-full bg-primary/15 px-1.5 text-[11px] leading-4 font-medium text-primary tabular-nums">
                {state.selectedCount}
                <span className="sr-only"> selected</span>
              </span>
            ) : (
              <span className="shrink-0 text-[11px] text-muted-foreground/75 tabular-nums">
                {state.total}
              </span>
            )}
            <ChevronDown
              aria-hidden
              className={cn(
                "size-3.5 shrink-0 text-muted-foreground/60 motion-safe:transition-transform motion-safe:duration-150",
                isAreaOpen ? "rotate-0 text-foreground" : "-rotate-90",
              )}
            />
          </UnstyledButton>
        </div>
        {isAreaOpen ? (
          <div className="mt-0.5 mb-1 ml-3.5 space-y-0.5 border-l border-border/55 pl-1.5">
            {group.options.map((option) => renderRole(option))}
          </div>
        ) : null}
      </div>
    );
  };

  const canClearCustom =
    !!customGroup &&
    customSelectedCount > 0 &&
    selected.length - customSelectedCount >= picker.minSelected;

  const rootList = (
    <div
      key="root-list"
      ref={listScrollRef}
      style={listStyle}
      className="scrollbar-thin space-y-0.5 overflow-y-auto overscroll-contain p-1.5"
      {...stopScrollChaining}
    >
      <div>
        <SectionHeader
          section="preset"
          icon={UserCheck}
          label={roleKindLabels.preset}
          expanded={openSections.preset}
          selectedCount={presetSelectedCount}
          showSelectedWhenExpanded={false}
          defaultSummary={String(picker.presets.length)}
          compact={compact}
          onToggle={(el) => setSectionOpen("preset", !openSections.preset, el)}
        />
        {openSections.preset ? (
          <div className="mt-0.5 mb-1 ml-[1.125rem] space-y-0.5 border-l border-border/55 pl-1.5">
            {picker.presets.map((option) =>
              renderRole(option, { showDescription: true }),
            )}
            {picker.presets.length === 0 && picker.isPending ? (
              <p className="px-2.5 py-2 text-xs text-muted-foreground">
                Loading roles…
              </p>
            ) : null}
          </div>
        ) : null}
      </div>

      {customGroup ? (
        <div>
          <SectionHeader
            section="custom"
            icon={UserCog}
            label={customGroup.name}
            expanded={openSections.custom}
            selectedCount={customSelectedCount}
            defaultSummary={String(customGroup.options.length)}
            compact={compact}
            onClear={
              canClearCustom ? () => picker.clearGroup(customGroup) : undefined
            }
            onToggle={(el) =>
              setSectionOpen("custom", !openSections.custom, el)
            }
          />
          {openSections.custom ? (
            <div className="mt-0.5 mb-1 ml-[1.125rem] space-y-0.5 border-l border-border/55 pl-1.5">
              {customGroup.options.map((option) =>
                renderRole(option, {
                  showDescription: Boolean(option.description),
                }),
              )}
            </div>
          ) : null}
        </div>
      ) : null}

      {picker.granularGroups.length > 0 ? (
        <div>
          <SectionHeader
            section="granular"
            icon={SlidersHorizontal}
            label={roleKindLabels.granular}
            expanded={openSections.granular}
            selectedCount={granularSelectedCount}
            defaultSummary={`${picker.granularGroups.length} areas`}
            compact={compact}
            onToggle={(el) =>
              setSectionOpen("granular", !openSections.granular, el)
            }
          />
          {openSections.granular ? (
            <div className="mt-0.5 mb-1 ml-[1.125rem] space-y-0.5 border-l border-border/55 pl-1.5">
              {picker.granularGroups.map(renderGranularArea)}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );

  const searchList = (
    <div
      key="search-list"
      ref={listScrollRef}
      style={listStyle}
      className="scrollbar-thin space-y-0.5 overflow-y-auto overscroll-contain p-1.5"
      {...stopScrollChaining}
    >
      {results.length === 0 ? (
        <div className="flex flex-col items-center justify-center gap-1.5 px-6 py-8 text-center">
          <p className="max-w-full truncate text-sm font-medium">
            No roles match “{trimmed}”
          </p>
          <p className="text-xs text-muted-foreground">
            Try a role name or a permission such as{" "}
            <span className="rounded bg-muted px-1 py-0.5 font-mono text-[11px] text-foreground/85">
              agent:read
            </span>
            .
          </p>
          <Button
            variant="outline"
            size={compact ? "lg" : "xs"}
            className="mt-1.5"
            onClick={() => {
              setQuery("");
              inputRef.current?.focus();
            }}
          >
            Clear search
          </Button>
        </div>
      ) : (
        results.map(({ option }) =>
          renderRole(option, {
            showDescription: Boolean(option.description),
            showGroup: true,
          }),
        )
      )}
    </div>
  );

  const singleLine = /(^|\s)flex-nowrap(\s|$)/.test(className ?? "");
  const visible = selected.slice(0, maxBadgeDisplay);
  const hiddenCount = selected.length - visible.length;

  return (
    <Popover open={!disabled && open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <div
          ref={triggerRef}
          role="combobox"
          id={id}
          aria-label={ariaLabel}
          aria-describedby={ariaDescribedBy}
          aria-invalid={ariaInvalid}
          aria-expanded={open}
          aria-haspopup="dialog"
          aria-disabled={disabled}
          data-testid={testId}
          tabIndex={disabled ? -1 : 0}
          onKeyDown={(event) => {
            if (event.target !== event.currentTarget) return;
            if (
              event.key === "Enter" ||
              event.key === " " ||
              event.key === "ArrowDown"
            ) {
              event.preventDefault();
              handleOpenChange(!open);
            }
          }}
          className={cn(
            "flex h-auto min-h-9 w-full min-w-0 cursor-pointer items-center justify-between gap-2 rounded-md border border-input bg-background px-3 py-1.5 text-sm shadow-xs outline-none transition-[color,box-shadow,border-color] hover:border-ring/40 focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 aria-invalid:border-destructive dark:bg-input/30",
            open && "border-ring ring-2 ring-ring/25",
            disabled && "cursor-not-allowed opacity-50",
            className,
            singleLine && "h-9 overflow-hidden py-1",
          )}
        >
          <div
            className={cn(
              "flex min-w-0 flex-1 items-center gap-1.5",
              singleLine ? "flex-nowrap overflow-hidden" : "flex-wrap",
            )}
          >
            {selected.length === 0 ? (
              <span key="empty" className="truncate text-muted-foreground">
                {picker.isPending ? "Loading roles…" : placeholder}
              </span>
            ) : selected.length === 1 && picker.minSelected >= 1 ? (
              <span
                key="single"
                className="truncate font-normal text-foreground"
              >
                {picker.labelFor(selected[0])}
              </span>
            ) : (
              <>
                {visible.map((role) => {
                  const label = picker.labelFor(role);
                  const locked = disabled || picker.isLastRequired(role);
                  return (
                    <Badge
                      key={role}
                      variant="secondary"
                      className="max-w-full min-w-0 shrink gap-1 overflow-hidden rounded-md py-0.5 pr-1.5 pl-2 font-medium"
                    >
                      <span className="min-w-0 truncate">{label}</span>
                      {locked ? null : (
                        <UnstyledButton
                          aria-label={`Remove ${label}`}
                          className="relative -mr-0.5 shrink-0 rounded-sm p-0.5 text-muted-foreground/75 outline-none transition-colors after:absolute after:-inset-1.5 hover:bg-foreground/10 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                          onPointerDown={(event) => event.stopPropagation()}
                          onClick={(event) => {
                            event.preventDefault();
                            event.stopPropagation();
                            picker.remove(role);
                          }}
                        >
                          <X aria-hidden className="size-3" />
                        </UnstyledButton>
                      )}
                    </Badge>
                  );
                })}
                {hiddenCount > 0 ? (
                  <Badge variant="outline" className="shrink-0 tabular-nums">
                    +{hiddenCount}
                  </Badge>
                ) : null}
              </>
            )}
          </div>
          <ChevronDown
            aria-hidden
            className={cn(
              "size-4 shrink-0 text-muted-foreground transition-transform duration-150",
              open && "rotate-180",
            )}
          />
        </div>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        side={side}
        sideOffset={6}
        collisionPadding={COLLISION_PADDING}
        aria-label={ariaLabel}
        className="flex w-[max(var(--radix-popover-trigger-width),min(24rem,calc(100vw-2rem)))] max-w-[calc(100vw-2rem)] flex-col overflow-hidden rounded-lg border-border/80 p-0 shadow-lg"
        onOpenAutoFocus={(event) => {
          if (compact) event.preventDefault();
        }}
        onKeyDown={onNavKeyDown}
      >
        <div ref={rootRef} className="flex min-h-0 flex-col">
          <div className="flex shrink-0 items-center gap-2 border-b border-border/70 px-3">
            <Search
              aria-hidden
              className="size-4 shrink-0 text-muted-foreground/70"
            />
            <Input
              ref={inputRef}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={onInputKeyDown}
              placeholder="Search roles or permissions…"
              aria-label="Search roles"
              className={cn(
                "rounded-none border-0 bg-transparent px-0 shadow-none placeholder:text-muted-foreground/70 focus-visible:ring-0 dark:bg-transparent",
                compact ? "h-11" : "h-9 md:text-sm",
              )}
            />
            {query ? (
              <Button
                variant="ghost"
                size={compact ? "icon-lg" : "icon-xs"}
                aria-label="Clear search"
                onClick={() => {
                  setQuery("");
                  inputRef.current?.focus();
                }}
              >
                <X aria-hidden />
              </Button>
            ) : picker.canClear ? (
              <UnstyledButton
                onClick={picker.clear}
                className="shrink-0 rounded-sm text-xs font-medium text-muted-foreground underline-offset-2 outline-none hover:text-foreground hover:underline focus-visible:ring-1 focus-visible:ring-ring"
              >
                <span>Clear</span>
              </UnstyledButton>
            ) : null}
          </div>
          {trimmed ? searchList : rootList}
        </div>
      </PopoverContent>
    </Popover>
  );
}

// ============================================================================
// Internal helpers
// ============================================================================

/**
 * Maximum height budget (~25.75rem desktop) used when deciding whether a dialog
 * field has room below it before reaching the dialog footer.
 */
const WIDE_MENU = { maxListRem: 22.5, chromeRem: 3.25 };
const COMPACT_MENU = { maxListRem: 21, chromeRem: 4 };
const COLLISION_PADDING = 16;

function sideClearOfDialogFooter(
  trigger: HTMLElement | null,
  compact: boolean,
): "top" | "bottom" {
  const footer = trigger
    ?.closest('[role="dialog"]')
    ?.querySelector('[data-slot="dialog-footer"]');
  if (!trigger || !footer) return "bottom";
  const rem = Number.parseFloat(
    getComputedStyle(document.documentElement).fontSize,
  );
  const { maxListRem, chromeRem } = compact ? COMPACT_MENU : WIDE_MENU;
  const menuHeight = (maxListRem + chromeRem) * (rem || 16);
  const field = trigger.getBoundingClientRect();
  const below = footer.getBoundingClientRect().top - field.bottom;
  const above = field.top - COLLISION_PADDING;
  return below < menuHeight &&
    (above >= menuHeight || (compact && above > below))
    ? "top"
    : "bottom";
}

function SectionHeader({
  section,
  icon: Icon,
  label,
  expanded,
  selectedCount,
  showSelectedWhenExpanded = true,
  defaultSummary,
  compact,
  onClear,
  onToggle,
}: {
  section: SectionId;
  icon: typeof UserCheck;
  label: string;
  expanded: boolean;
  selectedCount: number;
  showSelectedWhenExpanded?: boolean;
  defaultSummary: string;
  compact: boolean;
  onClear?: () => void;
  onToggle: (headerEl: HTMLElement) => void;
}) {
  const showSelectedBadge =
    selectedCount > 0 && (showSelectedWhenExpanded || !expanded);
  return (
    <div
      className={cn(
        "flex items-center rounded-md transition-colors hover:bg-accent/60 has-[>[data-nav=item]:focus-visible]:bg-accent has-[>[data-nav=item]:focus-visible]:ring-1 has-[>[data-nav=item]:focus-visible]:ring-ring/50",
        compact ? "min-h-10" : "min-h-8",
      )}
    >
      <UnstyledButton
        data-nav="item"
        data-section={section}
        aria-expanded={expanded}
        onClick={(event) => onToggle(event.currentTarget)}
        className={cn(
          "flex min-w-0 flex-1 cursor-pointer select-none items-center gap-2.5 self-stretch rounded-md pl-2.5 text-left text-sm outline-none",
          onClear ? "pr-1.5" : "pr-2.5",
        )}
      >
        <Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate font-medium text-foreground/90">
          {label}
        </span>
        {showSelectedBadge ? (
          <span className="shrink-0 rounded-full bg-primary/15 px-1.5 text-[11px] leading-4 font-medium text-primary tabular-nums">
            {selectedCount} selected
          </span>
        ) : (
          <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
            {defaultSummary}
          </span>
        )}
        <ChevronDown
          aria-hidden
          className={cn(
            "size-4 shrink-0 text-muted-foreground/60 motion-safe:transition-transform motion-safe:duration-150",
            expanded ? "rotate-0 text-muted-foreground" : "-rotate-90",
          )}
        />
      </UnstyledButton>
      {onClear ? (
        <UnstyledButton
          onClick={onClear}
          aria-label={`Clear ${label.toLowerCase()}`}
          className="mr-2.5 shrink-0 rounded-sm text-[11px] font-medium text-muted-foreground underline-offset-2 outline-none hover:text-foreground hover:underline focus-visible:ring-1 focus-visible:ring-ring"
        >
          <span>Clear</span>
        </UnstyledButton>
      ) : null}
    </div>
  );
}

function RoleRow({
  option,
  picker,
  compact,
  showDescription,
  showGroup,
  expanded,
  onSelect,
  onSelectOnly,
  onToggleExpanded,
}: {
  option: RoleOption;
  picker: RolePickerState;
  compact: boolean;
  showDescription: boolean;
  showGroup: boolean;
  expanded: boolean;
  onSelect: () => void;
  onSelectOnly: () => void;
  onToggleExpanded: () => void;
}) {
  const rowRef = useRef<HTMLDivElement>(null);
  const descRef = useRef<HTMLSpanElement>(null);
  const [isDescriptionClamped, setIsDescriptionClamped] = useState(false);

  useEffect(() => {
    if (expanded) rowRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [expanded]);

  useLayoutEffect(() => {
    if (expanded || !showDescription || !option.description) return;
    const el = descRef.current;
    if (!el) return;
    const measure = () => {
      setIsDescriptionClamped(el.scrollHeight > el.clientHeight + 1);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [expanded, showDescription, option.description]);

  const checked = picker.isSelected(option.value);
  const locked = picker.isLocked(option);
  const lastRequired = picker.isLastRequired(option.value);
  const blocked = picker.disabled || locked || lastRequired;
  const canSelectOnly =
    !picker.disabled &&
    !locked &&
    (!checked || picker.selected.length > 1) &&
    picker.selected.length > 0;
  const groupLabel =
    option.kind === "granular" ? option.groupName : roleKindLabels[option.kind];
  const actionsAlwaysVisible = expanded || isDescriptionClamped;

  return (
    <div
      ref={rowRef}
      className={cn(
        "group/row rounded-md transition-colors hover:bg-accent/60 has-[>[data-nav=item]:focus-visible]:bg-accent has-[>[data-nav=item]:focus-visible]:ring-1 has-[>[data-nav=item]:focus-visible]:ring-ring/50",
        expanded && "bg-accent/35",
      )}
    >
      <div
        className={cn(
          "relative flex items-start",
          compact ? "min-h-10" : showDescription ? "min-h-11" : "min-h-8",
        )}
      >
        <UnstyledButton
          role="checkbox"
          aria-checked={checked}
          aria-disabled={blocked}
          data-nav="item"
          data-role={option.value}
          onClick={onSelect}
          className={cn(
            "flex min-w-0 flex-1 select-none items-start gap-2.5 self-stretch rounded-md py-1.5 pr-2.5 pl-2.5 text-left text-sm outline-none",
            blocked ? "cursor-not-allowed" : "cursor-pointer",
          )}
        >
          <span className="mt-0.5 flex shrink-0 items-center">
            {locked ? (
              <Lock
                aria-hidden
                className="size-4 p-px text-muted-foreground/70"
              />
            ) : (
              <span
                aria-hidden
                className={cn(
                  "flex size-4 items-center justify-center rounded-[4px] border border-input shadow-2xs transition-colors dark:bg-input/30",
                  checked &&
                    "border-primary bg-primary text-primary-foreground dark:bg-primary",
                  lastRequired && "opacity-65",
                )}
              >
                {checked ? <Check className="size-3.5" /> : null}
              </span>
            )}
          </span>
          <span className="min-w-0 flex-1">
            <span
              className={cn(
                "flex items-center justify-between gap-2",
                actionsAlwaysVisible
                  ? canSelectOnly
                    ? compact
                      ? "pr-[4.75rem]"
                      : "pr-16"
                    : compact
                      ? "pr-9"
                      : "pr-7"
                  : canSelectOnly
                    ? compact
                      ? "group-hover/row:pr-[4.75rem] group-focus-within/row:pr-[4.75rem] [@media(hover:none)]:pr-[4.75rem]"
                      : "group-hover/row:pr-16 group-focus-within/row:pr-16 [@media(hover:none)]:pr-16"
                    : compact
                      ? "group-hover/row:pr-9 group-focus-within/row:pr-9 [@media(hover:none)]:pr-9"
                      : "group-hover/row:pr-7 group-focus-within/row:pr-7 [@media(hover:none)]:pr-7",
              )}
            >
              <span
                className={cn(
                  expanded ? "min-w-0 break-words" : "min-w-0 truncate",
                  checked && "font-medium text-foreground",
                  locked && "text-muted-foreground",
                )}
              >
                {option.label}
              </span>
              {lastRequired ? (
                <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] leading-3.5 font-medium text-muted-foreground">
                  Required
                </span>
              ) : showGroup ? (
                <span className="shrink-0 rounded bg-muted/80 px-1.5 py-0.5 text-[10px] leading-3.5 text-muted-foreground">
                  {groupLabel}
                </span>
              ) : null}
            </span>
            {showDescription && option.description ? (
              <span
                ref={descRef}
                className={cn(
                  "mt-0.5 text-xs leading-4 text-muted-foreground",
                  expanded
                    ? "block break-words whitespace-normal"
                    : "line-clamp-2 break-words",
                )}
              >
                {option.description}
              </span>
            ) : null}
          </span>
        </UnstyledButton>
        <div
          className={cn(
            "absolute top-1 right-1.5 flex items-center gap-1",
            actionsAlwaysVisible
              ? "opacity-100"
              : "opacity-100 group-hover/row:pointer-events-auto group-hover/row:opacity-100 group-focus-within/row:pointer-events-auto group-focus-within/row:opacity-100 [@media(hover:hover)]:pointer-events-none [@media(hover:hover)]:opacity-0",
          )}
        >
          {canSelectOnly ? (
            <UnstyledButton
              aria-label={`Select only ${option.label}`}
              onClick={onSelectOnly}
              className="rounded border border-border/70 bg-background/90 px-1.5 py-0.5 text-[11px] leading-3.5 font-medium text-muted-foreground shadow-2xs outline-none transition-colors hover:border-border hover:bg-background hover:text-foreground focus-visible:border-ring focus-visible:text-foreground focus-visible:ring-1 focus-visible:ring-ring/60"
            >
              Only
            </UnstyledButton>
          ) : null}
          <UnstyledButton
            data-nav="details"
            data-role={option.value}
            aria-label={`${expanded ? "Hide" : "Show"} what ${option.label} grants`}
            aria-expanded={expanded}
            onClick={onToggleExpanded}
            className={cn(
              "flex shrink-0 items-center justify-center rounded-md text-muted-foreground/70 outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:text-foreground focus-visible:ring-1 focus-visible:ring-ring/60 focus-visible:ring-inset",
              compact ? "size-8" : "size-6",
              expanded && "bg-accent/70 text-foreground",
            )}
          >
            <ChevronDown
              aria-hidden
              className={cn(
                "size-3.5 transition-transform duration-150",
                expanded && "rotate-180",
              )}
            />
          </UnstyledButton>
        </div>
      </div>
      {isDescriptionClamped && !expanded ? (
        <div className="pb-1.5 pl-9">
          <UnstyledButton
            aria-expanded={false}
            onClick={onToggleExpanded}
            className="rounded-sm text-[11px] leading-4 font-medium text-muted-foreground underline-offset-2 outline-none hover:text-foreground hover:underline focus-visible:text-foreground focus-visible:ring-1 focus-visible:ring-ring/60"
          >
            <span>Show more</span>
          </UnstyledButton>
        </div>
      ) : null}
      {expanded ? (
        <div className="mt-0.5 mr-2.5 mb-2 ml-[1.125rem] border-l-2 border-border/70 py-0.5 pl-3 text-xs">
          <RoleDetails
            option={option}
            picker={picker}
            compact={compact}
            showDescription={!showDescription}
          />
        </div>
      ) : null}
    </div>
  );
}

/** Unfolded role details: full description (when hidden on row), refusal/redundancy note, and permissions. */
function RoleDetails({
  option,
  picker,
  compact,
  showDescription,
}: {
  option: RoleOption;
  picker: RolePickerState;
  compact: boolean;
  showDescription: boolean;
}) {
  const [showAll, setShowAll] = useState(false);
  const locked = picker.isLocked(option);
  const missing = locked ? picker.missingFor(option) : [];
  const covering = picker.coveredBy(option);
  const total = option.permissions.length;
  const shown = showAll
    ? option.permissions
    : option.permissions.slice(0, MAX_LISTED_PERMISSIONS);
  const more = total - MAX_LISTED_PERMISSIONS;
  return (
    <div className="space-y-1.5 leading-4 break-words">
      {showDescription && option.description ? (
        <p className="text-muted-foreground leading-relaxed">
          {option.description}
        </p>
      ) : null}
      {locked ? (
        <p className="text-[11px] text-muted-foreground">
          You can&apos;t grant this. It needs{" "}
          <span className="font-medium text-foreground">
            {missing
              .slice(0, 2)
              .map(
                (key) =>
                  option.permissions.find((entry) => entry.key === key)
                    ?.label ?? key,
              )
              .join(", ")}
          </span>
          {missing.length > 2 ? (
            <span> and {missing.length - 2} more</span>
          ) : null}
          , which you don&apos;t hold.
        </p>
      ) : null}
      {picker.isLastRequired(option.value) ? (
        <p className="text-[11px] text-muted-foreground">
          {picker.minSelected === 1
            ? "At least one role is required. Add another to remove this one."
            : `At least ${picker.minSelected} roles are required.`}
        </p>
      ) : null}
      {covering ? (
        <p className="text-[11px] text-muted-foreground">
          Included in{" "}
          <span className="font-medium text-foreground">{covering.label}</span>,
          which already grants all of this.
        </p>
      ) : null}
      {total === 0 ? (
        <p className="text-[11px] text-muted-foreground">No permissions</p>
      ) : (
        <ul
          aria-label={`${total} ${total === 1 ? "permission" : "permissions"}`}
          className="flex flex-wrap gap-1 pt-0.5"
        >
          {shown.map((permission) => (
            <li
              key={permission.key}
              className="max-w-full truncate rounded bg-muted/75 px-1.5 py-0.5 text-[11px] leading-4 text-foreground/85"
            >
              {permission.label}
            </li>
          ))}
          {more > 0 ? (
            <li>
              <UnstyledButton
                aria-expanded={showAll}
                onClick={() => setShowAll((current) => !current)}
                className={cn(
                  "rounded px-1.5 py-0.5 text-[11px] leading-4 font-medium text-muted-foreground underline-offset-2 outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring/60",
                  compact && "inline-flex min-h-10 items-center",
                )}
              >
                {showAll ? "Show fewer" : `+${more} more`}
              </UnstyledButton>
            </li>
          ) : null}
        </ul>
      )}
    </div>
  );
}

const MAX_LISTED_PERMISSIONS = 8;

function roleRow(root: HTMLElement | null, role: string | undefined) {
  if (!root || !role) return null;
  return root.querySelector<HTMLElement>(
    `[role="checkbox"][data-role="${CSS.escape(role)}"]`,
  );
}

function focusFirst(root: HTMLElement | null) {
  root?.querySelector<HTMLElement>('[data-nav="item"]')?.focus();
}

function moveFocus({
  root,
  from,
  delta,
}: {
  root: HTMLElement | null;
  from: HTMLElement;
  delta: number;
}): boolean {
  if (!root) return false;
  const items = Array.from(
    root.querySelectorAll<HTMLElement>('[data-nav="item"]'),
  );
  const next = items[items.indexOf(from) + delta];
  if (!next) return false;
  next.focus();
  next.scrollIntoView?.({ block: "nearest" });
  return true;
}
