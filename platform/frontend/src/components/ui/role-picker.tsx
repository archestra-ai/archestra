// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
"use client";

import {
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronRight,
  Lock,
  Search,
  UserCog,
  X,
} from "lucide-react";
import {
  type KeyboardEvent,
  type MouseEvent,
  useContext,
  useEffect,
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

/**
 * Multi-role assignment picker with a two-pane master-detail layout.
 *
 * Left rail: preset roles (directly checkable), followed by custom roles and
 * granular permission areas (tri-state checkbox, selected count, chevron).
 * Right pane: active area's roles with a quiet context header. Any role's
 * description, redundancy note, and granted permissions unfold inline beneath
 * its row via the trailing chevron or ArrowRight — nothing floats over the
 * menu. On mobile viewports the left rail drills into the right pane.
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
  const [focusedId, setFocusedId] = useState("");
  const [drilled, setDrilled] = useState(false);
  // One unfolded role per pane, keyed by the pane's nav name.
  const [expanded, setExpanded] = useState<Record<string, string | null>>({});
  const triggerRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const customGroup = groups.find((group) => group.kind === "custom");
  const fallbackGroup = customGroup ?? picker.granularGroups[0] ?? null;

  // Presets sit directly in the left rail, so only areas open on the right.
  const focusedGroup =
    groups.find((group) => group.id === focusedId && group.kind !== "preset") ??
    (!compact ? fallbackGroup : null);
  const trimmed = query.trim();
  const results = trimmed ? picker.search(trimmed) : [];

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
      setDrilled(false);
      setExpanded({});
      // Open on the first area the assignment already draws from, or fall back
      // to custom roles / the first granular area so desktop never opens half-blank.
      const first = selected
        .map((role) => picker.optionsByValue.get(role))
        .find((option) => option && option.kind !== "preset");
      setFocusedId(
        first?.groupId ?? (compact ? "" : (fallbackGroup?.id ?? "")),
      );
    }
  };

  // Escape closes the popover and nothing around it. Radix listens for Escape
  // on the document in the capture phase, and a surrounding dialog may run its
  // own listener; handling at window capture keeps the dialog open.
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

  // Only on open and on drill changes; following every focus change would
  // fight the person's own scrolling.
  useEffect(() => {
    if (!open) return;
    const frame = requestAnimationFrame(() => {
      const root = rootRef.current;
      if (!root) return;
      if (compact && drilled) {
        focusFirst(root, "right");
        return;
      }
      const row = leftRow(root, focusedGroup?.id);
      row?.scrollIntoView?.({ block: "nearest" });
      if (compact) {
        (row ?? root.querySelector<HTMLElement>('[data-nav="left"]'))?.focus({
          preventScroll: true,
        });
      }
    });
    return () => cancelAnimationFrame(frame);
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- see above
  }, [open, drilled, compact]);

  useEffect(
    () => () => {
      if (hoverTimer.current) clearTimeout(hoverTimer.current);
    },
    [],
  );

  const cancelPreview = () => {
    if (hoverTimer.current) clearTimeout(hoverTimer.current);
  };
  const previewGroup = (groupId: string) => {
    cancelPreview();
    // Short hover intent so diagonal pointer movement toward the right pane
    // does not swap the pane for every row crossed on the way.
    hoverTimer.current = setTimeout(() => setFocusedId(groupId), 110);
  };
  const openGroup = (groupId: string, event: MouseEvent<HTMLButtonElement>) => {
    cancelPreview();
    setFocusedId(groupId);
    if (compact) {
      setDrilled(true);
      return;
    }
    // Enter arrives as a click with no pointer detail: carry focus into the pane.
    if (event.detail === 0) {
      requestAnimationFrame(() => focusFirst(rootRef.current, "right"));
    }
  };

  const onInputKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    const root = rootRef.current;
    if (!root || event.key !== "ArrowDown") return;
    event.preventDefault();
    if (trimmed) focusFirst(root, "result");
    else if (compact && drilled) focusFirst(root, "right");
    else focusFirst(root, "left");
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
          nav: row.dataset.nav ?? "",
          from: row,
          delta: event.key === "ArrowDown" ? 1 : -1,
        });
      }
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const moved = moveFocus({
        root,
        nav,
        from: target,
        delta: event.key === "ArrowDown" ? 1 : -1,
      });
      if (!moved && event.key === "ArrowUp") inputRef.current?.focus();
    } else if (event.key === "ArrowRight" && target.dataset.group) {
      event.preventDefault();
      setFocusedId(target.dataset.group);
      if (compact) setDrilled(true);
      else requestAnimationFrame(() => focusFirst(root, "right"));
    } else if (event.key === "ArrowRight" && target.dataset.role) {
      event.preventDefault();
      const role = target.dataset.role;
      setExpanded((current) => ({ ...current, [nav]: role }));
    } else if (
      event.key === "ArrowLeft" &&
      target.dataset.role &&
      expanded[nav] === target.dataset.role
    ) {
      event.preventDefault();
      setExpanded((current) => ({ ...current, [nav]: null }));
    } else if (event.key === " " && target.dataset.group) {
      const group = groups.find((entry) => entry.id === target.dataset.group);
      if (group?.kind !== "granular") return;
      event.preventDefault();
      picker.toggleGroup(group);
    } else if (nav === "right" && event.key === "ArrowLeft") {
      event.preventDefault();
      if (compact) setDrilled(false);
      else leftRow(root, focusedGroup?.id)?.focus();
    }
  };

  const stopScrollChaining = {
    onWheelCapture: (event: { stopPropagation: () => void }) =>
      event.stopPropagation(),
    onTouchMoveCapture: (event: { stopPropagation: () => void }) =>
      event.stopPropagation(),
  };

  const renderRole = (option: RoleOption, nav: string, showGroup = false) => (
    <RoleRow
      key={option.value}
      option={option}
      picker={picker}
      nav={nav}
      compact={compact}
      showGroup={showGroup}
      expanded={expanded[nav] === option.value}
      onToggleExpanded={() =>
        setExpanded((current) => ({
          ...current,
          [nav]: current[nav] === option.value ? null : option.value,
        }))
      }
    />
  );

  const renderGroupRow = (group: RoleGroup) => {
    const state = picker.groupState(group);
    const isFocused = !compact && group.id === focusedGroup?.id;
    return (
      <div
        key={group.id}
        className={cn(
          "flex items-center rounded-md pl-2.5 transition-colors hover:bg-accent/60 has-[>[data-nav]:focus-visible]:bg-accent has-[>[data-nav]:focus-visible]:ring-1 has-[>[data-nav]:focus-visible]:ring-ring/50",
          compact ? "min-h-10" : "min-h-8",
          isFocused && "bg-accent text-accent-foreground hover:bg-accent",
        )}
      >
        {group.kind === "granular" ? (
          <Checkbox
            aria-label={`Select all ${group.name} roles`}
            checked={state.checked}
            disabled={disabled || state.disabled}
            onCheckedChange={() => picker.toggleGroup(group)}
            className="relative after:absolute after:-inset-1.5"
          />
        ) : (
          <UserCog
            aria-hidden
            className={cn(
              "size-4 shrink-0",
              isFocused ? "text-accent-foreground" : "text-muted-foreground",
            )}
          />
        )}
        <UnstyledButton
          data-nav="left"
          data-group={group.id}
          aria-current={isFocused ? "true" : undefined}
          onMouseEnter={compact ? undefined : () => previewGroup(group.id)}
          onMouseLeave={compact ? undefined : cancelPreview}
          onFocus={compact ? undefined : () => setFocusedId(group.id)}
          onClick={(event) => openGroup(group.id, event)}
          className="flex min-w-0 flex-1 cursor-default select-none items-center gap-2 self-stretch rounded-md pr-2 pl-2 text-left text-sm outline-none"
        >
          <span
            className={cn(
              "min-w-0 flex-1 truncate",
              (state.selectedCount > 0 || isFocused) && "font-medium",
            )}
          >
            {group.name}
          </span>
          {state.selectedCount > 0 ? (
            <span className="shrink-0 rounded-full bg-primary/15 px-1.5 text-[11px] leading-4 font-medium text-primary tabular-nums">
              {state.selectedCount}
              <span className="sr-only"> selected</span>
            </span>
          ) : group.kind === "custom" ? (
            <span className="shrink-0 text-[11px] text-muted-foreground/80 tabular-nums">
              {state.total}
            </span>
          ) : null}
          <ChevronRight
            aria-hidden
            className={cn(
              "size-3.5 shrink-0 transition-transform",
              isFocused
                ? "translate-x-0.5 text-foreground"
                : "text-muted-foreground/50",
            )}
          />
        </UnstyledButton>
      </div>
    );
  };

  const { paneRem, chromeRem } = compact ? COMPACT_MENU : WIDE_MENU;
  const paneStyle = {
    height: `min(${paneRem}rem, calc(var(--radix-popover-content-available-height) - ${chromeRem}rem))`,
  };

  const leftPane = (
    <nav
      aria-label="Roles and role areas"
      style={paneStyle}
      className="scrollbar-thin space-y-0.5 overflow-y-auto overscroll-contain p-1.5"
      {...stopScrollChaining}
    >
      <SectionLabel>{roleKindLabels.preset}</SectionLabel>
      {picker.presets.map((option) => renderRole(option, "left"))}
      {picker.presets.length === 0 && picker.isPending ? (
        <p className="px-2.5 py-1.5 text-xs text-muted-foreground">
          Loading roles…
        </p>
      ) : null}
      {customGroup ? (
        <div className="my-1.5 border-t border-border/60 pt-1.5">
          {renderGroupRow(customGroup)}
        </div>
      ) : null}
      <div className="my-1.5 border-t border-border/60 pt-1">
        <SectionLabel>{roleKindLabels.granular}</SectionLabel>
        <div className="space-y-0.5">
          {picker.granularGroups.map(renderGroupRow)}
        </div>
      </div>
    </nav>
  );

  const focusedState = focusedGroup ? picker.groupState(focusedGroup) : null;
  const canClearFocused =
    !!focusedState &&
    focusedState.selectedCount > 0 &&
    selected.length - focusedState.selectedCount >= picker.minSelected;

  const rightPane =
    focusedGroup && focusedState ? (
      <div style={paneStyle} className="flex min-w-0 flex-col bg-popover">
        {compact ? (
          <div className="flex shrink-0 items-center gap-1 border-b border-border/70 pr-3 pl-1">
            <Button
              variant="ghost"
              size="icon-lg"
              aria-label="Back to all roles"
              className="shrink-0"
              onClick={() => setDrilled(false)}
            >
              <ArrowLeft aria-hidden />
            </Button>
            <span className="min-w-0 flex-1 truncate text-sm font-medium">
              {focusedGroup.name}
            </span>
            <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
              {focusedState.selectedCount} of {focusedState.total}
            </span>
          </div>
        ) : (
          <div className="flex h-8 shrink-0 items-center justify-between gap-2 border-b border-border/60 bg-muted/15 px-3">
            <span className="min-w-0 truncate text-xs font-medium text-foreground/90">
              {focusedGroup.name}
            </span>
            <div className="flex shrink-0 items-center gap-2">
              <span className="text-[11px] text-muted-foreground tabular-nums">
                {focusedState.selectedCount > 0 ? (
                  <span>
                    {focusedState.selectedCount} of {focusedState.total}{" "}
                    selected
                  </span>
                ) : (
                  <span>
                    {focusedState.total}{" "}
                    {focusedState.total === 1 ? "role" : "roles"}
                  </span>
                )}
              </span>
              {canClearFocused ? (
                <UnstyledButton
                  onClick={() => picker.clearGroup(focusedGroup)}
                  className="rounded-sm text-[11px] font-medium text-muted-foreground underline-offset-2 outline-none hover:text-foreground hover:underline focus-visible:ring-1 focus-visible:ring-ring"
                >
                  <span>Clear</span>
                  <span className="sr-only"> {focusedGroup.name}</span>
                </UnstyledButton>
              ) : null}
            </div>
          </div>
        )}
        <div
          className="scrollbar-thin min-h-0 flex-1 space-y-0.5 overflow-y-auto overscroll-contain p-1.5"
          {...stopScrollChaining}
        >
          {focusedGroup.options.map((option) => renderRole(option, "right"))}
          {focusedGroup.options.length === 0 ? (
            <p className="px-3 py-6 text-center text-xs text-muted-foreground">
              No roles here yet.
            </p>
          ) : null}
        </div>
      </div>
    ) : (
      <div
        style={paneStyle}
        className="flex items-center justify-center px-6 text-center text-xs text-muted-foreground"
      >
        Choose an area on the left to see its roles.
      </div>
    );

  const searchPane = (
    <div
      style={paneStyle}
      className="scrollbar-thin space-y-0.5 overflow-y-auto overscroll-contain p-1.5"
      {...stopScrollChaining}
    >
      {results.length === 0 ? (
        <div className="flex h-full flex-col items-center justify-center gap-1.5 px-6 text-center">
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
            className="mt-2"
            onClick={() => {
              setQuery("");
              inputRef.current?.focus();
            }}
          >
            Clear search
          </Button>
        </div>
      ) : (
        results.map(({ option }) => renderRole(option, "result", true))
      )}
    </div>
  );

  const singleLine = /(^|\s)flex-nowrap(\s|$)/.test(className ?? "");
  const visible = selected.slice(0, maxBadgeDisplay);
  const hiddenCount = selected.length - visible.length;
  const showCompactAreaClear =
    compact && !trimmed && !!focusedGroup && drilled && canClearFocused;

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
              <span className="truncate text-muted-foreground">
                {picker.isPending ? "Loading roles…" : placeholder}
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
        className={cn(
          "flex max-w-[calc(100vw-2rem)] flex-col overflow-hidden rounded-lg border-border/80 p-0 shadow-lg",
          compact
            ? "w-[max(var(--radix-popover-trigger-width),min(22rem,calc(100vw-2rem)))]"
            : "w-[max(var(--radix-popover-trigger-width),min(35rem,calc(100vw-2rem)))]",
        )}
        // Phones would raise the on-screen keyboard over the list on open.
        onOpenAutoFocus={(event) => {
          if (compact) event.preventDefault();
        }}
        onKeyDown={onNavKeyDown}
      >
        <div ref={rootRef} className="flex min-h-0 flex-col">
          <div className="flex shrink-0 items-center gap-2.5 border-b border-border/70 px-3">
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
                compact ? "h-11" : "h-10 md:text-sm",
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
            ) : null}
          </div>
          {trimmed ? (
            searchPane
          ) : compact ? (
            drilled && focusedGroup ? (
              rightPane
            ) : (
              leftPane
            )
          ) : (
            <div className="grid grid-cols-[14rem_minmax(0,1fr)]">
              <div className="border-r border-border/70 bg-muted/15">
                {leftPane}
              </div>
              {rightPane}
            </div>
          )}
          <div
            className={cn(
              "flex shrink-0 items-center gap-2 border-t border-border/70 bg-muted/20 px-3",
              compact ? "py-2" : "py-1.5",
            )}
          >
            <div
              aria-live="polite"
              className="min-w-0 flex-1 truncate text-xs text-muted-foreground tabular-nums"
            >
              {selected.length === 0 ? (
                <span>No roles selected</span>
              ) : (
                <span>
                  <span className="font-medium text-foreground">
                    {selected.length} {selected.length === 1 ? "role" : "roles"}
                  </span>
                  {" · "}
                  {picker.effectivePermissionCount}{" "}
                  {picker.effectivePermissionCount === 1
                    ? "permission"
                    : "permissions"}
                </span>
              )}
            </div>
            {showCompactAreaClear && focusedGroup ? (
              <Button
                variant="ghost"
                size="lg"
                className="min-w-0 shrink text-muted-foreground"
                onClick={() => picker.clearGroup(focusedGroup)}
              >
                <span className="truncate">Clear {focusedGroup.name}</span>
              </Button>
            ) : picker.canClear ? (
              <Button
                variant="ghost"
                size={compact ? "lg" : "xs"}
                className="text-muted-foreground"
                onClick={picker.clear}
              >
                <span>Clear all</span>
              </Button>
            ) : null}
            <Button
              variant="outline"
              size={compact ? "lg" : "xs"}
              onClick={() => setOpen(false)}
            >
              Done
            </Button>
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}

// ============================================================================
// Internal helpers
// ============================================================================

/**
 * Desktop: 2.5rem search + 18rem pane + 2.5rem footer and hairlines (~23.25rem).
 */
const WIDE_MENU = { paneRem: 18, chromeRem: 5.25 };
const COMPACT_MENU = { paneRem: 22, chromeRem: 6.75 };
/** How close the menu may come to the window's edge, in px. */
const COLLISION_PADDING = 16;

/**
 * Which side of its field the menu opens on in a dialog: above, when under
 * the field it would reach the dialog's buttons and above the field it fits
 * in the window; under the field otherwise.
 */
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
  const { paneRem, chromeRem } = compact ? COMPACT_MENU : WIDE_MENU;
  const menuHeight = (paneRem + chromeRem) * (rem || 16);
  const field = trigger.getBoundingClientRect();
  const below = footer.getBoundingClientRect().top - field.bottom;
  const above = field.top - COLLISION_PADDING;
  return below < menuHeight &&
    (above >= menuHeight || (compact && above > below))
    ? "top"
    : "bottom";
}

