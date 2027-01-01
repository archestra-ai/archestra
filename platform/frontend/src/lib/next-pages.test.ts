import { DOCUMENT_BOOT_GLOBAL } from "@archestra/shared/document-boot";
import { createMemoryRouter, type RouteObject } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { nextPages, sidebarPathname } from "./next-pages";

describe("redesigned pages under /next", () => {
  afterEach(() => {
    window.localStorage.clear();
    window.history.replaceState(null, "", "/");
  });

  it("sends an old page that has a /next version there, keeping its query", async () => {
    const router = await routerAt("/agents?search=bot");
    expect(where(router)).toBe("/next/agents?search=bot");
  });

  it("follows a page that moved to another path", async () => {
    const router = await routerAt("/llm/models");
    expect(where(router)).toBe("/next/llm/model-providers/models");
  });

  it("leaves pages without a /next version alone", async () => {
    const router = await routerAt("/settings/teams");
    expect(where(router)).toBe("/settings/teams");
  });

  it("opens the old page with ?old, and keeps it when its own query changes", async () => {
    const router = await routerAt("/agents/7?old");
    expect(where(router)).toBe("/agents/7?old");
    await router.navigate("/agents/7?tab=runs");
    expect(where(router)).toBe("/agents/7?tab=runs");
    await router.navigate("/agents");
    expect(where(router)).toBe("/next/agents");
  });

  it("opens Settings on its Overview", async () => {
    const router = await routerAt("/settings");
    expect(where(router)).toBe("/next/settings");
    expect(sidebarPathname("/next/settings")).toBe("/settings");
  });

  it("sends one URL of a dynamic old page to its /next page, leaving the others", async () => {
    const router = await routerAt("/settings/appearance/branding");
    expect(where(router)).toBe("/next/settings/appearance/branding");
    await router.navigate("/settings/appearance/chat");
    expect(where(router)).toBe("/settings/appearance/chat");
  });

  it("keeps the old pages for a browser that asked for them", async () => {
    window.localStorage.setItem("archestra-old-pages", "1");
    const router = await routerAt("/agents");
    expect(where(router)).toBe("/agents");
  });

  describe("old design", () => {
    /** Opens the app on `href`, as the switch does with a full page load. */
    const load = (href: string) => {
      window.history.replaceState(null, "", href);
      return routerAt(href);
    };

    it("keeps old pages everywhere, and across page loads, until switched back", async () => {
      await load("/agents?ui=old");
      expect(nextPages.isOldDesign).toBe(true);
      expect(window.location.search).toBe("");

      const router = await load("/agents");
      expect(where(router)).toBe("/agents");
      await router.navigate("/next/agents/7?tab=runs");
      expect(where(router)).toBe("/agents/7?tab=runs");

      await load("/agents?ui=new");
      expect(nextPages.isOldDesign).toBe(false);
      expect(where(await load("/agents"))).toBe("/next/agents");
    });

    it("switches to the same page in the other design, keeping its query", async () => {
      await load("/agents");
      const at = (pathname: string, search = "", hash = "") =>
        nextPages.otherDesignHref({ pathname, search, hash });
      expect(at("/next/agents/7", "?tab=runs", "#top")).toBe(
        "/agents/7?tab=runs&ui=old#top",
      );
      expect(at("/agents/7", "?old")).toBe("/agents/7?ui=old");
      expect(at("/chat/c1")).toBe("/chat/c1?ui=old");

      await load("/agents?ui=old");
      expect(at("/agents/7", "?tab=runs")).toBe(
        "/next/agents/7?tab=runs&ui=new",
      );
      expect(at("/settings/teams")).toBe("/settings/teams?ui=new");
    });

    it("opens the closest page above one the old design lacks", async () => {
      await load("/agents");
      expect(
        nextPages.otherDesignHref({
          pathname: "/next/settings/teams/t1",
          search: "?tab=members",
          hash: "",
        }),
      ).toBe("/settings/teams?ui=old");
      const router = await load("/next/settings/teams/t1?ui=old");
      expect(where(router)).toBe("/settings/teams");
    });
  });

  describe("moving everyone to one design", () => {
    const load = (
      href: string,
      designReset?: { design: "new" | "old"; at: string },
    ) => {
      window.history.replaceState(null, "", href);
      Object.assign(window, {
        [DOCUMENT_BOOT_GLOBAL]: designReset && {
          shell: { bootstrap: { organization: { designReset } } },
        },
      });
      // The `ui` choice is off the address before the router reads it.
      return routerAt(new URL(href, "http://app").pathname);
    };
    const old = { design: "old", at: "2026-01-01T00:00:00.000Z" } as const;
    const fresh = { design: "new", at: "2026-01-02T00:00:00.000Z" } as const;
    afterEach(() => {
      Reflect.deleteProperty(window, DOCUMENT_BOOT_GLOBAL);
    });

    it("is followed once, and a person's later choice stays", async () => {
      expect(where(await load("/agents", old))).toBe("/agents");
      expect(where(await load("/agents?ui=new", old))).toBe("/next/agents");
      expect(where(await load("/agents", old))).toBe("/next/agents");
    });

    it("replaces an earlier choice each time it is done", async () => {
      await load("/agents", old);
      expect(where(await load("/agents", fresh))).toBe("/next/agents");
      const again = { ...old, at: "2026-01-03T00:00:00.000Z" };
      expect(where(await load("/agents", again))).toBe("/agents");
    });

    it("asks an open page to load again only when its design changes", async () => {
      await load("/agents");
      expect(nextPages.followReset(fresh)).toBe(false);
      expect(nextPages.followReset(old)).toBe(true);
      expect(nextPages.followReset(old)).toBe(false);
      await load("/agents");
      expect(nextPages.isOldDesign).toBe(true);
    });
  });

  it("selects a /next page's sidebar item", () => {
    expect(sidebarPathname("/next/agents/7")).toBe("/agents/7");
    expect(sidebarPathname("/settings/teams")).toBe("/settings/teams");
  });
});

// === Internal helpers

function pages(): RouteObject[] {
  const page = { Component: () => null };
  return [
    { path: "agents", ...page },
    { path: "agents/:id", ...page },
    { path: "llm/models", ...page },
    { path: "settings", ...page },
    { path: "settings/appearance/:section", ...page },
    { path: "settings/teams", ...page },
    {
      children: [
        { path: "next/agents", ...page },
        { path: "next/agents/:id", ...page },
        { path: "next/llm/model-providers/models", ...page },
        { path: "next/only-new", ...page },
        { path: "next/settings", ...page },
        { path: "next/settings/teams/:id", ...page },
        { path: "next/settings/appearance/branding", ...page },
      ],
    },
  ];
}

async function routerAt(url: string) {
  const routes = pages();
  nextPages.register(routes);
  const router = createMemoryRouter(routes, { initialEntries: [url] });
  await new Promise<void>((resolve) => {
    if (router.state.initialized && router.state.navigation.state === "idle")
      return resolve();
    const stop = router.subscribe((state) => {
      if (state.initialized && state.navigation.state === "idle") {
        stop();
        resolve();
      }
    });
  });
  return router;
}

function where(router: ReturnType<typeof createMemoryRouter>) {
  const { pathname, search } = router.state.location;
  return `${pathname}${search}`;
}
