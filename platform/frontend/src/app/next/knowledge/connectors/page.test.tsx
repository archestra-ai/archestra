import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useFeature } from "@/lib/config/config.query";
import { usePathname, useRouter, useSearchParams } from "@/lib/navigation";
import { useIsGlobalAdmin, useOrganization } from "@/lib/organization.query";
import NextConnectorsPage from "./page";

const mockList = vi.fn();
const mockConfigured = vi.fn();
const mockLegacySalesforce = vi.fn();
const mockDelete = vi.fn();

vi.mock("@/lib/knowledge/knowledge-base.query", () => ({
  useIsKnowledgeBaseConfigured: () => mockConfigured(),
}));
vi.mock("@/lib/knowledge/connector.query", () => ({
  useConnectorsPaginated: (params: unknown) => mockList(params),
  useConnector: () => ({ data: undefined }),
  useAllMatchingConnectors: () => ({ data: [], isFetching: false }),
  useBulkDeleteConnectors: () => ({ mutate: vi.fn(), isPending: false }),
  useDeleteConnector: () => ({ mutateAsync: mockDelete, isPending: false }),
  useRestoreConnector: () => ({ mutate: vi.fn(), isPending: false }),
  usePermanentlyDeleteConnector: () => ({
    mutateAsync: vi.fn(),
    isPending: false,
  }),
  useHasLegacySalesforceConnector: () => mockLegacySalesforce(),
}));
vi.mock("@/lib/integration-overrides", () => ({
  useKnowledgeConnectorCatalog: () => ({ isHidden: () => false }),
}));
vi.mock("@/lib/navigation");
vi.mock("@/lib/organization.query");
vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/config/config.query");
vi.mock("@/lib/entity-labels.query");
vi.mock("@/components/list-filters/access-filter", () => ({
  useAccessFilterCategories: () => [],
}));
vi.mock("@/components/list-filters/labels-filter", () => ({
  useLabelsFilterCategory: () => ({
    id: "labels",
    label: "Labels",
    summary: "Any",
    active: false,
    onClear: () => {},
    panel: null,
  }),
}));
vi.mock("@/components/list-filters/status-filter", () => ({
  useStatusFilterCategory: () => ({
    id: "status",
    label: "Status",
    summary: "Active",
    active: false,
    onClear: () => {},
    panel: null,
  }),
}));
vi.mock("@/components/resource-scope-filter", () => ({
  useScopeFilterParams: () => ({ hasActiveScopeFilters: false }),
}));
vi.mock("@/components/kit/access/resource-list-actions", () => ({
  ResourceListActions: () => null,
}));
vi.mock("@/components/small-team-tier-banner", () => ({
  SmallTeamTierBanner: () => null,
}));
vi.mock("@/components/bulk-resource-access-dialog", () => ({
  BulkResourceAccessDialog: () => null,
}));
vi.mock("@/app/knowledge/connectors/_parts/gdrive-connection-card", () => ({
  GoogleDriveOAuthResultToast: () => null,
}));
vi.mock(
  "@/app/knowledge/knowledge-bases/_parts/create-connector-dialog",
  () => ({
    CreateConnectorDialog: ({ open }: { open: boolean }) =>
      open ? <div>Create connector dialog</div> : null,
  }),
);
vi.mock("@/app/knowledge/knowledge-bases/_parts/edit-connector-dialog", () => ({
  EditConnectorDialog: () => null,
}));

Element.prototype.scrollIntoView = vi.fn();
Element.prototype.hasPointerCapture = vi.fn().mockReturnValue(false);
Element.prototype.setPointerCapture = vi.fn();
Element.prototype.releasePointerCapture = vi.fn();

const wiki = {
  id: "c-1",
  name: "Engineering wiki",
  description: null,
  connectorType: "confluence",
  labels: [],
  enabled: true,
  lastSyncStatus: "failed",
  lastSyncAt: "2026-12-19T10:00:00.000Z",
  schedule: "0 */6 * * *",
  totalDocsIngested: 4210,
  deletedAt: null,
};

let params: URLSearchParams;
const push = vi.fn();

