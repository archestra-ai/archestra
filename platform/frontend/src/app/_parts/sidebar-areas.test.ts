// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  areaForPath,
  sidebarAreaFor,
  SidebarAreaMemory,
} from "./sidebar-areas";

describe("areaForPath", () => {
  it.each([
    ["/chat", "chat"],
    ["/chat/abc", "chat"],
    ["/projects/1", "chat"],
    ["/projects", "chat"],
    ["/apps", "chat"],
    ["/agents/1", "main"],
    ["/mcp/registry", "main"],
    ["/llm/proxy/virtual-keys", "main"],
    ["/knowledge/files", "settings"],
    ["/logs", "settings"],
    ["/llm/logs/1", "settings"],
    ["/audit/logs", "settings"],
    ["/connection", "main"],
    ["/hand-offs", "main"],
    ["/guardrails", "main"],
    ["/openappa/policy", "settings"],
    ["/settings", "settings"],
    ["/settings/appearance/branding", "settings"],
  ])("puts %s in %s", (pathname, area) => {
    expect(areaForPath(pathname)).toBe(area);
  });

  it("has no opinion on pages outside the lists", () => {
    expect(areaForPath("/account")).toBeNull();
    expect(areaForPath("/")).toBeNull();
    // A name prefix is not the area.
    expect(areaForPath("/settingsx")).toBeNull();
    expect(areaForPath("/chatter")).toBeNull();
  });
});

describe("areaForPath for Dreamer", () => {
  it("puts its settings tab, not its other tabs, in settings", () => {
    const at = (tab: string) =>
      areaForPath("/nocturne", new URLSearchParams({ tab }));
    expect(at("settings")).toBe("settings");
    expect(at("insights")).toBe("main");
  });
});

describe("sidebarAreaFor", () => {
  it("keeps a record opened from a registry in settings", () => {
    const at = (last: "main" | "chat" | "settings" | null) =>
      sidebarAreaFor({ pathname: "/agents/agent-1", last });
    expect(at("settings")).toBe("settings");
    expect(at("main")).toBe("main");
    expect(at("chat")).toBe("main");
    expect(at(null)).toBe("main");
  });

  it("leaves settings for My assets itself", () => {
    expect(sidebarAreaFor({ pathname: "/agents", last: "settings" })).toBe(
      "main",
    );
  });
});

describe("SidebarAreaMemory", () => {
  const storage = () => {
    const values = new Map<string, string>();
    return {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => void values.set(key, value),
    };
  };

  it("remembers each area's last page and list scroll on its own", () => {
    const memory = new SidebarAreaMemory(storage());
    memory.rememberPage("main", "/agents/1?tab=tools");
    memory.rememberScroll("main", 240);
    memory.rememberPage("settings", "/settings/roles");
    expect(memory.lastPage("main")).toBe("/agents/1?tab=tools");
    expect(memory.scrollTop("main")).toBe(240);
    expect(memory.lastPage("settings")).toBe("/settings/roles");
    expect(memory.scrollTop("settings")).toBe(0);
  });

  it("survives a reload of the tab and remembers the last area", () => {
    const shared = storage();
    new SidebarAreaMemory(shared).rememberArea("settings");
    expect(new SidebarAreaMemory(shared).lastArea()).toBe("settings");
  });

  it("forgets quietly when storage is unusable", () => {
    const memory = new SidebarAreaMemory({
      getItem: () => "{not json",
      setItem: () => {
        throw new Error("blocked");
      },
    });
    expect(memory.lastPage("main")).toBeNull();
    expect(() => memory.rememberPage("main", "/agents")).not.toThrow();
  });
});
