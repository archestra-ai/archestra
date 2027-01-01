import { describe, expect, it } from "vitest";
import { agentEditRedirectHref, oldAgentEditHref } from "./agent-links";

describe("agent edit links", () => {
  it("lands an old edit link on the agent's own page, without its step", () => {
    expect(agentEditRedirectHref("1", new URLSearchParams("step=tools"))).toBe(
      "/next/agents/1",
    );
    expect(
      agentEditRedirectHref("1", new URLSearchParams("openTools=true")),
    ).toBe("/next/agents/1?openTools=true");
  });

  it("keeps the old editor reachable for what the page cannot set", () => {
    expect(oldAgentEditHref("1")).toBe("/agents/1/edit?old=1");
    expect(oldAgentEditHref("1", "messaging")).toBe(
      "/agents/1/edit?step=messaging&old=1",
    );
  });
});
