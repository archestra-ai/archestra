import { act, render, screen } from "@testing-library/react";
import { useState } from "react";
import { createBrowserRouter, RouterProvider } from "react-router";
import { beforeEach, describe, expect, it } from "vitest";
import {
  type AppRouter,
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
  // biome-ignore lint/correctness/useExhaustiveDependencies: counts mounts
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
