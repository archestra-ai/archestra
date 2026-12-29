import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useDataTableQueryParams } from "@/lib/hooks/use-data-table-query-params";
import { useCoverageEntities } from "@/lib/openappa-coverage.query";
import { ServersSection } from "./servers-section";

vi.mock("@/lib/navigation");
vi.mock("@/lib/openappa-coverage.query");
vi.mock("@/lib/hooks/use-query-params-adapter", () => ({
  useQueryParamsAdapter: () => ({}),
}));
vi.mock("@/lib/hooks/use-data-table-query-params");
vi.mock("@/components/mcp-catalog-icon", () => ({
  McpCatalogIcon: () => null,
}));
vi.mock("./chat-button", () => ({
  ChatButton: ({
    children,
    "aria-label": label,
  }: {
    children: ReactNode;
    "aria-label"?: string;
  }) => <span aria-label={label}>{children}</span>,
}));

const rules = (battery: number, none: number) => ({
  root: 0,
  battery,
  catchAll: 0,
  notEnforced: 0,
  none,
});

let params: URLSearchParams;
const updateQueryParams = vi.fn();

beforeEach(() => {
  params = new URLSearchParams();
  updateQueryParams.mockReset();
  vi.mocked(useDataTableQueryParams).mockImplementation(
    () =>
      ({
        searchParams: params,
        pageIndex: 0,
        pageSize: 10,
        updateQueryParams,
        setPagination: vi.fn(),
      }) as unknown as ReturnType<typeof useDataTableQueryParams>,
  );
  vi.mocked(useCoverageEntities).mockReturnValue({
    isPending: false,
    isFetching: false,
    isLoadingError: false,
    data: {
      data: [
        {
          id: "s1",
          name: "GitHub",
          type: "mcp_server",
          toolCount: 4,
          rules: rules(4, 0),
        },
        {
          id: "s2",
          name: "Grain",
          type: "mcp_server",
          toolCount: 10,
          rules: rules(2, 8),
        },
      ],
      pagination: { total: 2 },
    },
  } as unknown as ReturnType<typeof useCoverageEntities>);
});

describe("ServersSection", () => {
  it("links each MCP server to its own page", () => {
    render(<ServersSection />);
    expect(screen.getByRole("link", { name: "GitHub" })).toHaveAttribute(
      "href",
      "/next/openappa/servers/s1",
    );
  });

  it("says how many tools have a rule, and offers chat on each", () => {
    render(<ServersSection />);
    const row = screen.getByRole("link", { name: "Grain" }).closest("tr");
    if (!row) throw new Error("no row");
    expect(within(row).getByText("2 of 10 covered")).toBeInTheDocument();
    expect(
      within(row).getByLabelText("Explain in chat: Grain"),
    ).toBeInTheDocument();
    expect(
      within(row).getByLabelText("Improve in chat: Grain"),
    ).toBeInTheDocument();
  });

  it("asks the server for what the search matches, by name", () => {
    params = new URLSearchParams("search=gra&sortBy=tools&sortDirection=desc");
    render(<ServersSection />);
    expect(useCoverageEntities).toHaveBeenLastCalledWith(
      expect.objectContaining({
        search: "gra",
        type: "mcp_server",
        sortBy: "tools",
        sortDirection: "desc",
      }),
    );
  });

  it("puts a search in the URL and starts from the first page", async () => {
    render(<ServersSection />);
    await userEvent.type(
      screen.getByPlaceholderText("Search MCP servers"),
      "g",
    );
    await waitFor(() =>
      expect(updateQueryParams).toHaveBeenCalledWith({
        search: "g",
        page: "1",
      }),
    );
  });

  it("offers to clear a search that matches nothing", async () => {
    params = new URLSearchParams("search=zzz");
    vi.mocked(useCoverageEntities).mockReturnValue({
      isPending: false,
      isFetching: false,
      isLoadingError: false,
      data: { data: [], pagination: { total: 0 } },
    } as unknown as ReturnType<typeof useCoverageEntities>);
    render(<ServersSection />);
    expect(screen.getByText("No MCP server matches")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Clear search" }));
    expect(updateQueryParams).toHaveBeenCalledWith({
      search: null,
      page: "1",
    });
  });
});
