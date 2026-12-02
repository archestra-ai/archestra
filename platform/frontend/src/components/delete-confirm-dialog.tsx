import { useEffect, useId, useRef, useState } from "react";
import { FormDialog } from "@/components/form-dialog";
import { Button, type ButtonProps } from "@/components/ui/button";
import {
  DialogBody,
  DialogForm,
  DialogStickyFooter,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { isImeComposing } from "@/lib/utils/ime";

type DeleteConfirmDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: string | React.ReactNode;
  isPending: boolean;
  onConfirm: () => unknown;
  confirmLabel?: string;
  pendingLabel?: string;
  confirmDisabled?: boolean;
  allowCancelWhilePending?: boolean;
  returnFocusRef?: React.RefObject<HTMLElement | null>;
  /**
   * Defaults to the destructive red this dialog is named for. Reusable by
   * confirmations that are merely irreversible-looking rather than destructive,
   * where red would overstate what the action does.
   */
  confirmVariant?: ButtonProps["variant"];
  /**
   * Text the user must type before confirming, for removals that are hard to
   * undo outside the app — so a stray click cannot delete the wrong thing.
   */
  confirmationPhrase?: string;
  /**
   * Keeps the confirm button disabled for this long after the dialog opens,
   * so a notice about what else goes with the removal gets read first.
   */
  confirmDelayMs?: number;
};

export function DeleteConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  isPending,
  onConfirm,
  confirmLabel = "Delete",
  pendingLabel = "Deleting...",
  confirmDisabled = false,
  allowCancelWhilePending = false,
  returnFocusRef,
  confirmVariant = "destructive",
  confirmationPhrase,
  confirmDelayMs,
}: DeleteConfirmDialogProps) {
  const inputId = useId();
  const [typed, setTyped] = useState("");
  useEffect(() => {
    if (!open) setTyped("");
  }, [open]);
  const [coolingDown, setCoolingDown] = useState(false);
  useEffect(() => {
    if (!open || !confirmDelayMs) {
      setCoolingDown(false);
      return;
    }
    setCoolingDown(true);
    const timer = setTimeout(() => setCoolingDown(false), confirmDelayMs);
    return () => clearTimeout(timer);
  }, [open, confirmDelayMs]);
  const [confirmMinWidth, setConfirmMinWidth] = useState<number | undefined>(
    undefined,
  );
  useEffect(() => {
    if (!open) setConfirmMinWidth(undefined);
  }, [open]);

  // Keep the open copy and pending button state latched through the dialog's
  // exit animation so clearing the target item or settling the mutation on
  // close never flashes `Delete ""?` or bounces `Deleting...` back to `Delete`.
  const latchedCopyRef = useRef({
    title,
    description,
    confirmLabel,
    pendingLabel,
  });
  if (open) {
    latchedCopyRef.current = {
      title,
      description,
      confirmLabel,
      pendingLabel,
    };
  }
  const wasPendingWhileOpenRef = useRef(false);
  if (open && isPending) {
    wasPendingWhileOpenRef.current = true;
  } else if (open && !isPending) {
    wasPendingWhileOpenRef.current = false;
  }
  const effectivePending =
    isPending || (!open && wasPendingWhileOpenRef.current);
  const displayed = open
    ? { title, description, confirmLabel, pendingLabel }
    : latchedCopyRef.current;

  const blocked =
    effectivePending ||
    confirmDisabled ||
    coolingDown ||
    (confirmationPhrase !== undefined && typed.trim() !== confirmationPhrase);

  const confirm = () => {
    if (!blocked) onConfirm();
  };

  const cancelLocked = effectivePending && !allowCancelWhilePending;

  return (
    <FormDialog
      open={open}
      onOpenChange={(next) => {
        if (!cancelLocked) onOpenChange(next);
      }}
      title={displayed.title}
      description={displayed.description}
      size="small"
      isDirty={false}
      returnFocusRef={returnFocusRef}
    >
      <DialogForm
        className="flex min-h-0 flex-1 flex-col"
        onKeyDown={(event) => {
          if (
            event.key === "Enter" &&
            (event.repeat || isImeComposing(event))
          ) {
            event.preventDefault();
          }
        }}
        onSubmit={(event) => event.preventDefault()}
      >
        {confirmationPhrase !== undefined && (
          <DialogBody className="flex flex-col gap-2">
            <Label htmlFor={inputId}>
              <span>
                Type <span className="font-mono">{confirmationPhrase}</span> to
                confirm
              </span>
            </Label>
            <Input
              id={inputId}
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              autoFocus
            />
          </DialogBody>
        )}
        <DialogStickyFooter className="mt-0 border-t-0 shadow-none">
          <Button
            type="button"
            variant="outline"
            disabled={cancelLocked}
            onClick={() => onOpenChange(false)}
          >
            Cancel
          </Button>
          <Button
            type="button"
            variant={confirmVariant}
            disabled={blocked}
            style={
              effectivePending && confirmMinWidth
                ? { minWidth: confirmMinWidth }
                : undefined
            }
            // `isPending` reaches this button one render after the click
            // that started the request, and the second click of a double
            // click lands inside that gap: the removal was sent twice, and
            // the repeat came back "not found" for one that had just worked.
            // The browser counts the clicks of a double click, so the second
            // is refused by its count, with no timer to guess the gap.
            onClick={(event) => {
              if (event.detail > 1) return;
              if (!blocked) {
                setConfirmMinWidth(
                  event.currentTarget.offsetWidth || undefined,
                );
              }
              confirm();
            }}
          >
            {effectivePending ? displayed.pendingLabel : displayed.confirmLabel}
          </Button>
        </DialogStickyFooter>
      </DialogForm>
    </FormDialog>
  );
}