function listOf(rows: unknown[]) {
  return {
    data: { data: rows, pagination: { total: rows.length } },
    isSuccess: true,
    isFetching: false,
    isLoadingError: false,
    refetch: vi.fn(),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  params = new URLSearchParams();
  vi.mocked(useSearchParams).mockImplementation(
    () => params as unknown as ReturnType<typeof useSearchParams>,
  );
  vi.mocked(useRouter).mockReturnValue({ push } as unknown as ReturnType<
    typeof useRouter
  >);
  vi.mocked(usePathname).mockReturnValue("/next/knowledge/connectors");
  vi.mocked(useOrganization).mockReturnValue({
    data: {},
    isSuccess: true,
  } as unknown as ReturnType<typeof useOrganization>);
  vi.mocked(useHasPermissions).mockReturnValue({
    data: true,
  } as ReturnType<typeof useHasPermissions>);
  vi.mocked(useIsGlobalAdmin).mockReturnValue({
    isGlobalAdmin: true,
    isLoading: false,
  });
  vi.mocked(useFeature).mockReturnValue(
    undefined as ReturnType<typeof useFeature>,
  );
  mockConfigured.mockReturnValue(true);
  mockLegacySalesforce.mockReturnValue({ data: false });
  mockList.mockReturnValue(listOf([wiki]));
});

describe("Knowledge > Connectors", () => {
  it("lists connectors with their last sync, documents and schedule", () => {
    render(<NextConnectorsPage />);
    const link = screen.getByRole("link", { name: "Engineering wiki" });
    expect(link.getAttribute("href")).toBe("/next/knowledge/connectors/c-1");
    const row = link.closest("tr") as HTMLElement;
    // No description: the type says what it is.
    expect(within(row).getByText("Confluence")).toBeTruthy();
    expect(within(row).getByText("Failed")).toBeTruthy();
    expect(within(row).getByText("4,210")).toBeTruthy();
    expect(within(row).getByText(/every 6 hours/)).toBeTruthy();
  });

  it("narrows the list by connector type through the URL", async () => {
    render(<NextConnectorsPage />);
    await userEvent.click(screen.getByRole("button", { name: "Filter" }));
    await userEvent.click(screen.getByRole("menuitem", { name: /Type/ }));
    await userEvent.click(
      screen.getByRole("menuitemradio", { name: "Confluence" }),
    );
    expect(push).toHaveBeenLastCalledWith(
      "/next/knowledge/connectors?connectorType=confluence",
      { scroll: false },
    );
    // M-Files stays out until the deployment opts in.
    expect(screen.queryByRole("menuitemradio", { name: "M-Files" })).toBeNull();
  });

  it("asks for an embedding model before anything else", () => {
    mockConfigured.mockReturnValue(false);
    render(<NextConnectorsPage />);
    expect(screen.getByText("Choose an embedding model first")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Engineering wiki" })).toBeNull();
    expect(
      screen.queryByRole("button", { name: /Create connector/ }),
    ).toBeNull();
  });

  it("points at Salesforce connectors that still sign in with a password", () => {
    mockLegacySalesforce.mockReturnValue({ data: true });
    render(<NextConnectorsPage />);
    expect(
      screen
        .getByRole("link", { name: "Review Salesforce connectors" })
        .getAttribute("href"),
    ).toBe("/next/knowledge/connectors?connectorType=salesforce");
  });

  it("confirms before deleting a connector", async () => {
    mockDelete.mockResolvedValue({ success: true });
    render(<NextConnectorsPage />);
    await userEvent.click(
      screen.getByRole("button", { name: "More actions for Engineering wiki" }),
    );
    await userEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
    expect(mockDelete).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(mockDelete).toHaveBeenCalledWith("c-1");
  });

  it("starts with a way to create the first connector", async () => {
    mockList.mockReturnValue(listOf([]));
    render(<NextConnectorsPage />);
    expect(screen.getByText("No connectors yet")).toBeTruthy();
    await userEvent.click(
      screen.getAllByRole("button", { name: /Create connector/ })[0],
    );
    expect(screen.getByText("Create connector dialog")).toBeTruthy();
  });
});
