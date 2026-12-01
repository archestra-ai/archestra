import { act, fireEvent, render, screen } from "@testing-library/react";
import { toast } from "sonner";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Dialog, DialogContent, DialogTitle } from "./dialog";
import { Toaster } from "./sonner";

function renderDialog(
  onScroll?: (event: React.UIEvent<HTMLDivElement>) => void,
) {
  render(
    <Dialog open>
      <DialogContent onScroll={onScroll}>
        <DialogTitle>Edit connector</DialogTitle>
        <p>Body</p>
      </DialogContent>
    </Dialog>,
  );
  return screen.getByRole("dialog");
}

describe("DialogContent", () => {
  // DialogContent is deliberately a scrollport (`overflow-hidden`) so the
  // sticky footer resolves against it. That also makes it programmatically
  // scrollable with no scrollbar to undo it: a `scrollIntoView()` anywhere in
  // the body drags this element along, pushing the header off the top and
  // leaving the footer stranded above dead space, permanently. The body has
  // its own scroll container, so this one must stay at the origin.
  it("snaps back to the origin when something scrolls it", () => {
    const content = renderDialog();

    content.scrollTop = 159;
    content.scrollLeft = 40;
    fireEvent.scroll(content);

    expect(content.scrollTop).toBe(0);
    expect(content.scrollLeft).toBe(0);
  });

  it("still forwards the scroll event to a caller's handler", () => {
    const onScroll = vi.fn();
    const content = renderDialog(onScroll);

    content.scrollTop = 80;
    fireEvent.scroll(content);

    expect(onScroll).toHaveBeenCalledTimes(1);
    expect(content.scrollTop).toBe(0);
  });

  it("suppresses the browser focus outline on the dialog container so sticky footers do not step the border", () => {
    const content = renderDialog();
    expect(content).toHaveClass("outline-none");
  });

  // Toasts render at the end of <body>, outside the dialog. Closing one (or
  // using its Undo) is a click outside as far as Radix can tell, and used to
  // close the dialog and drop the form behind it.
  // (A real toast from the real toaster: the rule must hold for whatever
  // elements the toast library draws, also after an upgrade of it.)
  describe("with a toast on screen", () => {
    afterEach(() => {
      act(() => {
        toast.dismiss();
      });
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    });

    async function renderDialogAndToast() {
      // sonner asks for the system colour scheme, and captures the pointer
      // on a toast that is pressed; jsdom has neither.
      vi.stubGlobal("matchMedia", (query: string) =>
        Object.assign(new EventTarget(), {
          matches: false,
          media: query,
          onchange: null,
          addListener: () => {},
          removeListener: () => {},
        }),
      );
      Object.defineProperty(Element.prototype, "setPointerCapture", {
        value: () => {},
        configurable: true,
      });
      const onOpenChange = vi.fn();
      render(
        <>
          <Dialog open onOpenChange={onOpenChange}>
            <DialogContent>
              <DialogTitle>Create team</DialogTitle>
            </DialogContent>
          </Dialog>
          <Toaster />
          <button type="button">Elsewhere</button>
        </>,
      );
      act(() => {
        toast.error("Team name is required");
      });
      await screen.findByText("Team name is required");
      return onOpenChange;
    }

    // Radix starts listening for outside clicks one tick after mount.
    const radixReady = () => new Promise((resolve) => setTimeout(resolve, 0));

    it("stays open when the toast is clicked", async () => {
      const onOpenChange = await renderDialogAndToast();
      await radixReady();

      fireEvent.pointerDown(screen.getByText("Team name is required"));
      fireEvent.pointerDown(
        screen.getByRole("button", { name: "Close toast" }),
      );

      expect(onOpenChange).not.toHaveBeenCalled();
    });

    it("still closes on a click anywhere else outside", async () => {
      const onOpenChange = await renderDialogAndToast();
      await radixReady();

      fireEvent.pointerDown(screen.getByText("Elsewhere"));

      expect(onOpenChange).toHaveBeenCalledWith(false);
    });
  });
});
