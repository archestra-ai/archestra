import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { type ConnectionListRow, ConnectionsList } from "./connections-list";

// The request is the network boundary; the query module reads it at load.
const reload = vi.hoisted(() => vi.fn());
vi.mock("@archestra/shared/api-sdk", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@archestra/shared/api-sdk")>()),
  reloadMcpServerTools: reload,
}));

function renderAdds(reason: string | null) {
  const run = vi.fn();
  render(
    <ConnectionsList
      noun="installation"
      rows={[]}
      adds={[{ label: "Install for me", reason, run }]}
      adding={null}
      emptyText={null}
      busy={false}
      selectable={false}
      bulkLabel="Uninstall"
      onBulkRemove={vi.fn()}
    />,
  );
  return run;
}

describe("ConnectionsList add row", () => {
  it("adds when nothing stands in the way", async () => {
    const run = renderAdds(null);
    await userEvent.click(
      screen.getByRole("button", { name: "Install for me" }),
    );
    expect(run).toHaveBeenCalledOnce();
  });

  it("starts nothing while the server cannot be installed", async () => {
    const run = renderAdds("Self-hosted servers need Kubernetes");
    const add = screen.getByRole("button", { name: "Install for me" });
    expect(add).toHaveAttribute("aria-disabled", "true");
    await userEvent.click(add);
    expect(run).not.toHaveBeenCalled();
  });
});

const row: ConnectionListRow = {
  id: "srv-1",
  owner: "ada@example.com",
  isYou: true,
  scope: "personal",
  addedAt: "2026-08-01T10:00:00.000Z",
  createdBy: null,
  needsSignIn: false,
  deviceState: null,
  status: { label: "Running", tone: "success" },
  problem: null,
  fix: null,
  test: {
    name: "Docs",
    catalogId: "cat-1",
    version: "v1",
    toolsHref: "/mcp/registry/cat-1?tab=tools",
    failure: (message) => <p>{message}</p>,
  },
  logs: null,
  editArguments: null,
  remove: null,
};

describe("ConnectionsList connection test", () => {
  beforeEach(() => reload.mockReset());

  const list = (version: string) => (
    <ConnectionsList
      noun="installation"
      rows={[{ ...row, test: row.test && { ...row.test, version } }]}
      adds={[]}
      adding={null}
      emptyText={null}
      busy={false}
      selectable={false}
      bulkLabel="Uninstall"
      onBulkRemove={vi.fn()}
    />
  );
  const renderList = () =>
    render(list("v1"), {
      wrapper: ({ children }) => (
        <QueryClientProvider client={new QueryClient()}>
          {children}
        </QueryClientProvider>
      ),
    });
  const test = () =>
    userEvent.click(screen.getByRole("button", { name: "Test connection" }));

  it("says the server answered until the server is changed", async () => {
    reload.mockResolvedValue({
      data: { created: 1, updated: 0, unchanged: 2, deleted: 4 },
    });
    const { rerender } = renderList();
    await test();
    expect(
      await screen.findByRole("link", { name: "Connected, 3 tools" }),
    ).toHaveAttribute("href", "/mcp/registry/cat-1?tab=tools");

    rerender(list("v2"));
    expect(screen.queryByText("Connected, 3 tools")).not.toBeInTheDocument();
    expect(screen.getByText("Running")).toBeInTheDocument();
  });

  it("opens the reason under the row when the test fails", async () => {
    reload.mockResolvedValue({
      error: { error: { message: "Server is not running", type: "x" } },
    });
    renderList();
    await test();

    expect(await screen.findByText("Connection failed")).toBeInTheDocument();
    await userEvent.click(
      screen.getByRole("button", {
        name: "Show ada@example.com error details",
      }),
    );
    expect(screen.getByText("Server is not running")).toBeInTheDocument();
  });
});
