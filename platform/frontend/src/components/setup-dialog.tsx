"use client";

import { ChevronLeft, ChevronRight } from "lucide-react";
import * as React from "react";
import { Button } from "@/components/ui/button";
import {
  Carousel,
  type CarouselApi,
  CarouselContent,
  CarouselItem,
} from "@/components/ui/carousel";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  UnsavedChangesDialog,
  useDialogDirtyState,
  useUnsavedChangesGuard,
} from "@/components/unsaved-changes-guard";

interface LastStepAction {
  label: string;
  disabled?: boolean;
  /**
   * What is still missing while the action is disabled, as a sentence that
   * names the step to go back to ("Enter the App ID in Step 2 to connect.").
   * Shown beside the button: a greyed-out last step must say why.
   */
  disabledReason?: string;
  loading?: boolean;
  onClick: () => void;
}

interface SetupDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: React.ReactNode;
  /** Optional content rendered between the header and the carousel steps */
  beforeSteps?: React.ReactNode;
  steps: React.ReactNode[];
  lastStepAction?: LastStepAction;
  /** Per-step gating: if provided, `canProceed(stepIndex)` must return true to enable the Next button */
  canProceed?: (stepIndex: number) => boolean;
  /**
   * Whether the wizard holds something typed. Closing it (Esc, outside click,
   * the X button) then asks "Discard unsaved changes?" first, as `FormDialog`
   * does.
   */
  isDirty?: boolean;
}

export function SetupDialog({
  open,
  onOpenChange,
  title,
  description,
  beforeSteps,
  steps,
  lastStepAction,
  canProceed,
  isDirty,
}: SetupDialogProps) {
  const dirtyState = useDialogDirtyState({ open, isDirty });
  const guard = useUnsavedChangesGuard({
    open,
    isDirty: dirtyState.isDirty,
    onOpenChange,
  });
  const disabledReasonId = React.useId();
  const [api, setApi] = React.useState<CarouselApi>();
  const [current, setCurrent] = React.useState(0);

  React.useEffect(() => {
    if (!api) return;
    setCurrent(api.selectedScrollSnap());
    api.on("select", () => {
      setCurrent(api.selectedScrollSnap());
    });
  }, [api]);

  const isSingleStep = steps.length === 1;
  const isFirst = current === 0;
  const isLast = current === steps.length - 1;
  const lastStepDisabledReason =
    isLast && lastStepAction?.disabled && !lastStepAction.loading
      ? lastStepAction.disabledReason
      : undefined;

  return (
    <>
      <Dialog open={open} onOpenChange={guard.handleOpenChange}>
        <DialogContent
          ref={dirtyState.ref}
          className="h-[85vh] max-h-[85vh] flex flex-col gap-0 p-0 overflow-hidden max-w-[1400px]! w-[80vw]"
        >
          <DialogHeader className="px-4 pt-4 pb-4">
            <DialogTitle>{title}</DialogTitle>
            {description && (
              <DialogDescription>{description}</DialogDescription>
            )}
          </DialogHeader>

          {beforeSteps && <div className="px-4 pb-4">{beforeSteps}</div>}

          <div className="flex-1 min-h-0 [&_[data-slot=carousel-content]]:h-full">
            <Carousel
              setApi={setApi}
              opts={{ watchDrag: false }}
              className="h-full"
            >
              <CarouselContent className="h-full">
                {steps.map((step, index) => (
                  // Every step stays mounted, so what was typed on one
                  // survives a visit to another. Only the step on screen
                  // takes focus and is read out: Tab into a step beside it
                  // would scroll the track sideways under a footer that
                  // still names this one.
                  <CarouselItem
                    // oxlint-disable-next-line react/no-array-index-key -- items are static
                    key={index}
                    className="h-full"
                    inert={index !== current}
                  >
                    <div className="flex h-full flex-col overflow-y-auto px-4 py-4">
                      {step}
                    </div>
                  </CarouselItem>
                ))}
              </CarouselContent>
            </Carousel>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-t px-4 py-3">
            <div className="text-sm text-muted-foreground">
              {!isSingleStep && `Step ${current + 1} of ${steps.length}`}
            </div>
            <div className="flex flex-wrap items-center justify-end gap-x-3 gap-y-2">
              {lastStepDisabledReason && (
                <p
                  id={disabledReasonId}
                  className="text-sm text-muted-foreground"
                >
                  {lastStepDisabledReason}
                </p>
              )}
              <div className="flex gap-2">
                {!isSingleStep && (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => api?.scrollPrev()}
                    disabled={isFirst}
                  >
                    <ChevronLeft className="mr-1 h-4 w-4" />
                    Back
                  </Button>
                )}
                {isLast && lastStepAction && (
                  <Button
                    size="sm"
                    disabled={lastStepAction.disabled || lastStepAction.loading}
                    aria-describedby={
                      lastStepDisabledReason ? disabledReasonId : undefined
                    }
                    onClick={lastStepAction.onClick}
                  >
                    {lastStepAction.label}
                  </Button>
                )}
                {isLast && !lastStepAction && (
                  <Button size="sm" onClick={guard.requestClose}>
                    Close
                  </Button>
                )}
                {!isSingleStep && !isLast && (
                  <Button
                    size="sm"
                    onClick={() => api?.scrollNext()}
                    disabled={canProceed ? !canProceed(current) : false}
                  >
                    Next
                    <ChevronRight className="ml-1 h-4 w-4" />
                  </Button>
                )}
              </div>
            </div>
          </div>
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
