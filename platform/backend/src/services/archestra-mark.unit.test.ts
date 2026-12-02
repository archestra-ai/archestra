import { describe, expect, test } from "vitest";
import {
  renderSetupScript,
  type SetupScriptContext,
} from "@/services/agent-connection-setup";
import { ARCHESTRA_MARK } from "@/services/archestra-mark";

function setupCtx(
  platform: SetupScriptContext["platform"],
): SetupScriptContext {
  return {
    clientId: "claude-code",
    platform,
    appName: "Archestra",
    mcp: {
      serverName: "prod_gateway",
      toolPrefix: "archestra__",
      url: "https://acme.example.com/v1/mcp/prod-gateway",
    },
    proxy: {
      authMode: "virtual-key",
      provider: "anthropic",
      providerLabel: "Anthropic",
      baseUrl: "https://acme.example.com/v1",
      url: "https://acme.example.com/v1/anthropic/acme-proxy",
      proxyName: "acme_proxy",
      virtualKey: "vk",
      virtualKeyName: "k",
      passthroughVirtualKey: null,
      model: null,
      githubCopilot: null,
    },
    skills: null,
  };
}

// A distinctive row of the canonical braille mark — if it appears
// verbatim, the surface is drawing the exact shared logo.
const MARK_TOP_BORDER = ARCHESTRA_MARK.unicode[0]; // "⠀⠀⠀⢀⣤⣶⣶⣦⡀…"

describe("the identical mark is reused across every /connection surface", () => {
  test("Windows connect banner reuses the Unicode mark, gated on capability with an ASCII fallback", () => {
    const script = renderSetupScript(setupCtx("windows"));
    // capability detection + UTF-8 switch in the preamble
    expect(script).toContain("$ArchUtf8");
    expect(script).toContain("$env:WT_SESSION");
    expect(script).toContain("[System.Text.UTF8Encoding]::new()");
    // both renditions are emitted; PowerShell picks one at runtime
    expect(script).toContain("if ($ArchUtf8) {");
    expect(script).toContain(MARK_TOP_BORDER); // the exact Unicode mark
    expect(script).toContain("`##' `'"); // the ASCII fallback mark
  });
});
