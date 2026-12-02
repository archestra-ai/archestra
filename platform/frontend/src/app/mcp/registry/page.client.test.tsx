import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { startEarlyMock } = vi.hoisted(() => ({ startEarlyMock: vi.fn() }));

vi.mock("@/lib/mcp/mcp-registry.query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/mcp/mcp-registry.query")>()),
  startMcpRegistryEarlyRequests: startEarlyMock,
}));
vi.mock("./_parts/internal-mcp-catalog", () => ({
  InternalMCPCatalog: () => null,
}));

describe("registry route early requests", () => {
  beforeEach(() => {
    // Also a fresh `appLifecycle`, so a test that marks the app rendered
    // leaves the others on a full page load, in any order.
    vi.resetModules();
    startEarlyMock.mockReset();
    window.history.pushState(null, "", "/mcp/registry");
  });
  afterEach(() => {
    window.history.pushState(null, "", "/");
  });

  it("start the page's requests on a full page load", async () => {
    window.history.pushState(null, "", "/mcp/registry?search=git");

    await import("./page.client");

    expect(startEarlyMock).toHaveBeenCalledTimes(1);
    expect(startEarlyMock.mock.calls[0][0].page).toMatchObject({
      search: "git",
    });
  });

  it("stay off when the module loads for another page", async () => {
    window.history.pushState(null, "", "/agents");

    await import("./page.client");

    expect(startEarlyMock).not.toHaveBeenCalled();
  });

  it("stay off on a client-side navigation: the link prefetched the page", async () => {
    const { appLifecycle } = await import("@/lib/app-lifecycle");
    appLifecycle.markRendered();

    await import("./page.client");

    expect(startEarlyMock).not.toHaveBeenCalled();
  });
});
