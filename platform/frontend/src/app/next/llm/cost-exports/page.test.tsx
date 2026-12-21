import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render as rtlRender, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactElement, ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useHasPermissions } from "@/lib/auth/auth.query";
import type { CostExport } from "@/lib/cost-export.query";
import { usePathname, useRouter, useSearchParams } from "@/lib/navigation";
import NextCostExportsPage from "./page";

const mockExports = vi.fn();
const mockProviders = vi.fn();
const mockRun = vi.fn();
const mockDelete = vi.fn();
const mockSetEnabled = vi.fn();
const mockSetFilters = vi.fn();
const replace = vi.fn();

vi.mock("@/lib/navigation");
vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/cost-export.query", () => ({
  costExportKeys: { all: ["cost-exports"] },
  useCostExports: () => mockExports(),
  useDeleteCostExport: () => ({ mutate: mockDelete, isPending: false }),
  useRunCostExport: () => ({ mutate: mockRun, isPending: false }),
  setCostExportEnabled: (params: unknown) => mockSetEnabled(params),
  deleteCostExport: vi.fn(),
}));
vi.mock("@/lib/blob-provider.query", () => ({
  useBlobProviders: () => mockProviders(),
}));
vi.mock("@/lib/hooks/use-data-table-query-params", () => ({
  useDataTableQueryParams: () => ({
    searchParams: params,
    setFilters: mockSetFilters,
    pageIndex: 0,
    pageSize: 20,
    setPagination: vi.fn(),
  }),
}));
vi.mock("../_parts/cost-management-page", () => ({
  COST_EXPORTS_HREF: "/next/llm/cost-exports",
  CostManagementPage: ({
    actions,
    children,
  }: {
    actions: ReactNode;
    children: ReactNode;
  }) => (
    <div>
      {actions}
      {children}
    </div>
  ),
}));
// The old page's dialogs are embedded as they are; here they only say what
// they were opened for.
vi.mock("@/app/llm/(costs)/cost-exports/_parts/cost-export-dialog", () => ({
  CostExportDialog: ({
    open,
    costExport,
    initialBlobProviderId,
  }: {
    open: boolean;
    costExport: CostExport | null;
    initialBlobProviderId: string | null;
  }) =>
    open ? (
      <div role="dialog" aria-label="Export form">
        {costExport
          ? `edit ${costExport.name}`
          : `new to ${initialBlobProviderId ?? "nothing"}`}
      </div>
    ) : null,
}));
vi.mock("@/app/settings/blob-providers/_parts/blob-provider-dialog", () => ({
  BlobProviderDialog: ({
    open,
    provider,
  }: {
    open: boolean;
    provider: { name: string } | null;
  }) =>
    open ? (
      <div role="dialog" aria-label="Provider form">
        {provider ? `fix ${provider.name}` : "add provider"}
      </div>
    ) : null,
}));

Element.prototype.scrollIntoView = vi.fn();
Element.prototype.hasPointerCapture = vi.fn().mockReturnValue(false);
Element.prototype.setPointerCapture = vi.fn();
Element.prototype.releasePointerCapture = vi.fn();

let params: URLSearchParams;

const provider = {
  id: "bucket-1",
  name: "Finance bucket",
  type: "s3",
  config: { type: "s3", bucket: "finance", keyPrefix: "", endpoint: null },
};

const costExport = (overrides: Partial<CostExport>): CostExport =>
  ({
    id: "e-1",
    name: "Daily FOCUS",
    blobProviderId: "bucket-1",
    blobProviderName: "Finance bucket",
    schedule: "daily",
    pathPrefix: "cost-exports",
    enabled: true,
    running: false,
    lastRunAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
    lastRunStatus: "succeeded",
    lastRunError: null,
    nextRetryAt: null,
    exportedThrough: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
    ...overrides,
  }) as CostExport;

const healthy = costExport({});
const failing = costExport({
  id: "e-2",
  name: "Hourly FOCUS",
  schedule: "hourly",
  lastRunStatus: "failed",
  lastRunError: "AccessDenied: bucket policy",
});
const paused = costExport({ id: "e-3", name: "Old export", enabled: false });

const render = (ui: ReactElement) =>
  rtlRender(
    <QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>,
  );

beforeEach(() => {
  vi.clearAllMocks();
  params = new URLSearchParams();
  vi.mocked(useSearchParams).mockImplementation(
    () => params as unknown as ReturnType<typeof useSearchParams>,
  );
  vi.mocked(useRouter).mockReturnValue({
    push: vi.fn(),
    replace,
  } as unknown as ReturnType<typeof useRouter>);
  vi.mocked(usePathname).mockReturnValue("/next/llm/cost-exports");
  vi.mocked(useHasPermissions).mockReturnValue({
    data: true,
    isPending: false,
  } as ReturnType<typeof useHasPermissions>);
  mockExports.mockReturnValue({
    data: [healthy, paused, failing],
    isSuccess: true,
    isLoadingError: false,
  });
  mockProviders.mockReturnValue({ data: [provider], isSuccess: true });
});

const rowNames = () =>
  screen
    .getAllByRole("row")
    .slice(1)
    .map((row) => within(row).getAllByRole("button")[0].textContent);

