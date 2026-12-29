import { describe, expect, it } from "vitest";
import { agentActionReasons } from "./agent-action-reasons";
import {
  agentHref,
  legacyListRedirect,
  legacySectionTarget,
} from "./agent-links";
import { accessOptionsOn, accessParamsFor, parseRuntime } from "./list-filters";
import { runtimeLabel } from "./runtime-label";

describe("legacyListRedirect", () => {
  it("sends ?create=true to the New page, keeping other params", () => {
    expect(
      legacyListRedirect(new URLSearchParams("create=true&name=bot")),
    ).toBe("/next/agents/new?name=bot");
  });

  it("sends ?edit and ?view to the agent's page", () => {
    expect(legacyListRedirect(new URLSearchParams("edit=a1"))).toBe(
      "/next/agents/a1",
    );
    expect(
      legacyListRedirect(new URLSearchParams("edit=a1&openTools=true")),
    ).toBe("/next/agents/a1?openTools=true");
    expect(legacyListRedirect(new URLSearchParams("view=a2"))).toBe(
      "/next/agents/a2",
    );
  });

  it("is null without a dialog param", () => {
    expect(legacyListRedirect(new URLSearchParams("name=x"))).toBeNull();
  });
});

describe("legacySectionTarget", () => {
  it("maps old sections to a tab", () => {
    expect(legacySectionTarget("runs")).toEqual({
      tab: "runs",
      openA2a: false,
    });
    expect(legacySectionTarget("connect")).toEqual({
      tab: "overview",
      openA2a: true,
    });
    expect(legacySectionTarget("tools")).toEqual({
      tab: "overview",
      openA2a: false,
    });
    expect(legacySectionTarget(null)).toBeNull();
  });
});

describe("agentHref", () => {
  it("keeps the tab and run in the URL", () => {
    expect(agentHref("a1")).toBe("/next/agents/a1");
    expect(agentHref("a1", { tab: "runs", run: "r1" })).toBe(
      "/next/agents/a1?tab=runs&run=r1",
    );
  });
});

describe("access filter", () => {
  it("reads the options the URL has on", () => {
    expect(
      accessOptionsOn({
        access: ["mine", "shared", "org"],
        builtIn: true,
        builtInOnly: false,
      }),
    ).toEqual(["mine", "shared", "builtIn"]);
    expect(
      accessOptionsOn({ access: [], builtIn: true, builtInOnly: true }),
    ).toEqual(["builtIn"]);
  });

  it("lists only built-in agents when Built-in is picked alone", () => {
    expect(accessParamsFor(["builtIn"])).toEqual({
      access: null,
      builtIn: null,
      scope: "built_in",
    });
  });

  it("adds built-in agents to the reader's own", () => {
    expect(accessParamsFor(["mine", "builtIn"])).toMatchObject({
      builtIn: "true",
      scope: null,
    });
  });

  it("refuses an empty selection", () => {
    expect(accessParamsFor([])).toBeNull();
  });

  it("ignores an unknown runtime", () => {
    expect(parseRuntime("chat")).toBe("chat");
    expect(parseRuntime("nope")).toBeUndefined();
  });
});

describe("agentActionReasons", () => {
  const base = {
    builtIn: false,
    agentType: "agent",
    scope: "personal" as const,
    canUpdate: true,
    canDelete: true,
    canRead: true,
    canCreate: true,
  };

  it("refuses nothing to an owner", () => {
    const reasons = agentActionReasons(base);
    expect(reasons.canModify).toBe(true);
    expect([
      reasons.clone,
      reasons.export,
      reasons.history,
      reasons.delete,
      reasons.restore,
    ]).toEqual([undefined, undefined, undefined, undefined, undefined]);
  });

  it("says why a built-in agent can't be cloned or deleted", () => {
    const reasons = agentActionReasons({ ...base, builtIn: true });
    expect(reasons.clone).toBe("A built-in agent cannot be cloned");
    expect(reasons.export).toBe("A built-in agent cannot be exported");
    expect(reasons.delete).toBe("A built-in agent cannot be deleted");
  });

  it("puts the IaC lock first", () => {
    const reasons = agentActionReasons({
      ...base,
      lockedReason: "Managed as code",
    });
    expect(reasons.canModify).toBe(false);
    expect(reasons.delete).toBe("Managed as code");
  });

  it("names the missing grant", () => {
    const reasons = agentActionReasons({
      ...base,
      canCreate: false,
      canRead: false,
    });
    expect(reasons.clone).toMatch(/permission/);
    expect(reasons.history).toMatch(/permission/);
  });
});

describe("runtimeLabel", () => {
  it("is null for the platform's own harness", () => {
    expect(runtimeLabel(null)).toBeNull();
  });

  it("names any other image a custom image", () => {
    expect(runtimeLabel({ image: "me/agent", command: ["run"] })).toBe(
      "Custom image",
    );
  });
});
