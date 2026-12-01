"use client";

import { AlertCircle, XIcon } from "lucide-react";
import { createContext, type ReactNode, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogForm,
  DialogStickyFooter,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  DialogDismissProvider,
  UnsavedChangesDialog,
  useDialogDirtyState,
  useUnsavedChangesGuard,
} from "@/components/unsaved-changes-guard";
import { useIsMobile } from "@/lib/hooks/use-mobile";
import { cn } from "@/lib/utils/tailwind";

export interface TabbedDialogNavItem<TSection extends string> {
  id: TSection;
  label: string;
  /** Keep unavailable sections visible while preventing selection. */
  disabled?: boolean;
  /** A short state line under the label, e.g. "2 providers". */
  status?: string;
  /**
   * The section holds a value that stops the dialog from saving. Its `status`
   * line, which says what to fix, is drawn as an error, so a disabled or
   * refused Save can be traced to a section that is not on screen.
   */
  invalid?: boolean;
  /** Compact context beside the tab label, such as a status tooltip. */
  indicator?: ReactNode;
}

interface TabbedDialogShellProps<TSection extends string> {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Render inside a DialogContent already owned by the caller. */
  contentOnly?: boolean;
  title: string;
  description?: string;
  headerDescription?: ReactNode;
  sidebarLabel: string;
  sidebarDescription: string;
  sidebarIcon: ReactNode;
  showSidebar?: boolean;
  activeSection: TSection;
  navItems: Array<TabbedDialogNavItem<TSection>>;
  onActiveSectionChange: (section: TSection) => void;
  onSubmit: (event: React.FormEvent<HTMLFormElement>) => void;
  children: ReactNode;
  footer: ReactNode;
  sidebarFooter?: ReactNode;
  mobileNavigation?: ReactNode;
  headerExtra?: ReactNode;
  className?: string;
  contentClassName?: string;
  sidebarClassName?: string;
  wrapForm?: (children: ReactNode) => ReactNode;
  getNavItemTestId?: (section: TSection) => string;
  isDirty?: boolean;
}

