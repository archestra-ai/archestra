import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useTestConnectionTarget } from "@/app/mcp/registry/_parts/catalog-setup-wizard";
import type { CatalogItem } from "@/app/mcp/registry/_parts/mcp-server-card";
import { useHasPermissions, useSession } from "@/lib/auth/auth.query";
import { useConnectionTest } from "./connection-test";

// The request is the network boundary; the query module reads it at load.
const reload = vi.hoisted(() => vi.fn());
vi.mock("@archestra/shared/api-sdk", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@archestra/shared/api-sdk")>()),
  reloadMcpServerTools: reload,
}));
vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/config/config.query");
vi.mock("@/app/mcp/registry/_parts/catalog-setup-wizard", () => ({
  useTestConnectionTarget: vi.fn(),
}));
vi.mock("@/app/mcp/registry/_parts/test-connection-logs", () => ({
  TestConnectionLogs: () => <div>Server logs</div>,
}));

function Harness({ serverType }: { serverType: string }) {
  const { button, result } = useConnectionTest({
    id: "cat-1",
    name: "Docs",
    serverType,
  } as CatalogItem);
  return (
    <>
      {button}
      {result}
    </>
  );
}

async function runTest(serverType = "remote", connected = true) {
  vi.mocked(useTestConnectionTarget).mockReturnValue({
    target: connected ? { id: "srv-1", name: "Docs" } : undefined,
  } as ReturnType<typeof useTestConnectionTarget>);
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Harness serverType={serverType} />
    </QueryClientProvider>,
  );
  if (!connected) return;
  await userEvent.click(
    screen.getByRole("button", { name: "Test connection" }),
  );
}

describe("connection test", () => {
  beforeEach(() => {
    reload.mockReset();
    vi.mocked(useSession).mockReturnValue({
      data: { user: { id: "user-1" } },
    } as ReturnType<typeof useSession>);
    vi.mocked(useHasPermissions).mockReturnValue({
      data: true,
    } as ReturnType<typeof useHasPermissions>);
  });

  it("says the server answered, and with how many tools", async () => {
    reload.mockResolvedValue({
      data: { created: 1, updated: 0, unchanged: 2, deleted: 4 },
    });
    await runTest();

    expect(await screen.findByText("Connected")).toBeInTheDocument();
    expect(screen.getByText("3 tools found")).toBeInTheDocument();
  });

  it("shows the reason in place, with logs for a self-hosted server", async () => {
    reload.mockResolvedValue({
      error: { error: { message: "Server is not running", type: "x" } },
    });
    await runTest("local");

    expect(await screen.findByText("Connection failed")).toBeInTheDocument();
    expect(screen.getByText("Server is not running")).toBeInTheDocument();
    expect(screen.getByText("Server logs")).toBeInTheDocument();
  });

  it("is not offered before the server is installed", async () => {
    await runTest("remote", false);

    expect(
      screen.queryByRole("button", { name: "Test connection" }),
    ).not.toBeInTheDocument();
  });
});
