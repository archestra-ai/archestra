import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { usePathname, useRouter, useSearchParams } from "@/lib/navigation";
import { useIsGlobalAdmin, useOrganization } from "@/lib/organization.query";
import NextKnowledgeBasesPage from "./page";

const mockList = vi.fn();
const mockConfigured = vi.fn();
const mockRestore = vi.fn();
const mockStartChat = vi.fn();

vi.mock("@/lib/knowledge/knowledge-base.query", () => ({
  useKnowledgeBasesPaginated: (params: unknown) => mockList(params),
  useIsKnowledgeBaseConfigured: () => mockConfigured(),
  useKnowledgeBase: () => ({ data: undefined }),
  useAllMatchingKnowledgeBases: () => ({ data: [], isFetching: false }),
  useDeleteKnowledgeBase: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useBulkDeleteKnowledgeBases: () => ({ mutate: vi.fn(), isPending: false }),
  useRestoreKnowledgeBase: () => ({ mutate: mockRestore, isPending: false }),
  usePermanentlyDeleteKnowledgeBase: () => ({
    mutateAsync: vi.fn(),
    isPending: false,
  }),
}));
vi.mock("@/lib/knowledge/connector.query", () => ({
  useConnector: () => ({ data: undefined }),
  useConnectors: () => ({ data: [] }),
  useConnectorsByIds: () => ({ data: [] }),
  useAssignConnectorToKnowledgeBases: () => ({
    mutateAsync: vi.fn(),
    isPending: false,
  }),
  useUnassignConnectorFromKnowledgeBase: () => ({
    mutateAsync: vi.fn(),
    isPending: false,
  }),
}));
vi.mock("@/lib/navigation");
vi.mock("@/lib/organization.query");
vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/config/config.query");
vi.mock("@/lib/entity-labels.query");
// The shared filter hooks are their own contract; here they add nothing.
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
vi.mock(
  "@/app/knowledge/knowledge-bases/_parts/create-knowledge-base-dialog",
  () => ({
    CreateKnowledgeBaseDialog: ({ open }: { open: boolean }) =>
      open ? <div>Create knowledge base dialog</div> : null,
  }),
);
vi.mock(
  "@/app/knowledge/knowledge-bases/_parts/edit-knowledge-base-dialog",
  () => ({ EditKnowledgeBaseDialog: () => null }),
);
vi.mock("@/app/knowledge/knowledge-bases/_parts/edit-connector-dialog", () => ({
  EditConnectorDialog: () => null,
}));
vi.mock(
  "@/app/knowledge/knowledge-bases/_parts/create-connector-dialog",
  () => ({ CreateConnectorDialog: () => null }),
);
vi.mock(
  "@/app/knowledge/knowledge-bases/_parts/use-chat-with-knowledge-base",
  () => ({
    useChatWithKnowledgeBase: () => ({
      startChat: mockStartChat,
      isCreating: false,
    }),
  }),
);

Element.prototype.scrollIntoView = vi.fn();
Element.prototype.hasPointerCapture = vi.fn().mockReturnValue(false);
Element.prototype.setPointerCapture = vi.fn();
Element.prototype.releasePointerCapture = vi.fn();

const handbook = {
  id: "kb-1",
  name: "Handbook",
  description: "How we work",
  labels: [],
  connectors: [
    { id: "c-1", name: "Wiki", connectorType: "confluence" },
    { id: "c-2", name: "Tickets", connectorType: "jira" },
    { id: "c-3", name: "Code", connectorType: "github" },
  ],
  totalDocsIndexed: 1200,
  assignedAgentCount: 3,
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
  vi.mocked(usePathname).mockReturnValue("/next/knowledge/knowledge-bases");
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
  mockConfigured.mockReturnValue(true);
  mockList.mockReturnValue(listOf([handbook]));
});

