import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { usePathname, useRouter, useSearchParams } from "@/lib/navigation";
import { useIsGlobalAdmin, useOrganization } from "@/lib/organization.query";
import NextProjectsPage from "./page";

const mockUseProjects = vi.fn();
const mockUseAllMatching = vi.fn();
const mockPin = vi.fn();
const mockRestore = vi.fn();
const mockDelete = vi.fn();
const mockPurge = vi.fn();
const mockBulkDelete = vi.fn();
let mockProjects: ProjectFixture[] = [];
let mockApiKeys: {
  hasAnyApiKey: boolean;
  isLoading: boolean;
  isLoadError: boolean;
  refetch: () => void;
};

vi.mock("@/lib/projects/projects.query", () => ({
  // Serves pages the way the endpoint does: split by `pinned`, cut by
  // limit and offset, with the total of the whole match.
  useProjects: (filters: {
    pinned?: boolean;
    limit?: number;
    offset?: number;
  }) => {
    mockUseProjects(filters);
    const rows =
      filters.pinned === undefined
        ? mockProjects
        : mockProjects.filter((p) => Boolean(p.pinnedAt) === filters.pinned);
    const offset = filters.offset ?? 0;
    const limit = filters.limit ?? rows.length;
    return {
      data: {
        data: rows.slice(offset, offset + limit),
        pagination: { total: rows.length },
      },
      isPending: false,
      isFetching: false,
      isLoadingError: false,
      refetch: vi.fn(),
    };
  },
  useAllMatchingProjects: (
    filters: { pinned?: boolean },
    options: { enabled?: boolean },
  ) => {
    mockUseAllMatching(filters, options);
    return {
      data: options.enabled
        ? mockProjects.filter((p) => Boolean(p.pinnedAt) === filters.pinned)
        : undefined,
      isFetching: false,
      isError: false,
    };
  },
  useProject: () => ({ data: undefined }),
  usePinProject: () => ({ mutate: mockPin }),
  useRestoreProject: () => ({ mutate: mockRestore, isPending: false }),
  useDeleteProject: () => ({ mutateAsync: mockDelete, isPending: false }),
  usePermanentlyDeleteProject: () => ({
    mutateAsync: mockPurge,
    isPending: false,
  }),
  useBulkDeleteProjects: () => ({ mutate: mockBulkDelete, isPending: false }),
}));
vi.mock("@/lib/llm-provider-api-keys.query", () => ({
  useHasAnyApiKey: () => mockApiKeys,
}));
vi.mock("@/lib/schedule-trigger.query", () => ({
  useScheduleTriggers: () => ({ data: { pagination: { total: 2 } } }),
}));
vi.mock("@/lib/navigation");
vi.mock("@/lib/organization.query");
vi.mock("@/lib/auth/auth.query");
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
vi.mock("@/components/resource-scope-filter", () => ({
  useScopeFilterParams: () => ({ hasActiveScopeFilters: false }),
}));
vi.mock("@/components/chat/chat-page-bar", () => ({
  ChatPageBar: (props: { actions: ReactNode; primaryAction: ReactNode }) => (
    <div>
      {props.actions}
      {props.primaryAction}
    </div>
  ),
}));
vi.mock("@/components/kit/access/resource-list-actions", () => ({
  ResourceListActions: () => null,
}));
vi.mock("@/components/agent-icon", () => ({ AgentIcon: () => null }));
vi.mock("@/components/no-api-key-setup", () => ({
  NoApiKeySetup: () => <div>Connect an LLM provider</div>,
}));
// The embedded dialogs have their own tests; here only which one opens.
vi.mock("@/components/projects/create-project-dialog", () => ({
  CreateProjectDialog: ({ open }: { open: boolean }) =>
    open ? <div>New project dialog</div> : null,
}));
vi.mock("@/components/projects/edit-project-dialog", () => ({
  EditProjectDialog: ({ projectId }: { projectId: string }) => (
    <div>Edit dialog for {projectId}</div>
  ),
}));
vi.mock("@/components/bulk-resource-access-dialog", () => ({
  BulkResourceAccessDialog: ({ items }: { items: { name: string }[] }) => (
    <div>Add access to {items.map((item) => item.name).join(", ")}</div>
  ),
}));

Element.prototype.scrollIntoView = vi.fn();
Element.prototype.hasPointerCapture = vi.fn().mockReturnValue(false);
Element.prototype.setPointerCapture = vi.fn();
Element.prototype.releasePointerCapture = vi.fn();

