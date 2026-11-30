// @vitest-environment node
import { describe, expect, it } from "vitest";
import { chooseToastPlacement, roomForToasts } from "./toast-layer";

const desktop = { width: 1440, height: 900 };
const phone = { width: 390, height: 844 };

/** A box centred in the viewport, as dialogs are. */
const centred = (
  viewport: { width: number; height: number },
  width: number,
  height: number,
) => ({
  left: (viewport.width - width) / 2,
  right: (viewport.width + width) / 2,
  top: (viewport.height - height) / 2,
  bottom: (viewport.height + height) / 2,
});

describe("chooseToastPlacement", () => {
  it("keeps the usual corner when nothing is open", () => {
    expect(chooseToastPlacement({ viewport: desktop, layers: [] })).toEqual({
      position: "bottom-right",
      crowded: false,
    });
  });

  // A toast on screen must not jump when a dialog opens that is nowhere
  // near it.
  it("keeps the usual corner beside a narrow dialog", () => {
    expect(
      chooseToastPlacement({
        viewport: desktop,
        layers: [centred(desktop, 512, 810)],
      }),
    ).toEqual({ position: "bottom-right", crowded: false });
  });

  // The audit event sheet keeps "Previous event" and "Next event" along its
  // top edge: a toast at the top centre covered them.
  it("moves to the left of a sheet that fills the right side", () => {
    expect(
      chooseToastPlacement({
        viewport: desktop,
        layers: [{ left: 600, right: 1440, top: 0, bottom: 900 }],
      }),
    ).toEqual({ position: "bottom-left", crowded: false });
  });

  it("goes above a wide dialog that is short enough to leave room there", () => {
    expect(
      chooseToastPlacement({
        viewport: desktop,
        layers: [{ left: 100, right: 1340, top: 360, bottom: 900 }],
      }),
    ).toEqual({ position: "top-right", crowded: false });
  });

  it("shares the top edge of a dialog that reaches every corner", () => {
    expect(
      chooseToastPlacement({
        viewport: desktop,
        layers: [centred(desktop, 1100, 810)],
      }),
    ).toEqual({ position: "top-center", crowded: true });
    // On a phone a toast spans the screen, so any dialog is under it.
    expect(
      chooseToastPlacement({
        viewport: phone,
        layers: [centred(phone, 358, 700)],
      }),
    ).toEqual({ position: "top-center", crowded: true });
  });

  it("counts every open layer, such as a confirmation over a sheet", () => {
    expect(
      chooseToastPlacement({
        viewport: desktop,
        layers: [
          { left: 600, right: 1440, top: 0, bottom: 900 },
          { left: 0, right: 500, top: 500, bottom: 900 },
        ],
      }),
    ).toEqual({ position: "top-left", crowded: false });
  });

  it("treats a layer that has no size yet as covering everything", () => {
    expect(
      chooseToastPlacement({
        viewport: desktop,
        layers: [{ left: 0, right: 0, top: 0, bottom: 0 }],
      }),
    ).toEqual({ position: "top-center", crowded: true });
  });

  it("moves toasts above a phone floating save bar or wizard footer at the bottom", () => {
    expect(
      chooseToastPlacement({
        viewport: phone,
        layers: [{ left: 16, right: 374, top: 754, bottom: 828 }],
      }),
    ).toEqual({ position: "top-right", crowded: false });
    expect(
      chooseToastPlacement({
        viewport: desktop,
        layers: [{ left: 200, right: 1240, top: 830, bottom: 900 }],
      }),
    ).toEqual({ position: "top-right", crowded: false });
  });
});

describe("roomForToasts", () => {
  /** One toast along the top edge of a phone screen. */
  const toast = { left: 16, top: 16, right: 318, bottom: 70 };
  const closeButton = { left: 350, top: 79, right: 366, bottom: 95 };

  it("asks for nothing when no toast is on screen", () => {
    expect(
      roomForToasts({
        toasts: null,
        layer: { left: 0, top: 0, right: 390, bottom: 844 },
        controls: [{ left: 9, top: 8, right: 41, bottom: 40 }],
      }),
    ).toBe(0);
  });

  // The usual dialog: a title under the toast, the close button beside it,
  // the first field well below.
  it("leaves a layer alone when the toast covers none of its controls", () => {
    expect(
      roomForToasts({
        toasts: toast,
        layer: { left: 0, top: 63, right: 390, bottom: 780 },
        controls: [
          closeButton,
          { left: 17, top: 148, right: 373, bottom: 184 },
        ],
      }),
    ).toBe(0);
  });

  // The audit event sheet on a phone: "Previous event" and "Next event" sit
  // in its top-left corner, where the toast lands.
  it("moves the layer's top edge below the toast when a control is under it", () => {
    expect(
      roomForToasts({
        toasts: toast,
        layer: { left: 0, top: 0, right: 390, bottom: 844 },
        controls: [
          { left: 9, top: 8, right: 41, bottom: 40 },
          { left: 45, top: 8, right: 77, bottom: 40 },
        ],
      }),
    ).toBe(78);
  });

  // A long message, or the stack opened under the pointer, reaches further
  // down: onto the section selector of a dialog that starts lower.
  it("counts from where the layer starts, and keeps a gap below the toasts", () => {
    expect(
      roomForToasts({
        toasts: { ...toast, bottom: 244 },
        layer: { left: 0, top: 63, right: 390, bottom: 780 },
        controls: [
          closeButton,
          { left: 17, top: 148, right: 373, bottom: 184 },
        ],
      }),
    ).toBe(244 + 8 - 63);
    // A control the gap alone would touch counts too.
    expect(
      roomForToasts({
        toasts: toast,
        layer: { left: 0, top: 0, right: 390, bottom: 844 },
        controls: [{ left: 17, top: 74, right: 373, bottom: 110 }],
      }),
    ).toBe(78);
  });
});
