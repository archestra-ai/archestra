import { act, render, screen } from "@testing-library/react";
import { useState } from "react";
import {
  createBrowserRouter,
  createMemoryRouter,
  RouterProvider,
} from "react-router";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type AppRouter,
  configureNavigation,
  isNavigationPending,
  usePathname,
  useRouter,
  useSearchParams,
} from "./navigation";

let router: AppRouter;
let mounts = 0;

function Probe({ name }: { name: string }) {
  router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  // Counts mounts.
  useState(() => mounts++);
  return (
    <output>
      {name} {pathname} {searchParams.toString()}
    </output>
  );
}

function renderApp(url: string) {
  window.history.replaceState(null, "", url);
  const browserRouter = createBrowserRouter([
    { path: "/chat", element: <Probe name="chat" /> },
    { path: "/chat/:id", element: <Probe name="conversation" /> },
    { path: "/list", element: <Probe name="list" /> },
  ]);
  render(<RouterProvider router={browserRouter} />);
}

const shown = () => screen.getByRole("status").textContent;

afterEach(() => {
  configureNavigation({ prefetch: () => undefined, isPending: () => false });
});

it("observes a loading destination even after its caller unmounts", async () => {
  let finishLoading: (() => void) | undefined;
  const pendingRouter = createMemoryRouter([
    { path: "/", element: <output>chat</output> },
    {
      path: "/projects",
      lazy: () =>
        new Promise((resolve) => {
          finishLoading = () =>
            resolve({ Component: () => <output>projects</output> });
        }),
    },
  ]);
  configureNavigation({
    prefetch: () => undefined,
    isPending: () => pendingRouter.state.navigation.state !== "idle",
  });
  const view = render(<RouterProvider router={pendingRouter} />);
  expect(isNavigationPending()).toBe(false);
  let navigation: Promise<void> | undefined;
  await act(async () => {
    navigation = pendingRouter.navigate("/projects");
  });
  expect(pendingRouter.state.location.pathname).toBe("/");
  expect(isNavigationPending()).toBe(true);
  view.unmount();
  expect(isNavigationPending()).toBe(true);
  await act(async () => {
    finishLoading?.();
    await navigation;
  });
  expect(pendingRouter.state.location.pathname).toBe("/projects");
  expect(isNavigationPending()).toBe(false);
  pendingRouter.dispose();
});

describe("a URL written in place", () => {
  beforeEach(() => {
    mounts = 0;
  });

  it("reaches the query string hook without a navigation", () => {
    renderApp("/list?page=1");

    act(() => window.history.replaceState(null, "", "/list?page=2&q=a"));

    expect(shown()).toBe("list /list page=2&q=a");
    expect(mounts).toBe(1);
  });

  it("gives the page another address without mounting that address's page", () => {
    renderApp("/chat");

    act(() => window.history.pushState(null, "", "/chat/abc"));

    expect(shown()).toBe("chat /chat/abc ");
    expect(mounts).toBe(1);
  });

  it("stops applying once the app navigates", async () => {
    renderApp("/chat");
    act(() => window.history.pushState(null, "", "/chat/abc"));

    await act(async () => router.push("/chat"));

    expect(shown()).toBe("chat /chat ");
    expect(window.location.pathname).toBe("/chat");
  });

  it("stops applying when the visitor goes back", async () => {
    renderApp("/list?page=1");
    act(() => window.history.pushState(null, "", "/list?page=2"));

    await act(async () => {
      const back = new Promise((resolve) =>
        window.addEventListener("popstate", resolve, { once: true }),
      );
      window.history.back();
      await back;
    });

    expect(shown()).toBe("list /list page=1");
  });
});
