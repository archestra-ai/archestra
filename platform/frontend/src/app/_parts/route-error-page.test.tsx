import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useLayoutEffect, useState } from "react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { errorReporting } from "@/lib/error-reporting";
import { NotFoundError } from "@/lib/navigation";
import { reportRouteError, RouteErrorPage } from "./route-error-page";

vi.mock("@/lib/error-reporting", () => ({
  errorReporting: { captureException: vi.fn() },
}));

afterEach(() => vi.clearAllMocks());

describe("route error reporting", () => {
  it("reports a render failure once with the failing component's stack", async () => {
    function BrokenPage(): never {
      throw new Error("Synthetic render failure");
    }

    renderRoute({ Component: BrokenPage });

    expect(await screen.findByText("This page failed to load")).toBeVisible();
    await waitFor(() =>
      expect(errorReporting.captureException).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ message: "Synthetic render failure" }),
        { extra: { componentStack: expect.stringContaining("BrokenPage") } },
      ),
    );
  });

  it("reports a commit-time DOM failure with its component stack, but not healthy interactions", async () => {
    function BrokenCommit() {
      useLayoutEffect(() => {
        document
          .createElement("div")
          .removeChild(document.createElement("span"));
      }, []);
      return null;
    }
    function InteractivePage() {
      const [broken, setBroken] = useState(false);
      return broken ? (
        <BrokenCommit />
      ) : (
        <button type="button" onClick={() => setBroken(true)}>
          Trigger synthetic failure
        </button>
      );
    }

    renderRoute({ Component: InteractivePage });
    expect(errorReporting.captureException).not.toHaveBeenCalled();
    fireEvent.click(
      screen.getByRole("button", { name: "Trigger synthetic failure" }),
    );

    expect(await screen.findByText("This page failed to load")).toBeVisible();
    await waitFor(() =>
      expect(errorReporting.captureException).toHaveBeenCalledExactlyOnceWith(
        expect.any(DOMException),
        { extra: { componentStack: expect.stringContaining("BrokenCommit") } },
      ),
    );
  });

  it("still reports loader failures without adding route parameters or locations", async () => {
    const failure = new Error("Synthetic loader failure");
    renderRoute({
      Component: () => null,
      loader: () => {
        throw failure;
      },
    });

    expect(await screen.findByText("This page failed to load")).toBeVisible();
    expect(errorReporting.captureException).toHaveBeenCalledExactlyOnceWith(
      failure,
      undefined,
    );
  });

  it("does not report an intentional not-found page", async () => {
    function MissingPage(): never {
      throw new NotFoundError();
    }
    renderRoute({ Component: MissingPage });

    expect(await screen.findByText("404")).toBeVisible();
    expect(errorReporting.captureException).not.toHaveBeenCalled();
  });
});

function renderRoute(route: {
  Component: () => React.ReactNode;
  loader?: () => never;
}) {
  const router = createMemoryRouter(
    [{ path: "/:item", ...route, ErrorBoundary: RouteErrorPage }],
    { initialEntries: ["/synthetic-item?private=omitted"] },
  );
  render(<RouterProvider router={router} onError={reportRouteError} />);
}