let params: URLSearchParams;
const push = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  params = new URLSearchParams();
  vi.mocked(useSearchParams).mockImplementation(
    () => params as unknown as ReturnType<typeof useSearchParams>,
  );
  vi.mocked(useRouter).mockReturnValue({
    push,
    replace: vi.fn(),
  } as unknown as ReturnType<typeof useRouter>);
  vi.mocked(usePathname).mockReturnValue("/next/registries/projects");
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
  mockApiKeys = {
    hasAnyApiKey: true,
    isLoading: false,
    isLoadError: false,
    refetch: vi.fn(),
  };
  mockDelete.mockResolvedValue(true);
  mockProjects = [];
});

describe("Projects", () => {
  it("shows pinned projects as tiles and the rest in the table", async () => {
    mockProjects = [
      makeProject({ id: "plain", name: "Plain project", conversationCount: 1 }),
      makeProject({
        id: "pinned",
        name: "Pinned project",
        description: "Quarterly planning",
        conversationCount: 3,
        pinnedAt: "2026-01-03T00:00:00.000Z",
      }),
    ];
    render(<NextProjectsPage />);

    const tiles = screen.getByRole("region", { name: "Pinned" });
    expect(
      within(tiles)
        .getByRole("link", { name: "Pinned project" })
        .getAttribute("href"),
    ).toBe("/projects/pinned");
    expect(within(tiles).getByText("Quarterly planning")).toBeTruthy();
    expect(within(tiles).getByText("3 chats")).toBeTruthy();
    expect(
      within(tiles)
        .getByRole("link", { name: "New chat" })
        .getAttribute("href"),
    ).toBe("/chat?project=pinned");

    const table = screen.getByRole("table");
    expect(within(table).getByText("Plain project")).toBeTruthy();
    expect(within(table).queryByText("Pinned project")).toBeNull();

    await userEvent.click(
      within(tiles).getByRole("button", { name: "Unpin Pinned project" }),
    );
    expect(mockPin).toHaveBeenCalledWith({ id: "pinned", pinned: false });
  });

  it("asks for the pinned tiles and the table's page separately, the page from the URL", () => {
    params = new URLSearchParams("page=2&pageSize=10");
    mockProjects = [
      makeProject({
        id: "pinned",
        name: "Pinned project",
        pinnedAt: "2026-02-01T00:00:00.000Z",
      }),
      ...Array.from({ length: 15 }, (_, i) =>
        makeProject({ id: `p${i + 1}`, name: `Project ${i + 1}` }),
      ),
    ];
    render(<NextProjectsPage />);

    expect(mockUseProjects).toHaveBeenCalledWith(
      expect.objectContaining({ pinned: true, limit: 100, offset: 0 }),
    );
    expect(mockUseProjects).toHaveBeenCalledWith(
      expect.objectContaining({ pinned: false, limit: 10, offset: 10 }),
    );
    expect(screen.getByText("Pinned project")).toBeTruthy();
    expect(screen.getByText("Project 11")).toBeTruthy();
    expect(screen.queryByText("Project 10")).toBeNull();
  });

  it("asks in chat for the reader's own, and for everything they pinned", () => {
    vi.mocked(usePathname).mockReturnValue("/next/projects");
    mockProjects = [makeProject({ id: "plain", name: "Plain project" })];
    render(<NextProjectsPage />);
    expect(mockUseProjects).toHaveBeenCalledWith(
      expect.objectContaining({ pinned: false, access: ["mine", "shared"] }),
    );
    expect(mockUseProjects).toHaveBeenCalledWith(
      expect.objectContaining({
        pinned: true,
        access: expect.arrayContaining(["org"]),
      }),
    );
    expect(
      screen.getByRole("link", { name: "All projects" }).getAttribute("href"),
    ).toBe("/next/registries/projects");
  });

  it("opens a row's project page, but pinning stays on the list", async () => {
    mockProjects = [makeProject({ id: "owner", name: "Owner project" })];
    render(<NextProjectsPage />);

    await userEvent.click(
      screen.getByRole("button", { name: "Pin Owner project" }),
    );
    expect(mockPin).toHaveBeenCalledWith({ id: "owner", pinned: true });
    expect(push).not.toHaveBeenCalled();

    await userEvent.click(screen.getByText("Owner project").closest("tr")!);
    expect(push).toHaveBeenCalledWith("/projects/owner");
  });

  it("edits and deletes a project from its menu, counting the schedules that go with it", async () => {
    mockProjects = [makeProject({ id: "owner", name: "Owner project" })];
    render(<NextProjectsPage />);

    await userEvent.click(
      screen.getByRole("button", { name: "More actions for Owner project" }),
    );
    await userEvent.click(
      screen.getByRole("menuitem", { name: /Edit details/ }),
    );
    expect(screen.getByText("Edit dialog for owner")).toBeTruthy();

    await userEvent.click(
      screen.getByRole("button", { name: "More actions for Owner project" }),
    );
    await userEvent.click(screen.getByRole("menuitem", { name: /Delete/ }));
    const dialog = screen.getByRole("dialog", {
      name: "Delete Owner project?",
    });
    expect(
      within(dialog).getByText(/2 scheduled tasks and their run history/),
    ).toBeTruthy();
    await userEvent.click(
      within(dialog).getByRole("button", { name: "Delete" }),
    );
    expect(mockDelete).toHaveBeenCalledWith({ id: "owner" });
  });

  it("says why a shared project can't be changed or selected", async () => {
    vi.mocked(useHasPermissions).mockImplementation(
      (_permissions, scope) =>
        ({ data: scope !== "*" }) as ReturnType<typeof useHasPermissions>,
    );
    mockProjects = [
      makeProject({ id: "shared", name: "Shared one", viewerRole: "shared" }),
    ];
    render(<NextProjectsPage />);

    await userEvent.click(
      screen.getByRole("button", { name: "More actions for Shared one" }),
    );
    const edit = screen.getByRole("menuitem", { name: /Edit details/ });
    expect(edit.getAttribute("aria-disabled")).toBe("true");
    expect(
      screen.getAllByText("Only its owner or a project admin can change it")
        .length,
    ).toBeGreaterThan(0);
  });

  it("names the owner of a project seen through oversight, and offers no pin on it", () => {
    mockProjects = [
      makeProject({
        id: "theirs",
        name: "Their project",
        viewerRole: "admin",
        ownerName: "Dana",
      }),
    ];
    render(<NextProjectsPage />);
    expect(screen.getByText("Owned by Dana")).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: "Pin Their project" }),
    ).toBeNull();
  });

  it("offers the first project when there are none", async () => {
    render(<NextProjectsPage />);
    expect(screen.getByText("No projects yet")).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
    await userEvent.click(
      screen.getAllByRole("button", { name: "New project" })[0],
    );
    expect(screen.getByText("New project dialog")).toBeTruthy();
  });

  it("explains a refused New project instead of hiding it", () => {
    vi.mocked(useHasPermissions).mockImplementation(
      (permissions) =>
        ({
          data: !permissions.project?.includes("create"),
        }) as ReturnType<typeof useHasPermissions>,
    );
    mockProjects = [makeProject({ id: "owner", name: "Owner project" })];
    render(<NextProjectsPage />);
    expect(
      screen
        .getByRole("button", { name: "New project" })
        .getAttribute("aria-disabled"),
    ).toBe("true");
  });

  it("leaves the table out when every project is pinned", () => {
    mockProjects = [
      makeProject({
        id: "pinned",
        name: "Pinned project",
        pinnedAt: "2026-02-01T00:00:00.000Z",
      }),
    ];
    render(<NextProjectsPage />);
    expect(screen.getByText("Pinned project")).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.queryByText("No projects yet")).toBeNull();
    expect(screen.queryByRole("region", { name: "All projects" })).toBeNull();
  });

  it("says a search matched nothing and offers the way back", async () => {
    params = new URLSearchParams("search=zzz");
    render(<NextProjectsPage />);
    expect(screen.getByText("No projects match your filters")).toBeTruthy();
    await userEvent.click(
      screen.getByRole("button", { name: "Clear filters" }),
    );
    expect(push).toHaveBeenCalledWith("/next/registries/projects", {
      scroll: false,
    });
  });

  it("lists the trash with Restore and Delete permanently, and no search", async () => {
    params = new URLSearchParams("status=deleted");
    vi.mocked(useIsGlobalAdmin).mockReturnValue({
      isGlobalAdmin: false,
      isLoading: false,
    });
    mockProjects = [
      makeProject({
        id: "trashed",
        name: "Trashed project",
        deletedAt: "2026-01-02T00:00:00.000Z",
      }),
    ];
    render(<NextProjectsPage />);

    // The deleted slice is its own request, not a filter of the live list.
    expect(mockUseProjects).toHaveBeenCalledWith(
      expect.objectContaining({ status: "deleted", pinned: undefined }),
    );
    expect(screen.queryByRole("searchbox")).toBeNull();
    expect(screen.queryByRole("region", { name: "Pinned" })).toBeNull();

    await userEvent.click(
      screen.getByRole("button", { name: "Restore Trashed project" }),
    );
    expect(mockRestore).toHaveBeenCalledWith({ id: "trashed" });

    await userEvent.click(
      screen.getByRole("button", { name: "More actions for Trashed project" }),
    );
    expect(
      screen.getByText(
        "Only an Admin or Platform Admin can permanently delete",
      ),
    ).toBeTruthy();
  });

  it("says the trash is empty rather than offering the first project", () => {
    params = new URLSearchParams("status=deleted");
    render(<NextProjectsPage />);
    expect(screen.getByText("No deleted projects")).toBeTruthy();
    expect(screen.queryByText("No projects yet")).toBeNull();
  });

  it("asks for the active slice everywhere but the trash", () => {
    mockProjects = [makeProject({ id: "plain", name: "Plain project" })];
    render(<NextProjectsPage />);
    expect(mockUseProjects).toHaveBeenCalledWith(
      expect.objectContaining({ status: undefined, pinned: false }),
    );
  });

  it("selects every matching project across pages and deletes them", async () => {
    mockProjects = Array.from({ length: 25 }, (_, i) =>
      makeProject({ id: `p${i + 1}`, name: `Project ${i + 1}` }),
    );
    render(<NextProjectsPage />);

    await userEvent.click(
      screen.getByRole("checkbox", {
        name: "Select all projects on this page",
      }),
    );
    expect(mockUseAllMatching).not.toHaveBeenCalledWith(expect.anything(), {
      enabled: true,
    });
    await userEvent.click(
      screen.getByRole("button", { name: "Select all 25" }),
    );
    // The table's rows are the unpinned ones, so that is what "all" walks.
    expect(mockUseAllMatching).toHaveBeenLastCalledWith(
      expect.objectContaining({ pinned: false }),
      { enabled: true },
    );
    expect(screen.getByText("All 25 selected")).toBeTruthy();

    await userEvent.click(screen.getByRole("button", { name: "Delete" }));
    const dialog = screen.getByRole("dialog", { name: "Delete 25 projects?" });
    await userEvent.click(
      within(dialog).getByRole("button", { name: "Delete" }),
    );
    expect(mockBulkDelete.mock.calls.at(-1)?.[0]).toHaveLength(25);
  });

  it("counts only the projects the bulk actions can change once every match is selected", async () => {
    params = new URLSearchParams("pageSize=1");
    // A member: changes their own projects, holds no grant on every project.
    vi.mocked(useHasPermissions).mockImplementation(
      (_permissions, scope) =>
        ({ data: scope !== "*" }) as ReturnType<typeof useHasPermissions>,
    );
    mockProjects = [
      makeProject({ id: "own-1", name: "Own one" }),
      makeProject({ id: "own-2", name: "Own two" }),
      makeProject({ id: "shared", name: "Shared one", viewerRole: "shared" }),
    ];
    render(<NextProjectsPage />);

    await userEvent.click(
      screen.getByRole("checkbox", {
        name: "Select all projects on this page",
      }),
    );
    await userEvent.click(screen.getByRole("button", { name: "Select all 3" }));
    expect(screen.getByText("All 2 selected")).toBeTruthy();
  });

  it("adds access to the selected projects", async () => {
    mockProjects = [
      makeProject({ id: "first", name: "First project" }),
      makeProject({ id: "second", name: "Second project" }),
    ];
    render(<NextProjectsPage />);

    await userEvent.click(
      screen.getByRole("checkbox", { name: "Select First project" }),
    );
    expect(screen.getByText("1 selected")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Add access" }));
    expect(screen.getByText("Add access to First project")).toBeTruthy();
  });

  it("offers a retry, not the add-key setup, when the keys request fails", async () => {
    const refetch = vi.fn();
    mockApiKeys = {
      hasAnyApiKey: false,
      isLoading: false,
      isLoadError: true,
      refetch,
    };
    render(<NextProjectsPage />);
    expect(screen.getByText("Couldn't load your LLM providers")).toBeTruthy();
    expect(screen.queryByText("Connect an LLM provider")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: /Retry/ }));
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it("asks for an LLM provider key before any project, without New project", () => {
    mockApiKeys = {
      hasAnyApiKey: false,
      isLoading: false,
      isLoadError: false,
      refetch: vi.fn(),
    };
    mockProjects = [makeProject({ id: "plain", name: "Plain project" })];
    render(<NextProjectsPage />);
    expect(screen.getByText("Connect an LLM provider")).toBeTruthy();
    expect(screen.queryByText("Plain project")).toBeNull();
    expect(screen.queryByRole("button", { name: "New project" })).toBeNull();
  });
});

type ProjectFixture = {
  id: string;
  name: string;
  description: string | null;
  icon: string | null;
  viewerRole: "owner" | "shared" | "admin";
  ownerName: string | null;
  conversationCount: number;
  visibility: "organization" | "team" | "user";
  pinnedAt: string | null;
  createdAt: string;
  deletedAt: string | null;
  labels: Array<{ key: string; value: string }>;
};

function makeProject(overrides: Partial<ProjectFixture>): ProjectFixture {
  return {
    id: "project-id",
    name: "Project",
    description: null,
    icon: null,
    viewerRole: "owner",
    ownerName: null,
    conversationCount: 0,
    visibility: "user",
    pinnedAt: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    deletedAt: null,
    labels: [],
    ...overrides,
  };
}
