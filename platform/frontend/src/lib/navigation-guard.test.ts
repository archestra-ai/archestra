import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { navigationGuard } from "./navigation-guard";

describe("navigationGuard", () => {
  let deactivate: (() => void) | undefined;
  beforeEach(() => {
    window.history.replaceState(null, "", "/settings/appearance/branding");
  });
  afterEach(async () => {
    deactivate?.();
    deactivate = undefined;
    // Without the Navigation API (jsdom has none) a guard that ends steps off
    // its history entry, and the step lands a task later: let it land here,
    // not in the next test.
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  it("goes straight on when no page holds unsaved edits", () => {
    const proceed = vi.fn();
    navigationGuard.request("/settings/users", proceed);
    expect(proceed).toHaveBeenCalledTimes(1);
  });

  // The settings section list on a narrow screen and the new-chat shortcut
  // call router.push; neither is a link, so the link guard never saw them.
  it("asks before a programmatic navigation leaves the edited page, and goes on only after the answer", () => {
    const ask = vi.fn();
    deactivate = navigationGuard.activate({ ask });
    const proceed = vi.fn();

    navigationGuard.request("/settings/users", proceed);

    expect(proceed).not.toHaveBeenCalled();
    expect(ask).toHaveBeenCalledTimes(1);
    // "Discard changes": the navigation runs, and the guard, still active
    // because the form is still edited, does not ask about it again.
    const discard = ask.mock.calls[0][0] as () => void;
    proceed.mockImplementation(() =>
      navigationGuard.request("/settings/users", vi.fn()),
    );
    discard();
    expect(proceed).toHaveBeenCalledTimes(1);
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it("does not ask about a navigation that keeps the form on screen", () => {
    const ask = vi.fn();
    deactivate = navigationGuard.activate({
      ask,
      keepsEdits: (pathname) => pathname.startsWith("/settings/appearance"),
    });
    const proceed = vi.fn();

    // Another query on the same page, a sub-page of the same form, and a
    // page outside the app (the browser's own prompt covers that one).
    navigationGuard.request("/settings/appearance/branding?page=2", proceed);
    navigationGuard.request("/settings/appearance/chat", proceed);
    navigationGuard.request("https://example.com/docs", proceed);

    expect(proceed).toHaveBeenCalledTimes(3);
    expect(ask).not.toHaveBeenCalled();
  });

  it("lets the page navigate by its own decision without asking", () => {
    const ask = vi.fn();
    deactivate = navigationGuard.activate({ ask });
    const proceed = vi.fn();

    navigationGuard.runUnguarded(() =>
      navigationGuard.request("/settings/users", proceed),
    );

    expect(proceed).toHaveBeenCalledTimes(1);
    expect(ask).not.toHaveBeenCalled();
  });

  // Back used to leave at once and the edit was gone.
  describe("without the Navigation API", () => {
    const nextPopState = () =>
      new Promise((resolve) =>
        window.addEventListener("popstate", resolve, { once: true }),
      );

    it("keeps the edited page on screen when Back is pressed, as often as it is pressed, and leaves on discard", async () => {
      window.history.replaceState(null, "", "/settings/users");
      window.history.pushState(
        { router: "state" },
        "",
        "/settings/appearance/branding",
      );
      const ask = vi.fn();
      deactivate = navigationGuard.activate({ ask });
      // The router's own state travels with the page's second entry.
      expect(window.history.state).toMatchObject({ router: "state" });

      for (const presses of [1, 2]) {
        const landed = nextPopState();
        window.history.back();
        await landed;
        // Still the page with the form, and the question is up.
        expect(window.location.pathname).toBe("/settings/appearance/branding");
        expect(ask).toHaveBeenCalledTimes(presses);
      }

      // "Discard changes" goes where Back was going.
      const left = nextPopState();
      (ask.mock.calls[1][0] as () => void)();
      await left;
      expect(window.location.pathname).toBe("/settings/users");
      expect(ask).toHaveBeenCalledTimes(2);
    });

    it("gives Back its usual meaning again once the edits are saved or reverted", async () => {
      window.history.replaceState(null, "", "/settings/users");
      window.history.pushState(null, "", "/settings/appearance/branding");
      const ask = vi.fn();
      const saved = navigationGuard.activate({ ask });

      let landed = nextPopState();
      saved();
      await landed;
      expect(window.location.pathname).toBe("/settings/appearance/branding");

      landed = nextPopState();
      window.history.back();
      await landed;
      expect(window.location.pathname).toBe("/settings/users");
      expect(ask).not.toHaveBeenCalled();
    });
  });

  it("keeps asking for a page that still has edits when another guard on it is done", () => {
    const first = vi.fn();
    const second = vi.fn();
    deactivate = navigationGuard.activate({ ask: first });
    const secondDone = navigationGuard.activate({ ask: second });

    navigationGuard.request("/settings/users", vi.fn());
    expect(second).toHaveBeenCalledTimes(1);

    secondDone();
    navigationGuard.request("/settings/users", vi.fn());
    expect(first).toHaveBeenCalledTimes(1);
  });

  // Chrome, Edge and current Firefox and Safari announce a traversal before
  // it happens and let it be cancelled.
  describe("with the Navigation API", () => {
    const traverseTo = vi.fn(() => ({ committed: Promise.resolve() }));
    const navigation = Object.assign(new EventTarget(), { traverseTo });
    const traversal = (url: string, cancelable = true) =>
      Object.assign(new Event("navigate", { cancelable }), {
        navigationType: "traverse",
        destination: { url, sameDocument: true, key: `entry-of-${url}` },
      });
    beforeEach(() => {
      traverseTo.mockClear();
      vi.stubGlobal("navigation", navigation);
    });

    it("cancels Back from an edited page, and takes the step again on discard", () => {
      const ask = vi.fn();
      deactivate = navigationGuard.activate({ ask });

      const back = traversal("http://localhost/settings/users");
      navigation.dispatchEvent(back);

      expect(back.defaultPrevented).toBe(true);
      expect(ask).toHaveBeenCalledTimes(1);
      (ask.mock.calls[0][0] as () => void)();
      expect(traverseTo).toHaveBeenCalledWith(
        "entry-of-http://localhost/settings/users",
      );
      // The step the guard takes itself is not asked about.
      const repeated = traversal("http://localhost/settings/users");
      navigation.dispatchEvent(repeated);
      expect(repeated.defaultPrevented).toBe(false);
      expect(ask).toHaveBeenCalledTimes(1);
    });

    it("lets a traversal through that keeps the form, or that the browser will not cancel", () => {
      const ask = vi.fn();
      deactivate = navigationGuard.activate({
        ask,
        keepsEdits: (pathname) => pathname.startsWith("/settings/appearance"),
      });

      for (const event of [
        traversal("http://localhost/settings/appearance/branding?page=2"),
        traversal("http://localhost/settings/appearance/chat"),
        traversal("http://localhost/settings/users", false),
      ]) {
        navigation.dispatchEvent(event);
        expect(event.defaultPrevented).toBe(false);
      }
      expect(ask).not.toHaveBeenCalled();
    });
  });
});
