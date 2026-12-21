// @vitest-environment node
import { describe, expect, it } from "vitest";
import { areaForPath, SidebarAreaMemory } from "./sidebar-areas";

describe("areaForPath", () => {
  it.each([
    ["/chat", "chat"],
    ["/chat/abc", "chat"],
    ["/projects/1", "chat"],
    ["/apps", "chat"],
    ["/agents/1", "studio"],
    ["/mcp/registry", "studio"],
    ["/llm/proxy/virtual-keys", "studio"],
    ["/knowledge/files", "studio"],
    ["/logs", "studio"],
    ["/settings", "settings"],
    ["/settings/appearance/branding", "settings"],
  ])("puts %s in %s", (pathname, area) => {
    expect(areaForPath(pathname)).toBe(area);
  });

  it("has no opinion on pages outside the three areas", () => {
    expect(areaForPath("/account")).toBeNull();
    expect(areaForPath("/connection")).toBeNull();
    expect(areaForPath("/")).toBeNull();
    // A name prefix is not the area.
    expect(areaForPath("/settingsx")).toBeNull();
    expect(areaForPath("/chatter")).toBeNull();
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
    memory.rememberPage("studio", "/agents/1?tab=tools");
    memory.rememberScroll("studio", 240);
    memory.rememberPage("settings", "/settings/roles");
    expect(memory.lastPage("studio")).toBe("/agents/1?tab=tools");
    expect(memory.scrollTop("studio")).toBe(240);
    expect(memory.lastPage("settings")).toBe("/settings/roles");
    expect(memory.scrollTop("settings")).toBe(0);
    expect(memory.lastPage("chat")).toBeNull();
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
    expect(memory.lastPage("studio")).toBeNull();
    expect(() => memory.rememberPage("studio", "/agents")).not.toThrow();
  });
});