describe("Cost Management > FinOps Export", () => {
  it("lists failing exports first and paused ones last, with their status", () => {
    render(<NextCostExportsPage />);

    expect(rowNames()).toEqual(["Hourly FOCUS", "Daily FOCUS", "Old export"]);
    expect(screen.getByText("Failing")).toBeInTheDocument();
    expect(screen.getByText("AccessDenied: bucket policy")).toBeInTheDocument();
    expect(screen.getAllByText("Paused").length).toBeGreaterThan(0);
  });

  it("schedules an export from the header and edits one from its name", async () => {
    render(<NextCostExportsPage />);

    await userEvent.click(
      screen.getByRole("button", { name: "Schedule export" }),
    );
    expect(
      screen.getByRole("dialog", { name: "Export form" }),
    ).toHaveTextContent("new to nothing");

    await userEvent.click(screen.getByRole("button", { name: "Daily FOCUS" }));
    expect(
      screen.getByRole("dialog", { name: "Export form" }),
    ).toHaveTextContent("edit Daily FOCUS");
  });

  it("opens a new export for the destination a ?new link names, then leaves the URL", () => {
    params = new URLSearchParams({ new: "1", blobProviderId: "bucket-1" });

    render(<NextCostExportsPage />);

    expect(
      screen.getByRole("dialog", { name: "Export form" }),
    ).toHaveTextContent("new to bucket-1");
    expect(replace).toHaveBeenCalledWith("/next/llm/cost-exports", {
      scroll: false,
    });
  });

  it("retries a failing export and opens its destination to fix it", async () => {
    render(<NextCostExportsPage />);

    await userEvent.click(
      screen.getByRole("button", { name: "More actions for Hourly FOCUS" }),
    );
    await userEvent.click(screen.getByRole("menuitem", { name: /Retry/ }));
    expect(mockRun).toHaveBeenCalledWith("e-2");

    await userEvent.click(
      screen.getByRole("button", { name: "More actions for Hourly FOCUS" }),
    );
    await userEvent.click(
      screen.getByRole("menuitem", { name: /Fix destination/ }),
    );
    expect(
      screen.getByRole("dialog", { name: "Provider form" }),
    ).toHaveTextContent("fix Finance bucket");
  });

  it("resumes a paused export", async () => {
    mockSetEnabled.mockResolvedValue(undefined);
    render(<NextCostExportsPage />);

    await userEvent.click(
      screen.getByRole("button", { name: "More actions for Old export" }),
    );
    await userEvent.click(screen.getByRole("menuitem", { name: /Resume/ }));
    expect(mockSetEnabled).toHaveBeenCalledWith({ id: "e-3", enabled: true });
  });

  it("deletes an export after confirming", async () => {
    render(<NextCostExportsPage />);

    await userEvent.click(
      screen.getByRole("button", { name: "More actions for Daily FOCUS" }),
    );
    await userEvent.click(screen.getByRole("menuitem", { name: /Delete/ }));
    await userEvent.click(
      within(
        screen.getByRole("dialog", { name: "Delete Daily FOCUS?" }),
      ).getByRole("button", { name: "Delete" }),
    );
    expect(mockDelete).toHaveBeenCalledWith("e-1", expect.anything());
  });

  it("refuses changes without permission, saying why", async () => {
    vi.mocked(useHasPermissions).mockReturnValue({
      data: false,
      isPending: false,
    } as ReturnType<typeof useHasPermissions>);
    render(<NextCostExportsPage />);

    expect(
      screen.getByRole("button", { name: "Schedule export" }),
    ).toHaveAttribute("aria-disabled", "true");
    await userEvent.click(
      screen.getByRole("button", { name: "More actions for Daily FOCUS" }),
    );
    expect(screen.getByRole("menuitem", { name: /Run now/ })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
  });

  it("filters by status and search from the URL", () => {
    params = new URLSearchParams({ status: "failing" });
    const { unmount } = render(<NextCostExportsPage />);
    expect(rowNames()).toEqual(["Hourly FOCUS"]);
    unmount();

    params = new URLSearchParams({ search: "old" });
    render(<NextCostExportsPage />);
    expect(rowNames()).toEqual(["Old export"]);
  });

  it("says when nothing matches, and clears the filters", async () => {
    params = new URLSearchParams({ search: "nothing" });
    render(<NextCostExportsPage />);

    expect(
      screen.getByText("No cost exports match your filters"),
    ).toBeInTheDocument();
    await userEvent.click(
      screen.getByRole("button", { name: "Clear filters" }),
    );
    expect(mockSetFilters).toHaveBeenCalledWith({
      search: null,
      status: null,
      destination: null,
    });
  });

  describe("before the first export", () => {
    beforeEach(() => {
      mockExports.mockReturnValue({
        data: [],
        isSuccess: true,
        isLoadingError: false,
      });
    });

    it("starts by adding a blob provider when there is none", async () => {
      mockProviders.mockReturnValue({ data: [], isSuccess: true });
      render(<NextCostExportsPage />);

      // The steps are the way in: no header button yet.
      expect(
        screen.getAllByRole("button", { name: "Schedule export" }),
      ).toHaveLength(1);
      await userEvent.click(
        screen.getByRole("button", { name: "Add blob provider" }),
      );
      expect(
        screen.getByRole("dialog", { name: "Provider form" }),
      ).toHaveTextContent("add provider");
    });

    it("goes straight to scheduling once a provider exists", async () => {
      render(<NextCostExportsPage />);

      await userEvent.click(
        screen.getByRole("button", { name: "Schedule export" }),
      );
      expect(
        screen.getByRole("dialog", { name: "Export form" }),
      ).toBeInTheDocument();
      expect(screen.getByText("Example file")).toBeInTheDocument();
    });

    it("tells a reader who can't schedule that admins set exports up", () => {
      vi.mocked(useHasPermissions).mockReturnValue({
        data: false,
        isPending: false,
      } as ReturnType<typeof useHasPermissions>);
      render(<NextCostExportsPage />);

      expect(screen.getByText("No cost exports yet")).toBeInTheDocument();
    });
  });
});
