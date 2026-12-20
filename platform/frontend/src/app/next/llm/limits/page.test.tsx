import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode, Ref } from "react";
import { useImperativeHandle } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LimitData } from "@/app/llm/(costs)/limits/_parts/limit-rules.utils";
import type { DefaultUserLimit } from "@/lib/default-user-limit.query";
import { useTeamLimitAccess } from "@/lib/limits-access";
import { usePathname, useRouter, useSearchParams } from "@/lib/navigation";
import NextLimitsPage from "./page";

const mockLimits = vi.fn();
const mockDefaults = vi.fn((): DefaultUserLimit[] => []);
const mockResetUsage = vi.fn();
const mockDeleteLimit = vi.fn();
const mockBulkDelete = vi.fn();
const mockSetFilters = vi.fn();
const mockOpenRoster = vi.fn();

vi.mock("@/lib/navigation");
vi.mock("@/lib/limits-access");
vi.mock("@/lib/organization.query", () => ({
  useOrganization: () => ({ data: { iacManagedLabel: null } }),
}));
vi.mock("@/lib/limits.query", () => ({
  useLimits: () => mockLimits(),
  useDeleteLimit: () => ({ mutateAsync: mockDeleteLimit, isPending: false }),
  useResetLimitUsage: () => ({ mutate: mockResetUsage, isPending: false }),
  useBulkDeleteLimits: () => ({ mutate: mockBulkDelete, isPending: false }),
}));
vi.mock("@/lib/default-user-limit.query", () => ({
  useDefaultUserLimits: () => ({ data: mockDefaults(), isLoading: false }),
  useDeleteDefaultUserLimit: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useUserLimitUsageTop: () => ({
    data: {
      summary: {
        organizationDefault: 12,
        organizationDefaultAt: 1,
        organizationDefaultNear: 2,
        environments: [],
      },
    },
  }),
}));
vi.mock("@/lib/llm-models.query", () => ({
  useLlmModelOptions: () => ({
    data: [
      { modelId: "gpt-4o", provider: "openai", description: "GPT-4o" },
      { modelId: "claude-opus", provider: "anthropic", description: "Opus" },
    ],
  }),
}));
vi.mock("@/lib/integration-overrides", () => ({
  useModelProviderCatalog: () => ({ label: (provider: string) => provider }),
}));
vi.mock("@/lib/entity-labels.query");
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
vi.mock("./_parts/use-limit-entities", () => ({
  useLimitEntities: () => ({
    nameOf: (limit: { entityType: string; entityId: string }) =>
      ({ "team-1": "Platform", "team-2": "Sales", "agent-1": "Support bot" })[
        limit.entityId
      ] ?? (limit.entityType === "organization" ? "Organization" : "Unknown"),
    environments: [],
    environmentsLoading: false,
  }),
}));
vi.mock("@/lib/hooks/use-data-table-query-params", () => ({
  useDataTableQueryParams: () => ({
    searchParams: params,
    setFilters: mockSetFilters,
    pageIndex: 0,
    pageSize: 10,
    setPagination: vi.fn(),
  }),
}));
vi.mock("../_parts/cost-management-page", () => ({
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
// The old page's form dialog and users drawer are embedded as they are and
// keep their own tests; here they only say what they were opened for.
vi.mock("@/app/llm/(costs)/limits/_parts/limit-form-dialog", () => ({
  LimitKindLabel: ({ limitType }: { limitType: string }) => (
    <span>{limitType === "token_cost" ? "Spend" : limitType}</span>
  ),
  LimitFormDialog: ({
    target,
  }: {
    target: { kind: string; limit?: { id: string } } | null;
  }) =>
    target ? (
      <div role="dialog">
        form for {target.kind} {target.limit?.id}
      </div>
    ) : null,
}));
vi.mock("@/app/llm/(costs)/limits/_parts/user-limits-overview", () => ({
  UserLimitsOverview: ({
    limitsTable,
    ref,
  }: {
    limitsTable: ReactNode;
    ref?: Ref<{ openRoster: (options: unknown) => void }>;
  }) => {
    useImperativeHandle(ref, () => ({ openRoster: mockOpenRoster }));
    return limitsTable;
  },
}));

Element.prototype.scrollIntoView = vi.fn();
Element.prototype.hasPointerCapture = vi.fn().mockReturnValue(false);
Element.prototype.setPointerCapture = vi.fn();
Element.prototype.releasePointerCapture = vi.fn();

let params: URLSearchParams;

const limitRow = (overrides: Partial<LimitData>): LimitData =>
  ({
    id: "limit-1",
    entityType: "team",
    entityId: "team-1",
    limitType: "token_cost",
    limitValue: 500,
    model: null,
    behavior: "hard",
    labels: [],
    reason: null,
    cleanupInterval: "1m",
    lastCleanup: null,
    createdAt: "2026-01-01",
    updatedAt: "2026-01-01",
    modelUsage: [{ model: "gpt-4o", cost: 12.4 }],
    ...overrides,
  }) as unknown as LimitData;

const platform = limitRow({ id: "platform" });
const sales = limitRow({
  id: "sales",
  entityId: "team-2",
  limitValue: 100,
  modelUsage: [{ model: "gpt-4o", cost: 95 }],
  model: ["gpt-4o"],
  behavior: "soft",
} as Partial<LimitData>);

const access = (overrides: Record<string, unknown> = {}) =>
  vi.mocked(useTeamLimitAccess).mockReturnValue({
    canRead: true,
    globalRead: true,
    isPending: false,
    allows: () => true,
    isLocked: () => false,
    ...overrides,
  } as unknown as ReturnType<typeof useTeamLimitAccess>);

beforeEach(() => {
  vi.clearAllMocks();
  params = new URLSearchParams();
  vi.mocked(useSearchParams).mockImplementation(
    () => params as unknown as ReturnType<typeof useSearchParams>,
  );
  vi.mocked(useRouter).mockReturnValue({
    push: vi.fn(),
    replace: vi.fn(),
  } as unknown as ReturnType<typeof useRouter>);
  vi.mocked(usePathname).mockReturnValue("/next/llm/limits");
  mockLimits.mockReturnValue({
    data: [platform, sales],
    isPending: false,
    isLoadingError: false,
  });
  mockDefaults.mockReturnValue([]);
  access();
});

const rowOf = (name: string) =>
  screen.getByRole("button", { name }).closest("tr") as HTMLElement;

describe("Cost Management > Overview", () => {
  it("lists each limit with its usage against the cap and its status", () => {
    render(<NextLimitsPage />);

    const platformRow = rowOf("Platform");
    expect(within(platformRow).getByText("$12.40")).toBeInTheDocument();
    expect(within(platformRow).getByText("/ $500")).toBeInTheDocument();
    expect(within(platformRow).getByText("All models")).toBeInTheDocument();

    const salesRow = rowOf("Sales");
    expect(within(salesRow).getByText("Critical")).toBeInTheDocument();
    expect(within(salesRow).getByText("Soft")).toBeInTheDocument();
    expect(within(salesRow).getByText("GPT-4o")).toBeInTheDocument();
  });

  it("opens the limit form to add a limit, and from a row's name to edit it", async () => {
    render(<NextLimitsPage />);

    await userEvent.click(screen.getByRole("button", { name: "Add limit" }));
    expect(screen.getByRole("dialog")).toHaveTextContent("form for create");

    await userEvent.click(screen.getByRole("button", { name: "Platform" }));
    expect(screen.getByRole("dialog")).toHaveTextContent(
      "form for limit platform",
    );
  });

  it("opens the limit an ?edit= link names", () => {
    params = new URLSearchParams({ edit: "sales" });

    render(<NextLimitsPage />);

    expect(screen.getByRole("dialog")).toHaveTextContent(
      "form for limit sales",
    );
  });

  it("keeps Add limit visible but refused without permission", () => {
    access({ allows: () => false });

    render(<NextLimitsPage />);

    expect(screen.getByRole("button", { name: "Add limit" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
  });

  it("filters by the status in the URL and by search", () => {
    params = new URLSearchParams({ status: "danger" });
    const { unmount } = render(<NextLimitsPage />);
    expect(screen.queryByRole("button", { name: "Platform" })).toBeNull();
    expect(screen.getByRole("button", { name: "Sales" })).toBeInTheDocument();
    unmount();

    params = new URLSearchParams({ search: "plat" });
    render(<NextLimitsPage />);
    expect(
      screen.getByRole("button", { name: "Platform" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Sales" })).toBeNull();
  });

  it("says when nothing matches, and clears every filter", async () => {
    params = new URLSearchParams({ search: "nothing", units: "requests" });

    render(<NextLimitsPage />);

    expect(
      screen.getByText("No limits match your filters"),
    ).toBeInTheDocument();
    await userEvent.click(
      screen.getByRole("button", { name: "Clear filters" }),
    );
    expect(mockSetFilters).toHaveBeenCalledWith(
      expect.objectContaining({
        search: null,
        status: null,
        units: null,
        appliedTo: null,
        entityId: null,
        model: null,
        labels: null,
      }),
    );
  });

  it("starts with an empty card before the first limit", () => {
    mockLimits.mockReturnValue({
      data: [],
      isPending: false,
      isLoadingError: false,
    });

    render(<NextLimitsPage />);

    expect(screen.getByText("No limits yet")).toBeInTheDocument();
  });

  it("offers a retry when the limits fail to load", async () => {
    const refetch = vi.fn();
    mockLimits.mockReturnValue({
      data: undefined,
      isPending: false,
      isLoadingError: true,
      error: new Error("boom"),
      refetch,
    });

    render(<NextLimitsPage />);

    expect(screen.getByText("Couldn't load usage limits")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /Retry/ }));
    expect(refetch).toHaveBeenCalled();
  });

  it("resets a spend limit's usage after confirming", async () => {
    render(<NextLimitsPage />);

    await userEvent.click(
      screen.getByRole("button", {
        name: "More actions for Platform spend limit",
      }),
    );
    await userEvent.click(
      screen.getByRole("menuitem", { name: /Reset usage/ }),
    );
    const dialog = screen.getByRole("dialog", {
      name: "Reset usage for Platform?",
    });
    expect(dialog).toHaveTextContent("Spend goes from $12.40 back to $0");
    await userEvent.click(
      within(dialog).getByRole("button", { name: "Reset usage" }),
    );
    expect(mockResetUsage).toHaveBeenCalledWith(
      { id: "platform" },
      expect.anything(),
    );
  });

  it("deletes a limit after confirming", async () => {
    render(<NextLimitsPage />);

    await userEvent.click(
      screen.getByRole("button", {
        name: "More actions for Sales spend limit",
      }),
    );
    await userEvent.click(screen.getByRole("menuitem", { name: /Delete/ }));
    await userEvent.click(
      within(
        screen.getByRole("dialog", { name: "Delete the limit on Sales?" }),
      ).getByRole("button", { name: "Delete" }),
    );
    expect(mockDeleteLimit).toHaveBeenCalledWith({ id: "sales" });
  });

  it("says why a ceiling set above a team admin can't be changed", async () => {
    access({ isLocked: () => true });

    render(<NextLimitsPage />);

    // Not a link to the editor; the reason is the row's note.
    expect(screen.queryByRole("button", { name: "Platform" })).toBeNull();
    expect(
      screen.getAllByText(/managed by an organization limit manager/).length,
    ).toBeGreaterThan(0);
  });

  it("deletes the selected limits together", async () => {
    render(<NextLimitsPage />);

    await userEvent.click(
      screen.getByRole("checkbox", { name: "Select Platform spend limit" }),
    );
    await userEvent.click(screen.getByRole("button", { name: /Delete/ }));
    await userEvent.click(
      within(screen.getByRole("dialog", { name: "Delete 1 limit?" })).getByRole(
        "button",
        { name: "Delete" },
      ),
    );
    expect(mockBulkDelete).toHaveBeenCalledWith([platform], expect.anything());
  });

  it("lists a default user limit with who it covers, and opens them", async () => {
    mockDefaults.mockReturnValue([
      {
        id: "default-1",
        environmentId: null,
        limitValue: 50,
        model: null,
        cleanupInterval: "1m",
      } as unknown as DefaultUserLimit,
    ]);

    render(<NextLimitsPage />);

    expect(screen.getByText("1 at limit")).toBeInTheDocument();
    expect(screen.getByText("2 near limit")).toBeInTheDocument();
    await userEvent.click(
      screen.getByRole("button", { name: "View usage of 12 users" }),
    );
    expect(mockOpenRoster).toHaveBeenCalledWith({ filter: "default" });
  });
});