describe("Knowledge > Overview", () => {
  it("lists knowledge bases with their connectors, documents and agents", () => {
    render(<NextKnowledgeBasesPage />);
    expect(
      screen
        .getByRole("link", { name: "Overview" })
        .getAttribute("aria-current"),
    ).toBe("page");
    expect(
      screen.getByRole("link", { name: "Connectors" }).getAttribute("href"),
    ).toBe("/next/knowledge/connectors");
    const row = screen.getByText("Handbook").closest("tr") as HTMLElement;
    expect(within(row).getByText("How we work")).toBeTruthy();
    // Two connectors by name, the rest as a count.
    expect(within(row).getByRole("link", { name: /Wiki/ })).toBeTruthy();
    expect(within(row).getByRole("link", { name: /Tickets/ })).toBeTruthy();
    expect(within(row).getByText("+1")).toBeTruthy();
    expect(within(row).getByText("1,200")).toBeTruthy();
    expect(within(row).getByText("3")).toBeTruthy();
    // The connector opens its own page and remembers where it came from.
    expect(
      within(row).getByRole("link", { name: /Wiki/ }).getAttribute("href"),
    ).toBe("/next/knowledge/connectors/c-1?from=knowledge-bases");
  });

  it("starts a chat with a knowledge base that has documents", async () => {
    render(<NextKnowledgeBasesPage />);
    await userEvent.click(
      screen.getByRole("button", { name: "Chat with Handbook" }),
    );
    expect(mockStartChat).toHaveBeenCalledWith(handbook);
  });

  it("walks through setup before an embedding model is chosen", () => {
    mockConfigured.mockReturnValue(false);
    mockList.mockReturnValue(listOf([]));
    render(<NextKnowledgeBasesPage />);
    expect(screen.getByText("Choose an embedding model")).toBeTruthy();
    expect(
      screen.getByRole("link", { name: "Choose embedding model" }),
    ).toBeTruthy();
    // Nothing can be created until the model is chosen.
    expect(
      screen.queryByRole("button", { name: /Create knowledge base/ }),
    ).toBeNull();
  });

  it("offers creating the first knowledge base once the model is chosen", async () => {
    mockList.mockReturnValue(listOf([]));
    render(<NextKnowledgeBasesPage />);
    expect(screen.getByText("Create a knowledge base")).toBeTruthy();
    const creates = screen.getAllByRole("button", {
      name: /Create knowledge base/,
    });
    await userEvent.click(creates[0]);
    expect(screen.getByText("Create knowledge base dialog")).toBeTruthy();
  });

  it("explains a refused create instead of greying it out silently", () => {
    vi.mocked(useHasPermissions).mockImplementation(
      (permissions) =>
        ({
          data: !("knowledgeSource" in permissions),
        }) as ReturnType<typeof useHasPermissions>,
    );
    render(<NextKnowledgeBasesPage />);
    const create = screen.getByRole("button", {
      name: /Create knowledge base/,
    });
    expect(create.getAttribute("aria-disabled")).toBe("true");
  });

  it("writes the search to the URL", async () => {
    render(<NextKnowledgeBasesPage />);
    await userEvent.type(screen.getByRole("searchbox"), "h");
    await waitFor(() =>
      expect(push).toHaveBeenLastCalledWith(
        "/next/knowledge/knowledge-bases?search=h",
        { scroll: false },
      ),
    );
  });

  it("restores a deleted knowledge base and names who may purge it", async () => {
    params = new URLSearchParams("status=deleted");
    vi.mocked(useIsGlobalAdmin).mockReturnValue({
      isGlobalAdmin: false,
      isLoading: false,
    });
    mockList.mockReturnValue(
      listOf([{ ...handbook, deletedAt: "2026-12-01T00:00:00.000Z" }]),
    );
    render(<NextKnowledgeBasesPage />);
    await userEvent.click(
      screen.getByRole("button", { name: "Restore Handbook" }),
    );
    expect(mockRestore).toHaveBeenCalledWith("kb-1");
    await userEvent.click(
      screen.getByRole("button", { name: "More actions for Handbook" }),
    );
    expect(
      screen.getByText(
        "Only an Admin or Platform Admin can permanently delete",
      ),
    ).toBeTruthy();
  });

  it("keeps changes off a knowledge base managed as code", async () => {
    vi.mocked(useOrganization).mockReturnValue({
      data: { iacManagedLabel: { key: "managed-by", value: "terraform" } },
      isSuccess: true,
    } as unknown as ReturnType<typeof useOrganization>);
    mockList.mockReturnValue(
      listOf([
        { ...handbook, labels: [{ key: "managed-by", value: "terraform" }] },
      ]),
    );
    render(<NextKnowledgeBasesPage />);
    await userEvent.click(
      screen.getByRole("button", { name: "More actions for Handbook" }),
    );
    const edit = screen.getByRole("menuitem", { name: /Edit/ });
    expect(edit.getAttribute("aria-disabled")).toBe("true");
  });
});
