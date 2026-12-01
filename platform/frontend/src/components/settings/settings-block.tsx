"use client";

import type { Permissions } from "@archestra/shared";
import type { ReactNode, RefObject } from "react";
import {
  createContext,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { Button } from "@/components/ui/button";
import { PermissionButton } from "@/components/ui/permission-button";
import { useToastObstacle } from "@/components/ui/toast-layer";
import {
  UnsavedChangesDialog,
  usePageUnsavedChangesGuard,
} from "@/components/unsaved-changes-guard";
import { useSubmitLock } from "@/lib/hooks/use-submit-lock";
import { cn } from "@/lib/utils/tailwind";

interface SettingsBlockProps {
  title: ReactNode;
  description?: ReactNode;
  control?: ReactNode;
  notice?: ReactNode;
  children?: ReactNode;
  /** Anchor for a link that points at this specific setting. */
  id?: string;
  contentClassName?: string;
}

export function SettingsBlock({
  title,
  description,
  control,
  notice,
  children,
  id,
  contentClassName,
}: SettingsBlockProps) {
  const hasControl = control != null;

  return (
    <section id={id} className="scroll-mt-24">
      <div
        className={cn(
          "grid gap-4",
          hasControl &&
            "lg:grid-cols-[minmax(0,1fr)_minmax(16rem,20rem)] lg:gap-8",
        )}
      >
        <div className="min-w-0 space-y-1">
          <h2 className="text-sm font-medium leading-5">{title}</h2>
          {description && (
            <div className="text-sm leading-5 text-muted-foreground">
              {description}
            </div>
          )}
          {notice && <div className="pt-2 text-sm leading-5">{notice}</div>}
        </div>
        {hasControl && (
          <div className="flex min-w-0 items-start lg:justify-end">
            {control}
          </div>
        )}
      </div>
      {children && (
        <div className={cn("mt-4", contentClassName)}>{children}</div>
      )}
    </section>
  );
}

/**
 * The floating card the save rows across the app ride in: a settings page's
 * Save/Cancel, and the Save/Discard rows on the agent, MCP gateway, skill and
 * plugin detail pages. It keeps the actions in reach at the foot of a long
 * form without the reader scrolling to the bottom for them.
 *
 * Inside a {@link SettingsSectionStack} the card belongs to the stack's slot,
 * not to wherever the page declared it (see that component for why).
 *
 * Outside a stack it has to float on its own. A plain `position: sticky` bar
 * declared in the page content is enough on a settings page, but a detail page
 * asks {@link PageLayout} for a `min-width` floor, which wraps its content in
 * an `overflow-x` box — and that box is itself a scroll container, so a sticky
 * bar inside it pins to the foot of the *content* (scrolled past with it)
 * rather than to the viewport. To float for the whole page regardless, the bar
 * portals up to the page's real scroll container and borrows the content
 * column's horizontal box from an in-flow anchor left where it was declared.
 * With no such container to find (a bare unit test, or a surface that never
 * sets one) it falls back to sticking from where it stands.
 */
export function FloatingActionBar({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  useToastObstacle();
  const slot = useContext(SaveBarSlotContext);
  const anchorRef = useRef<HTMLDivElement>(null);
  // The scroll container to portal into, plus the content column's offset and
  // width within it, so the floating card lines up with the form above it.
  const [portal, setPortal] = useState<{
    target: HTMLElement;
    left: number;
    width: number;
  } | null>(null);

  useEffect(() => {
    // A stack owns placement through its slot; nothing to measure or portal.
    if (slot) return;
    const anchor = anchorRef.current;
    const target = anchor?.closest<HTMLElement>("[data-page-scroll-container]");
    if (!anchor || !target) return;

    const measure = () => {
      const box = anchor.getBoundingClientRect();
      // Hidden (display:none ancestor) — keep the last good measurement rather
      // than snapping the bar to the top-left corner.
      if (box.width === 0) return;
      const targetBox = target.getBoundingClientRect();
      const left = box.left - targetBox.left;
      const width = box.width;
      // Skip no-op updates: this also runs on every scroll (below), and a fresh
      // object each time would re-render the card on plain vertical scroll.
      setPortal((prev) =>
        prev && prev.left === left && prev.width === width
          ? prev
          : { target, left, width },
      );
    };

    measure();
    // Re-measure when the column reflows: a sidebar collapse/expand, a window
    // resize, the content growing a scrollbar.
    const observer =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(measure);
    observer?.observe(anchor);
    observer?.observe(target);
    window.addEventListener("resize", measure);
    // On a viewport narrower than the content column, PageLayout's `overflow-x`
    // box scrolls the form sideways under the bar; that moves the anchor's left
    // edge without resizing anything, so track scroll too. Capture phase, since
    // scroll does not bubble from the inner container.
    document.addEventListener("scroll", measure, true);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
      document.removeEventListener("scroll", measure, true);
    };
  }, [slot]);

  const bar = (
    <div
      data-slot="floating-action-bar"
      className={cn(
        "flex flex-wrap gap-3 bg-background p-4 rounded-lg border border-border shadow-lg",
        className,
      )}
    >
      {children}
    </div>
  );

  if (slot) return createPortal(bar, slot);

  return (
    <>
      {/* Left where the bar was declared, so its geometry tracks the content
          column even as the portaled card floats elsewhere. */}
      <div ref={anchorRef} aria-hidden className="h-0" />
      {portal ? (
        createPortal(
          <div
            className="sticky bottom-4 z-10"
            style={{ marginLeft: portal.left, width: portal.width }}
          >
            {bar}
          </div>,
          portal.target,
        )
      ) : (
        <div className="sticky bottom-4 z-10">{bar}</div>
      )}
    </>
  );
}

interface SettingsSaveBarProps {
  hasChanges: boolean;
  isSaving: boolean;
  permissions: Permissions;
  /**
   * Return the save's promise (`await mutation.mutateAsync(...)`), so the bar
   * knows when this section is done before it saves the next one.
   */
  onSave: () => unknown;
  onCancel: () => void;
  disabledSave?: boolean;
  /**
   * For a form that lives in a layout shared by several sub-pages: the path
   * those pages share. Moving between them keeps the edits, so it does not
   * ask "Discard unsaved changes?"; leaving that path still does.
   */
  editsSurviveWithin?: string;
}

/**
 * Declares what a settings section has to save. It draws nothing where it is
 * declared.
 *
 * A page gets exactly one "Save | Cancel" bar, however many sections declare
 * one: inside a {@link SettingsSectionStack} every `SettingsSaveBar` reports
 * to the stack, and the stack draws the single bar while any section has
 * changes. Save saves every edited section, one after another in the order
 * the sections appeared on the page; Cancel reverts every edited section. (Each section used to draw its own identical card, so
 * a page with four edited sections showed four unlabelled bars and nothing
 * said which one saved what.)
 *
 * The bar also brings the two protections every settings page needs, so no
 * page wires them: a second click while a save is running is ignored
 * (`useSubmitLock`), and leaving the page with unsaved edits asks first
 * (`usePageUnsavedChangesGuard`).
 *
 * Outside a stack the bar stands alone and saves only its own section.
 */
export function SettingsSaveBar(props: SettingsSaveBarProps) {
  const registry = useContext(SaveSectionRegistryContext);
  return registry ? (
    <StackSaveSection registry={registry} {...props} />
  ) : (
    <StandaloneSaveBar {...props} />
  );
}

/**
 * Whether a settings page shows what the server holds now. The settings
 * layout turns it false while it reads the organization again for the page
 * that just opened, and Save waits for that read: a page must not write back
 * values the browser remembered from an earlier visit. True where nothing
 * provides it, so a bar outside Settings behaves as before.
 */
export const SettingsValuesCurrentContext = createContext(true);

interface SettingsSectionStackProps {
  children: ReactNode;
  className?: string;
}

export function SettingsSectionStack({
  children,
  className,
}: SettingsSectionStackProps) {
  const [slot, setSlot] = useState<HTMLDivElement | null>(null);
  // Sections are kept in the order React mounted them, and an update keeps a
  // section's place. That is page order, except for a section that shows up
  // later than the ones below it (it saves after them; the saves are
  // independent requests, so the order decides nothing).
  const [sections, setSections] = useState<ReadonlyMap<string, SaveSection>>(
    () => new Map(),
  );
  const registry = useMemo<SaveSectionRegistry>(
    () => ({
      set: (id, section) =>
        setSections((current) => new Map(current).set(id, section)),
      remove: (id) =>
        setSections((current) => {
          const next = new Map(current);
          next.delete(id);
          return next;
        }),
    }),
    [],
  );

  return (
    <div className={cn("space-y-8", className)}>
      <SaveBarSlotContext.Provider value={slot}>
        <SaveSectionRegistryContext.Provider value={registry}>
          {children}
        </SaveSectionRegistryContext.Provider>
        <PageSaveBar sections={[...sections.values()]} />
      </SaveBarSlotContext.Provider>
      {/* The page's save bar renders here rather than where a section
          declared it. `position: sticky` with a `bottom` offset only lifts a
          box that would otherwise fall below the viewport, so a bar declared
          between two sections floats only until you scroll level with it and
          then rides away with the section above. One slot at the end of the
          stack keeps the bar floating for the whole page. */}
      <div
        ref={setSlot}
        className="sticky bottom-4 z-10 space-y-3 empty:hidden"
      />
    </div>
  );
}

/** What one `SettingsSaveBar` tells the page's bar about its section. */
interface SaveSection {
  hasChanges: boolean;
  isSaving: boolean;
  disabledSave: boolean;
  permissions: Permissions;
  editsSurviveWithin?: string;
  /** The section's latest handlers, read when Save or Cancel is clicked. */
  handlers: RefObject<Pick<SettingsSaveBarProps, "onSave" | "onCancel">>;
}

interface SaveSectionRegistry {
  set: (id: string, section: SaveSection) => void;
  remove: (id: string) => void;
}

function useSaveSection({
  hasChanges,
  isSaving,
  permissions,
  onSave,
  onCancel,
  disabledSave = false,
  editsSurviveWithin,
}: SettingsSaveBarProps): SaveSection {
  const handlers = useRef({ onSave, onCancel });
  useLayoutEffect(() => {
    handlers.current = { onSave, onCancel };
  });
  // Callers pass a fresh permissions literal on every render.
  const permissionsKey = JSON.stringify(permissions);
  return useMemo(
    () => ({
      hasChanges,
      isSaving,
      disabledSave,
      permissions: JSON.parse(permissionsKey) as Permissions,
      editsSurviveWithin,
      handlers,
    }),
    [hasChanges, isSaving, disabledSave, permissionsKey, editsSurviveWithin],
  );
}

function StackSaveSection({
  registry,
  ...props
}: SettingsSaveBarProps & { registry: SaveSectionRegistry }) {
  const id = useId();
  const section = useSaveSection(props);
  useEffect(() => {
    registry.set(id, section);
  }, [registry, id, section]);
  useEffect(() => () => registry.remove(id), [registry, id]);
  return null;
}

function StandaloneSaveBar(props: SettingsSaveBarProps) {
  const section = useSaveSection(props);
  return <PageSaveBar sections={[section]} />;
}

/** The one bar for a set of sections; see {@link SettingsSaveBar}. */
function PageSaveBar({ sections }: { sections: SaveSection[] }) {
  const edited = sections.filter((section) => section.hasChanges);
  const hasChanges = edited.length > 0;
  const isSaving = sections.some((section) => section.isSaving);
  const valuesCurrent = useContext(SettingsValuesCurrentContext);
  const submitOnce = useSubmitLock(isSaving);
  const [saveFailed, setSaveFailed] = useState(false);
  useEffect(() => {
    if (!hasChanges) setSaveFailed(false);
  }, [hasChanges]);
  const guard = usePageUnsavedChangesGuard(hasChanges, {
    keepsEdits: (pathname) =>
      edited.every(
        ({ editsSurviveWithin: shared }) =>
          shared !== undefined &&
          (pathname === shared || pathname.startsWith(`${shared}/`)),
      ),
  });

  const save = () =>
    submitOnce(async () => {
      // One after another, not all at once: sections on a page often write
      // the same settings record, and each adopts the server's answer when
      // its own save returns.
      setSaveFailed(false);
      for (const section of edited) {
        try {
          await section.handlers.current.onSave();
        } catch {
          // The section reports the API error. Keep its edits available to
          // retry and continue saving the remaining sections.
          setSaveFailed(true);
        }
      }
    });

  const cancel = () => {
    for (const section of edited) section.handlers.current.onCancel();
  };

  return (
    <>
      {hasChanges && (
        <FloatingActionBar>
          {saveFailed && (
            <output className="self-center text-sm">
              Some changes could not be saved. Try again.
            </output>
          )}
          {/* `type="button"`: a page that wraps its settings in a <form> must
              not be submitted a second time by the bar's own Save. */}
          <PermissionButton
            type="button"
            permissions={mergePermissions(edited)}
            onClick={save}
            disabled={
              isSaving ||
              !valuesCurrent ||
              edited.some((section) => section.disabledSave)
            }
          >
            {isSaving ? "Saving..." : "Save"}
          </PermissionButton>
          <Button
            type="button"
            variant="outline"
            onClick={cancel}
            disabled={isSaving}
          >
            Cancel
          </Button>
        </FloatingActionBar>
      )}
      <UnsavedChangesDialog
        open={guard.confirmOpen}
        onKeepEditing={guard.keepEditing}
        onDiscard={guard.discardChanges}
        routerRef={guard.routerRef}
      />
    </>
  );
}

/** Everything the edited sections ask for: Save writes all of them. */
function mergePermissions(sections: SaveSection[]): Permissions {
  const merged: Record<string, string[]> = {};
  for (const section of sections) {
    for (const [resource, actions] of Object.entries(section.permissions)) {
      merged[resource] = [
        ...new Set([...(merged[resource] ?? []), ...(actions ?? [])]),
      ];
    }
  }
  return merged as Permissions;
}

/**
 * The stack's save-bar slot, or null for a bar rendered outside any stack.
 * Read by {@link FloatingActionBar}; there is nothing for a page to set.
 */
const SaveBarSlotContext = createContext<HTMLDivElement | null>(null);

/** Where a stack's sections report what they have to save; null outside one. */
const SaveSectionRegistryContext = createContext<SaveSectionRegistry | null>(
  null,
);