function SectionLabel({
  className,
  children,
}: {
  className?: string;
  children: string;
}) {
  return (
    <div
      className={cn(
        "px-2.5 pt-1 pb-1 text-[11px] leading-4 font-medium text-muted-foreground/85",
        className,
      )}
    >
      {children}
    </div>
  );
}

/**
 * One role option row: checkbox (or lock), role name, optional compact status
 * pill (`Required` or search category), and a progressive-disclosure chevron
 * that unfolds the full role details beneath the row.
 */
function RoleRow({
  option,
  picker,
  nav,
  compact,
  showGroup,
  expanded,
  onToggleExpanded,
}: {
  option: RoleOption;
  picker: RolePickerState;
  nav: string;
  compact: boolean;
  /** Search results span groups, so each row names its own. */
  showGroup: boolean;
  expanded: boolean;
  onToggleExpanded: () => void;
}) {
  const rowRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (expanded) rowRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [expanded]);
  const checked = picker.isSelected(option.value);
  const locked = picker.isLocked(option);
  const lastRequired = picker.isLastRequired(option.value);
  const blocked = picker.disabled || locked || lastRequired;
  const groupLabel =
    option.kind === "granular" ? option.groupName : roleKindLabels[option.kind];

  return (
    <div
      ref={rowRef}
      className={cn(
        "group/row rounded-md transition-colors hover:bg-accent/60 has-[>[data-nav=left]:focus-visible]:bg-accent has-[>[data-nav=left]:focus-visible]:ring-1 has-[>[data-nav=left]:focus-visible]:ring-ring/50 has-[>[data-nav=right]:focus-visible]:bg-accent has-[>[data-nav=right]:focus-visible]:ring-1 has-[>[data-nav=right]:focus-visible]:ring-ring/50 has-[>[data-nav=result]:focus-visible]:bg-accent has-[>[data-nav=result]:focus-visible]:ring-1 has-[>[data-nav=result]:focus-visible]:ring-ring/50",
        expanded && "bg-accent/40",
      )}
    >
      <div
        className={cn("flex items-stretch", compact ? "min-h-10" : "min-h-8")}
      >
        <UnstyledButton
          role="checkbox"
          aria-checked={checked}
          aria-disabled={blocked}
          data-nav={nav}
          data-role={option.value}
          onClick={() => picker.toggle(option)}
          className={cn(
            "flex min-w-0 flex-1 select-none items-center gap-2.5 rounded-md pr-1 pl-2.5 text-left text-sm outline-none",
            blocked ? "cursor-not-allowed" : "cursor-default",
          )}
        >
          {locked ? (
            <Lock
              aria-hidden
              className="size-4 shrink-0 p-px text-muted-foreground/70"
            />
          ) : (
            <span
              aria-hidden
              className={cn(
                "flex size-4 shrink-0 items-center justify-center rounded-[4px] border border-input shadow-2xs transition-colors dark:bg-input/30",
                checked &&
                  "border-primary bg-primary text-primary-foreground dark:bg-primary",
                lastRequired && "opacity-65",
              )}
            >
              {checked ? <Check className="size-3.5" /> : null}
            </span>
          )}
          <span
            className={cn(
              "min-w-0 flex-1 truncate",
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
            <span className="shrink-0 text-[11px] text-muted-foreground/80">
              {groupLabel}
            </span>
          ) : null}
        </UnstyledButton>
        <UnstyledButton
          data-nav="details"
          data-role={option.value}
          aria-label={`${expanded ? "Hide" : "Show"} what ${option.label} grants`}
          aria-expanded={expanded}
          onClick={onToggleExpanded}
          className={cn(
            "flex shrink-0 items-center justify-center self-stretch rounded-md text-muted-foreground/70 outline-none transition-opacity hover:bg-accent hover:text-foreground focus-visible:opacity-100 focus-visible:text-foreground focus-visible:ring-1 focus-visible:ring-ring/60 focus-visible:ring-inset",
            compact ? "w-10" : "mr-0.5 my-0.5 w-7",
            expanded
              ? "bg-accent/70 text-foreground opacity-100"
              : "opacity-0 group-hover/row:opacity-100 group-focus-within/row:opacity-100 [@media(hover:none)]:opacity-100",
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
      {expanded ? (
        <div className="mt-0.5 mr-2 mb-2 ml-[1.125rem] border-l-2 border-border/70 py-0.5 pl-3 text-xs">
          <RoleDetails option={option} picker={picker} compact={compact} />
        </div>
      ) : null}
    </div>
  );
}

/** The block under an unfolded row: description, reasons, permissions. */
function RoleDetails({
  option,
  picker,
  compact,
}: {
  option: RoleOption;
  picker: RolePickerState;
  compact: boolean;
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
      {option.description ? (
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

function leftRow(root: HTMLElement | null, groupId: string | undefined) {
  if (!root || !groupId) return null;
  return root.querySelector<HTMLElement>(
    `[data-nav="left"][data-group="${groupId}"]`,
  );
}

function focusFirst(root: HTMLElement | null, nav: string) {
  root?.querySelector<HTMLElement>(`[data-nav="${nav}"]`)?.focus();
}

function moveFocus({
  root,
  nav,
  from,
  delta,
}: {
  root: HTMLElement | null;
  nav: string;
  from: HTMLElement;
  delta: number;
}): boolean {
  if (!root) return false;
  const items = Array.from(
    root.querySelectorAll<HTMLElement>(`[data-nav="${nav}"]`),
  );
  const next = items[items.indexOf(from) + delta];
  if (!next) return false;
  next.focus();
  next.scrollIntoView?.({ block: "nearest" });
  return true;
}
