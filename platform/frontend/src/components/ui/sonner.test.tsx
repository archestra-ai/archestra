import { act, render, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Dialog, DialogContent, DialogTitle } from "./dialog";
import { Sheet, SheetContent, SheetTitle } from "./sheet";
import { Toaster } from "./sonner";

const toasterSide = () =>
  document
    .querySelector("[data-sonner-toaster]")
    ?.getAttribute("data-y-position");

describe("Toaster", () => {
  beforeEach(() => {
    // sonner asks for the system colour scheme.
    vi.stubGlobal("matchMedia", (query: string) =>
      Object.assign(new EventTarget(), {
        matches: false,
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
      }),
    );
  });
  afterEach(async () => {
    act(() => {
      toast.dismiss();
    });
    // sonner unmounts a dismissed toast on a 200 ms timer. Wait for it, or
    // the timer fires after this file's jsdom is gone and fails the run with
    // "window is not defined".
    await waitFor(() =>
      expect(document.querySelector("[data-sonner-toast]")).toBeNull(),
    );
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  // Wide dialogs and sheets keep their buttons bottom-right, where toasts
  // sit. An error toast used to cover Save and Cancel until it expired.
  // (Which place is free is `chooseToastPlacement`'s decision, tested on its
  // own; a dialog that cannot be measured, as here, is taken to cover every
  // corner.)
  it("shows toasts at the top while a dialog is open and in the corner otherwise", async () => {
    const view = (open: boolean) => (
      <>
        <Toaster />
        <Dialog open={open}>
          <DialogContent>
            <DialogTitle>Create team</DialogTitle>
          </DialogContent>
        </Dialog>
      </>
    );
    const { rerender } = render(view(true));
    act(() => {
      toast.error("Team name is required");
    });
    await waitFor(() => expect(toasterSide()).toBe("top"));

    rerender(view(false));
    await waitFor(() => expect(toasterSide()).toBe("bottom"));
  });

  it("does the same for a sheet", async () => {
    render(
      <>
        <Toaster />
        <Sheet open>
          <SheetContent>
            <SheetTitle>Filters</SheetTitle>
          </SheetContent>
        </Sheet>
      </>,
    );
    act(() => {
      toast.error("Could not save");
    });
    await waitFor(() => expect(toasterSide()).toBe("top"));
  });

  // On a phone the audit event sheet fills the screen and keeps "Previous
  // event" in its top-left corner, exactly where the toast then lands.
  it("moves a layer's control out from under the toast, and back when the toast is gone", async () => {
    vi.stubGlobal("innerWidth", 390);
    vi.stubGlobal("innerHeight", 844);
    const boxOf = (element: Element): [number, number, number, number] => {
      if (element.matches("li")) return [16, 16, 302, 54];
      if (element.matches('[data-slot="sheet-content"]'))
        return [0, 0, 390, 844];
      if (element.textContent === "Previous event") return [9, 8, 32, 32];
      return [0, 0, 0, 0];
    };
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(
      function (this: Element) {
        const [x, y, width, height] = boxOf(this);
        return new DOMRect(x, y, width, height);
      },
    );
    render(
      <>
        <Toaster />
        <Sheet open>
          <SheetContent>
            <SheetTitle>Signed in</SheetTitle>
            <button type="button">Previous event</button>
          </SheetContent>
        </Sheet>
      </>,
    );
    const sheet = document.querySelector<HTMLElement>(
      '[data-slot="sheet-content"]',
    );
    act(() => {
      toast.error("Couldn't copy the link");
    });
    // 16 + 54 for the toast, and 8 of air under it.
    await waitFor(() => expect(sheet?.style.marginTop).toBe("78px"));
    expect(sheet?.style.maxHeight).toBe("766px");

    act(() => {
      toast.dismiss();
    });
    await waitFor(() => expect(sheet?.style.marginTop).toBe(""));
    expect(sheet?.style.maxHeight).toBe("");
  });

  // Three clicks on "Create Team" with no name stacked three copies of
  // "Team name is required", the third one over the field it was about.
  it("shows a message raised again once, and different messages each", async () => {
    render(<Toaster />);
    const shown = () =>
      Array.from(document.querySelectorAll("[data-sonner-toast]"))
        .filter((element) => element.getAttribute("data-removed") !== "true")
        .map((element) => element.querySelector("[data-title]")?.textContent);

    act(() => {
      toast.error("Team name is required");
    });
    act(() => {
      toast.error("Team name is required");
    });
    act(() => {
      toast.error("Team name is required");
    });
    await waitFor(() => expect(shown()).toEqual(["Team name is required"]));

    act(() => {
      toast.error("Could not save");
      toast.success("Team name is required");
    });
    await waitFor(() =>
      expect(shown().sort()).toEqual([
        "Could not save",
        "Team name is required",
        "Team name is required",
      ]),
    );
  });
});