export function TabbedDialogShell<TSection extends string>({
  open,
  onOpenChange,
  contentOnly = false,
  title,
  description,
  headerDescription,
  sidebarLabel,
  sidebarDescription,
  sidebarIcon,
  showSidebar = true,
  activeSection,
  navItems,
  onActiveSectionChange,
  onSubmit,
  children,
  footer,
  sidebarFooter,
  mobileNavigation,
  headerExtra,
  className,
  contentClassName,
  sidebarClassName,
  wrapForm,
  getNavItemTestId,
  isDirty,
}: TabbedDialogShellProps<TSection>) {
  const isMobile = useIsMobile();
  const activeNavItem = navItems.find((item) => item.id === activeSection);
  const [footerSlot, setFooterSlot] = useState<HTMLDivElement | null>(null);
  const dirtyState = useDialogDirtyState({ open, isDirty });
  const guard = useUnsavedChangesGuard({
    open,
    isDirty: dirtyState.isDirty,
    onOpenChange,
  });
  const formContent = (
    <DialogForm className="contents" onSubmit={onSubmit}>
      {showSidebar && (
        <nav
          className={cn(
            "w-[240px] border-r flex flex-col shrink-0",
            "hidden md:flex",
            sidebarClassName,
          )}
        >
          <div className="flex min-h-[72px] items-center border-b px-4 py-4">
            <div className="flex min-w-0 items-center gap-2.5">
              <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md border bg-muted">
                {sidebarIcon}
              </div>
              <div className="min-w-0 flex-1">
                <div className="font-semibold text-sm truncate">
                  {sidebarLabel}
                </div>
                <div className="text-xs text-muted-foreground mt-0.5">
                  {sidebarDescription}
                </div>
              </div>
            </div>
          </div>

          <div className="flex flex-col gap-0.5 px-2 py-3 flex-1">
            {navItems.map((navItem) => (
              <Button
                key={navItem.id}
                type="button"
                variant="ghost"
                disabled={navItem.disabled}
                data-testid={getNavItemTestId?.(navItem.id)}
                aria-label={
                  navItem.status || navItem.indicator
                    ? navItem.label
                    : undefined
                }
                aria-description={navItem.status}
                className={cn(
                  "justify-start font-normal w-full",
                  navItem.status && "h-auto flex-col items-start gap-0 py-1.5",
                  activeSection === navItem.id &&
                    "bg-accent text-accent-foreground font-medium",
                )}
                onClick={() => onActiveSectionChange(navItem.id)}
              >
                <span>{navItem.label}</span>
                {navItem.indicator}
                {navItem.status && (
                  <span
                    aria-hidden
                    className={cn(
                      "max-w-full truncate text-xs font-normal",
                      navItem.invalid
                        ? "flex items-center gap-1 text-destructive"
                        : "text-muted-foreground",
                    )}
                  >
                    {navItem.invalid && <AlertCircle className="size-3" />}
                    {navItem.status}
                  </span>
                )}
              </Button>
            ))}
          </div>

          {sidebarFooter && !isMobile && (
            <div className="px-2 pb-3 flex flex-col gap-1.5">
              {sidebarFooter}
            </div>
          )}
        </nav>
      )}

      <div className="flex-1 flex flex-col min-w-0 overflow-hidden">
        <div className="grid min-h-[72px] shrink-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1.5 border-b px-4 py-4 md:flex md:gap-4">
          <div className="min-w-0 flex-1">
            <DialogTitle className="text-balance break-words md:truncate">
              {title}
            </DialogTitle>
            {headerDescription && (
              <div className="mt-1 text-sm text-muted-foreground">
                {headerDescription}
              </div>
            )}
          </div>
          {headerExtra && (
            <div className="col-span-2 row-start-2 min-w-0 md:ml-auto">
              {headerExtra}
            </div>
          )}
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            className="col-start-2 row-start-1 shrink-0 self-start rounded-xs opacity-70 hover:opacity-100 md:self-center"
            onClick={guard.requestClose}
          >
            <XIcon className="h-4 w-4" />
            <span className="sr-only">Close</span>
          </Button>
        </div>

        {showSidebar &&
          (mobileNavigation ?? (
            <div className="border-b px-4 py-3 md:hidden">
              <Select
                value={activeSection}
                onValueChange={(value) =>
                  onActiveSectionChange(value as TSection)
                }
              >
                <SelectTrigger className="w-full" aria-label="Dialog section">
                  <SelectValue>
                    {isMobile && activeNavItem ? (
                      <span className="flex items-center gap-2">
                        {activeNavItem.label}
                        {activeNavItem.indicator}
                        {/* The other sections are folded into this select on
                            a phone, so an error in one of them is flagged on
                            the closed select too. */}
                        {navItems.some((item) => item.invalid) && (
                          <AlertCircle
                            aria-label="A section has something to fix"
                            className="size-3.5 text-destructive"
                          />
                        )}
                      </span>
                    ) : undefined}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {navItems.map((item) => (
                    <SelectItem
                      key={item.id}
                      value={item.id}
                      disabled={item.disabled}
                    >
                      <span className="flex flex-col items-start gap-0.5">
                        <span className="flex items-center gap-2">
                          <span>{item.label}</span>
                          {item.indicator}
                        </span>
                        {item.status && (
                          <span
                            className={cn(
                              "text-xs",
                              item.invalid
                                ? "text-destructive"
                                : "text-muted-foreground",
                            )}
                          >
                            {item.status}
                          </span>
                        )}
                      </span>
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          ))}
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden p-0">
          <div
            className={cn(
              // The gutter is always reserved, so content that grows past the
              // dialog's height brings a scrollbar without moving the fields.
              "min-h-0 flex-1 overflow-y-auto overflow-x-hidden px-6 py-6 [scrollbar-gutter:stable]",
              contentClassName,
            )}
          >
            <TabbedDialogFooterSlot.Provider value={footerSlot}>
              {children}
              {sidebarFooter && isMobile && (
                <div className="mt-4 md:hidden">{sidebarFooter}</div>
              )}
            </TabbedDialogFooterSlot.Provider>
          </div>
        </div>
        <DialogStickyFooter className="group/footer mt-0">
          {/* Real boxes, not `display: contents`: the footer lifts its direct
              children above its painted background, and a contents box has
              nothing to lift, so its buttons were hidden under it. */}
          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end group-has-[[data-section-actions]]/footer:hidden">
            {footer}
          </div>
          {/* A section that saves itself, such as permissions, puts its Save
              here, beside the dialog's own buttons. */}
          <div ref={setFooterSlot} className="flex-1 empty:hidden" />
        </DialogStickyFooter>
      </div>
    </DialogForm>
  );

  const content = (
    <>
      <DialogDescription className="sr-only">{description}</DialogDescription>
      <DialogDismissProvider requestClose={guard.requestClose}>
        {wrapForm ? wrapForm(formContent) : formContent}
      </DialogDismissProvider>
    </>
  );

  if (contentOnly) return content;

  return (
    <>
      <Dialog open={open} onOpenChange={guard.handleOpenChange}>
        <DialogContent
          ref={dirtyState.ref}
          className={cn(
            "max-w-6xl h-[85vh] flex flex-row p-0 gap-0 overflow-hidden",
            className,
          )}
          showCloseButton={false}
        >
          {content}
        </DialogContent>
      </Dialog>
      <UnsavedChangesDialog
        open={guard.confirmOpen}
        onKeepEditing={guard.keepEditing}
        onDiscard={guard.discardChanges}
        routerRef={guard.routerRef}
      />
    </>
  );
}

/**
 * The shell's footer, for a section that saves itself. `undefined` outside a
 * shell; `null` inside one until the footer mounts.
 */
export const TabbedDialogFooterSlot = createContext<
  HTMLDivElement | null | undefined
>(undefined);
