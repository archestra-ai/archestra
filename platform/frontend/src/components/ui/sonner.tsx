"use client";

import { useTheme } from "next-themes";
import { useEffect } from "react";
import { Toaster as Sonner, type ToasterProps, toast, useSonner } from "sonner";
import {
  TOAST_REGION_SLOT,
  useModalLayerOpen,
  useToastPlacement,
} from "@/components/ui/toast-layer";

const Toaster = ({ ...props }: ToasterProps) => {
  const { theme = "system" } = useTheme();
  // Wide dialogs and sheets keep their buttons in the bottom-right corner,
  // where toasts normally sit. While one is open, toasts go to a place it
  // leaves free, and to its top edge when there is none.
  const { position, crowded } = useToastPlacement();
  const layerOpen = useModalLayerOpen();
  useOneToastPerMessage();

  return (
    // The app's own element around the toasts: what a dialog asks about to
    // tell a click on a toast from a click outside, and where the toasts are
    // measured (`toast-layer.ts`). `contents`: it takes no part in layout.
    <div data-slot={TOAST_REGION_SLOT} className="contents">
      <Sonner
        theme={theme as ToasterProps["theme"]}
        className="toaster group"
        position={position}
        closeButton
        // Sharing the top edge of a dialog: one toast high (the rest peek out
        // behind it and open on hover), so the stack does not grow down over
        // the dialog's first field.
        expand={!crowded}
        // The free place beside a layer or sticky footer is sized for three toasts.
        visibleToasts={layerOpen || position !== "bottom-right" ? 3 : 5}
        toastOptions={{
          duration: 6000,
          // On a phone a toast spans the screen, and the dialog's close
          // button sits in the top-right corner under it. Stop short of that
          // corner.
          className: crowded ? "max-[600px]:!w-[calc(100%-5.5rem)]" : undefined,
        }}
        style={
          {
            "--normal-bg": "var(--popover)",
            "--normal-text": "var(--popover-foreground)",
            "--normal-border": "var(--border)",
            // An open modal dialog turns pointer events off on <body>; without
            // this a toast's action (Undo) inherits that and the click lands
            // on the dialog's overlay, closing it instead.
            pointerEvents: "auto",
          } as React.CSSProperties
        }
        {...props}
      />
    </div>
  );
};

/**
 * The same message raised again replaces the one on screen instead of
 * stacking under it: three clicks on a button that answers "Team name is
 * required" show one toast, with its time started over, not three.
 */
function useOneToastPerMessage() {
  const { toasts } = useSonner();
  useEffect(() => {
    const shown = new Set<string>();
    // Newest first, so the copy that stays is the one just raised.
    for (const item of toasts) {
      if (typeof item.title !== "string") continue;
      if (
        item.description !== undefined &&
        typeof item.description !== "string"
      )
        continue;
      if (item.type === "loading") continue;
      const message = `${item.type ?? ""}\n${item.title}\n${item.description ?? ""}`;
      if (shown.has(message)) toast.dismiss(item.id);
      else shown.add(message);
    }
  }, [toasts]);
}

export { Toaster };
