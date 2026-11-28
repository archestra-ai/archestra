import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuditLog } from "@/lib/audit-log/audit-log.query";
import { usePathname, useRouter, useSearchParams } from "@/lib/navigation";
import { ALL_ACTOR_TYPES, ALL_OUTCOMES } from "./audit-log-action-labels";
import { AuditLogTable } from "./audit-log-table";

/**
 * Contract: AuditLogTable — compact columns (Resource / Actor / Time),
 * with network metadata reserved for the detail dialog,
 * resource NAME shown in grid (denormalized, snapshot fallback) for the
 * high-signal picker types only, while the raw resource id stays hidden,
 * detail dialog on row click, structured URL-driven filters (incl. the entity
 * picker → resourceId) + clear resets cursor pagination.
 */

global.ResizeObserver = class ResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
};

Element.prototype.scrollIntoView = vi.fn();
Element.prototype.hasPointerCapture = vi.fn().mockReturnValue(false);
Element.prototype.setPointerCapture = vi.fn();
Element.prototype.releasePointerCapture = vi.fn();

const mockUseAuditLogs = vi.fn();
const mockUseMemberSearch = vi.fn();
const mockUseResourceSearch = vi.fn();

vi.mock("@/lib/navigation");

vi.mock("@/lib/audit-log/audit-log.query", async () => {
  const actual = await vi.importActual<
    typeof import("@/lib/audit-log/audit-log.query")
  >("@/lib/audit-log/audit-log.query");
  return {
    ...actual,
    useAuditLogs: (...args: unknown[]) => mockUseAuditLogs(...args),
    useAuditLogResourceSearch: (...args: unknown[]) =>
      mockUseResourceSearch(...args),
  };
});

vi.mock("@/lib/member.query", () => ({
  useMemberSearch: (...args: unknown[]) => mockUseMemberSearch(...args),
}));

function makeEvent(overrides: Partial<AuditLog> = {}): AuditLog {
  return {
    id: "evt-1",
    eventSequence: 1,
    organizationId: "org-1",
    actorId: "user-1",
    actorType: "user",
    actorName: "Ada Lovelace",
    actorEmail: "ada@example.com",
    impersonatedBy: null,
    impersonatedByEmail: null,
    action: "agent.updated",
    outcome: "success",
    resourceType: "agent",
    resourceId: "agent-123",
    resourceName: null,
    before: { name: "Old name" },
    after: { name: "New name" },
    httpMethod: "PATCH",
    httpPath: "/api/agents/agent-123",
    httpRoute: "/api/agents/:id",
    httpStatus: 200,
    requestId: "req-abc-123",
    sourceIp: "10.0.0.1",
    userAgent: "Mozilla/5.0",
    occurredAt: new Date("2026-05-13T10:00:00Z").toISOString(),
    createdAt: new Date("2026-05-13T10:00:00Z").toISOString(),
    ...overrides,
  };
}

function makeEmptyPagination() {
  return {
    limit: 10,
    nextCursor: null,
    hasNext: false,
  };
}

function makePagination() {
  return {
    limit: 10,
    nextCursor: null,
    hasNext: false,
  };
}

function withRows(events: AuditLog[]) {
  return {
    data: { data: events, pagination: makePagination() },
    isFetching: false,
    refetch: vi.fn(),
  };
}

function withEmpty() {
  return {
    data: { data: [], pagination: makeEmptyPagination() },
    isFetching: false,
    refetch: vi.fn(),
  };
}

function withLoadError(refetch = vi.fn()) {
  return {
    data: undefined,
    isFetching: false,
    isLoadingError: true,
    refetch,
  };
}

function renderTable() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <AuditLogTable />
    </QueryClientProvider>,
  );
}

describe("AuditLogTable", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(useRouter).mockReturnValue({
      push: vi.fn(),
      replace: vi.fn(),
    } as unknown as ReturnType<typeof useRouter>);
    vi.mocked(usePathname).mockReturnValue("/audit/logs");
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams() as unknown as ReturnType<typeof useSearchParams>,
    );
    mockUseMemberSearch.mockReturnValue({
      users: [],
      isSearching: false,
      onSearchQueryChange: vi.fn(),
      emptyMessage: "No matching users found.",
    });
    mockUseResourceSearch.mockReturnValue({
      options: [],
      selected: undefined,
      onSearchQueryChange: vi.fn(),
      isSearching: false,
    });
  });

  it("renders rows returned from the query with actor, action, outcome and resource", () => {
    mockUseAuditLogs.mockReturnValue(withRows([makeEvent()]));

    renderTable();

    expect(screen.getByText("Ada Lovelace")).toBeInTheDocument();
    expect(screen.getByText("ada@example.com")).toBeInTheDocument();
    expect(screen.getByText("New name")).toBeInTheDocument();
    // The action leads the row; the resource and its type sit under it.
    expect(screen.getByText("Agent updated")).toBeInTheDocument();
    expect(screen.getByText("Success")).toBeInTheDocument();
    for (const header of ["Event", "Actor", "Status", "Time"]) {
      expect(
        screen.getByRole("columnheader", { name: header }),
      ).toBeInTheDocument();
    }
    expect(screen.getByText("PATCH · 200")).toBeInTheDocument();
    expect(screen.queryByText("10.0.0.1")).toBeNull();
  });

  it("action column renders the human label, not the raw dotted name", () => {
    mockUseAuditLogs.mockReturnValue(
      withRows([makeEvent({ action: "agent.created" })]),
    );

    renderTable();

    expect(screen.getByText("Agent created")).toBeInTheDocument();
    expect(screen.queryByText("agent.created")).not.toBeInTheDocument();
  });

  it("renders restore actions with a specific label", () => {
    mockUseAuditLogs.mockReturnValue(
      withRows([makeEvent({ action: "agent.restored" })]),
    );

    renderTable();

    expect(screen.getByText("Agent restored")).toBeInTheDocument();
    expect(screen.queryByText("Unknown create")).not.toBeInTheDocument();
  });

  it("names a denied outcome in the Status column", () => {
    mockUseAuditLogs.mockReturnValue(
      withRows([makeEvent({ outcome: "denied", httpStatus: 403 })]),
    );

    renderTable();

    expect(screen.getByText("Denied")).toBeInTheDocument();
    expect(screen.getByText("PATCH · 403")).toBeInTheDocument();
    expect(screen.queryByText("Success")).not.toBeInTheDocument();
  });

  it("says a change with no HTTP request came from the background", () => {
    mockUseAuditLogs.mockReturnValue(
      withRows([makeEvent({ httpMethod: null, httpStatus: null })]),
    );

    renderTable();

    expect(screen.getByText("Background")).toBeInTheDocument();
  });

  it("falls back to 'Deleted user' when the actor is null", () => {
    mockUseAuditLogs.mockReturnValue(
      withRows([
        makeEvent({
          actorId: null,
          actorName: null,
          actorEmail: null,
        }),
      ]),
    );

    renderTable();
    expect(screen.getByText("Deleted user")).toBeInTheDocument();
  });

  it("opens the event drawer when a row is clicked", async () => {
    mockUseAuditLogs.mockReturnValue(withRows([makeEvent()]));

    renderTable();

    const row = screen.getByText("Ada Lovelace").closest("tr");
    expect(row).not.toBeNull();
    if (!row) throw new Error("expected table row");
    await userEvent.click(row);

    const drawer = await screen.findByRole("dialog");
    expect(
      within(drawer).getByRole("heading", { name: "Agent updated" }),
    ).toBeInTheDocument();
    await userEvent.click(
      within(drawer).getByRole("tab", { name: "Overview" }),
    );
    expect(
      within(drawer).getByText("/api/agents/agent-123"),
    ).toBeInTheDocument();
    expect(within(drawer).getByText("10.0.0.1")).toBeInTheDocument();
  });

  it("does not render the resource_id in the table — only the resource type", () => {
    mockUseAuditLogs.mockReturnValue(
      withRows([
        makeEvent({
          resourceType: "agent",
          resourceId: "very-distinctive-agent-id-12345",
        }),
      ]),
    );

    renderTable();

    expect(screen.getByText("Agent")).toBeInTheDocument();
    expect(
      screen.queryByText("very-distinctive-agent-id-12345"),
    ).not.toBeInTheDocument();
  });

  it("renders the denormalized resource name next to the type badge", () => {
    mockUseAuditLogs.mockReturnValue(
      withRows([
        makeEvent({ resourceName: "Support Agent", before: null, after: null }),
      ]),
    );

    renderTable();

    expect(screen.getByText("Agent")).toBeInTheDocument();
    expect(screen.getByText("Support Agent")).toBeInTheDocument();
  });

  it("shows a bare type chip, without the name, for types outside the picker set", () => {
    mockUseAuditLogs.mockReturnValue(
      withRows([
        makeEvent({
          resourceType: "apiKey",
          resourceName: "Distinctive Key Name",
          before: null,
          after: null,
        }),
      ]),
    );

    renderTable();

    expect(screen.getByText("API key")).toBeInTheDocument();
    expect(screen.queryByText("Distinctive Key Name")).not.toBeInTheDocument();
  });

  it("falls back to the snapshot name for rows written before resource_name existed", () => {
    mockUseAuditLogs.mockReturnValue(
      withRows([
        makeEvent({
          resourceName: null,
          before: { name: "Legacy Snapshot Agent" },
          after: null,
        }),
      ]),
    );

    renderTable();

    expect(screen.getByText("Legacy Snapshot Agent")).toBeInTheDocument();
  });

  it("reads resourceId filter from URL params and passes to useAuditLogs", () => {
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams("resourceId=agent-xyz") as unknown as ReturnType<
        typeof useSearchParams
      >,
    );

    mockUseAuditLogs.mockReturnValue(withEmpty());

    renderTable();

    expect(mockUseAuditLogs).toHaveBeenCalledWith(
      expect.objectContaining({ resourceId: "agent-xyz" }),
    );
  });

  it("loads resource options only while the picker is open, then applies the picked resourceId", async () => {
    const push = vi.fn();
    vi.mocked(useRouter).mockReturnValue({
      push,
      replace: vi.fn(),
    } as unknown as ReturnType<typeof useRouter>);
    mockUseAuditLogs.mockReturnValue(withEmpty());
    mockUseResourceSearch.mockImplementation(({ enabled, resourceType }) => ({
      options:
        enabled && resourceType === "mcpServer"
          ? [
              {
                resourceType: "mcpServer",
                resourceId: "mcp-1",
                name: "context7",
              },
            ]
          : [],
      selected: undefined,
      onSearchQueryChange: vi.fn(),
      isSearching: false,
    }));

    renderTable();
    expect(mockUseResourceSearch).not.toHaveBeenCalledWith(
      expect.objectContaining({ enabled: true }),
    );

    await userEvent.click(
      screen.getByRole("button", { name: "Resource filter: All resources" }),
    );
    // Types on the left, that type's names on the right.
    await userEvent.click(
      await screen.findByRole("button", { name: "MCP servers" }),
    );
    await userEvent.click(
      await screen.findByRole("button", { name: /context7/i }),
    );

    expect(push).toHaveBeenCalled();
    const url = String(push.mock.calls[push.mock.calls.length - 1][0]);
    expect(url).toContain("resourceId=mcp-1");
    // Picking closes the picker, and a closed picker loads no options.
    expect(mockUseResourceSearch).toHaveBeenLastCalledWith(
      expect.objectContaining({ enabled: false }),
    );
  });

  it("drops a picked resource once the picked event rules its type out", () => {
    const push = vi.fn();
    vi.mocked(useRouter).mockReturnValue({
      push,
      replace: vi.fn(),
    } as unknown as ReturnType<typeof useRouter>);
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams(
        "action=team.created&resourceId=agent-1",
      ) as unknown as ReturnType<typeof useSearchParams>,
    );
    mockUseAuditLogs.mockReturnValue(withEmpty());
    mockUseResourceSearch.mockReturnValue({
      options: [],
      selected: {
        resourceType: "agent",
        resourceId: "agent-1",
        name: "My Assistant",
      },
      onSearchQueryChange: vi.fn(),
      isSearching: false,
    });

    renderTable();

    const url = String(push.mock.calls.at(-1)?.[0]);
    expect(url).toContain("action=team.created");
    expect(url).not.toContain("resourceId");
  });

  it("lists no names from the previous type while the next one loads", async () => {
    mockUseAuditLogs.mockReturnValue(withEmpty());
    mockUseResourceSearch.mockReturnValue({
      options: [
        { resourceType: "agent", resourceId: "agent-1", name: "Old agent" },
      ],
      selected: undefined,
      onSearchQueryChange: vi.fn(),
      isSearching: true,
      isPreviousData: true,
    });

    renderTable();
    await userEvent.click(
      screen.getByRole("button", { name: "Resource filter: All resources" }),
    );

    expect(await screen.findByText("Loading…")).toBeInTheDocument();
    expect(screen.queryByText("Old agent")).not.toBeInTheDocument();
  });

  it("labels a resource preselected from the URL without opening the picker", () => {
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams("resourceId=team-9") as unknown as ReturnType<
        typeof useSearchParams
      >,
    );
    mockUseAuditLogs.mockReturnValue(withEmpty());
    mockUseResourceSearch.mockReturnValue({
      options: [],
      selected: { resourceType: "team", resourceId: "team-9", name: "Ops" },
      onSearchQueryChange: vi.fn(),
      isSearching: false,
    });

    renderTable();

    expect(mockUseResourceSearch).toHaveBeenCalledWith(
      expect.objectContaining({ enabled: false, selectedResourceId: "team-9" }),
    );
    expect(
      screen.getByRole("button", { name: "Resource filter: Ops" }),
    ).toBeInTheDocument();
  });

  it("names an applied actor kind on the Actor filter", () => {
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams("actorType=service_account") as unknown as ReturnType<
        typeof useSearchParams
      >,
    );
    mockUseAuditLogs.mockReturnValue(withEmpty());

    renderTable();

    expect(
      screen.getByRole("button", { name: "Actor filter: Service accounts" }),
    ).toBeInTheDocument();
    expect(mockUseAuditLogs).toHaveBeenCalledWith(
      expect.objectContaining({ actorType: "service_account" }),
    );
  });

  it("keeps structured URL filters and removes retired free-text search", () => {
    const replace = vi.fn();
    vi.mocked(useRouter).mockReturnValue({
      push: vi.fn(),
      replace,
    } as unknown as ReturnType<typeof useRouter>);
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams(
        "action=agent.updated&resourceType=role&search=alice",
      ) as unknown as ReturnType<typeof useSearchParams>,
    );

    mockUseAuditLogs.mockReturnValue(withEmpty());

    renderTable();

    expect(mockUseAuditLogs).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "agent.updated",
        resourceType: "role",
      }),
    );
    expect(replace).toHaveBeenCalledWith(
      "/audit/logs?action=agent.updated&resourceType=role",
      { scroll: false },
    );
  });

  it("reads outcome filter from URL params and passes to useAuditLogs", () => {
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams("outcome=denied") as unknown as ReturnType<
        typeof useSearchParams
      >,
    );

    mockUseAuditLogs.mockReturnValue(withEmpty());

    renderTable();

    expect(mockUseAuditLogs).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: "denied" }),
    );
  });

  it("reads actorType filter from URL params and passes to useAuditLogs", () => {
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams("actorType=api_key") as unknown as ReturnType<
        typeof useSearchParams
      >,
    );

    mockUseAuditLogs.mockReturnValue(withEmpty());

    renderTable();

    expect(mockUseAuditLogs).toHaveBeenCalledWith(
      expect.objectContaining({ actorType: "api_key" }),
    );
  });

  it("reads actorId filter from URL params and passes to useAuditLogs", () => {
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams("actorId=user-xyz") as unknown as ReturnType<
        typeof useSearchParams
      >,
    );

    mockUseAuditLogs.mockReturnValue(withEmpty());

    renderTable();

    expect(mockUseAuditLogs).toHaveBeenCalledWith(
      expect.objectContaining({ actorId: "user-xyz" }),
    );
  });

  it("ignores an unknown outcome in the URL and passes undefined", () => {
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams("outcome=unknown_value") as unknown as ReturnType<
        typeof useSearchParams
      >,
    );

    mockUseAuditLogs.mockReturnValue(withEmpty());

    renderTable();

    expect(mockUseAuditLogs).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: undefined }),
    );
  });

  it("ALL_OUTCOMES covers success, failure, and denied", () => {
    expect(ALL_OUTCOMES).toContain("success");
    expect(ALL_OUTCOMES).toContain("failure");
    expect(ALL_OUTCOMES).toContain("denied");
    expect(ALL_OUTCOMES).toHaveLength(3);
  });

  it("ALL_ACTOR_TYPES covers user, api_key, service_account, sso, and system", () => {
    expect(ALL_ACTOR_TYPES).toContain("user");
    expect(ALL_ACTOR_TYPES).toContain("api_key");
    expect(ALL_ACTOR_TYPES).toContain("service_account");
    expect(ALL_ACTOR_TYPES).toContain("sso");
    expect(ALL_ACTOR_TYPES).toContain("system");
    expect(ALL_ACTOR_TYPES).toHaveLength(5);
  });

  it("renders the empty state when no rows and no filters are active", () => {
    mockUseAuditLogs.mockReturnValue(withEmpty());

    renderTable();
    expect(
      screen.getByText(/No audit events recorded yet/i),
    ).toBeInTheDocument();
  });

  it("shows a retry panel (not the empty state) when the query fails to load", async () => {
    const refetch = vi.fn();
    mockUseAuditLogs.mockReturnValue(withLoadError(refetch));

    renderTable();

    // A failed fetch must not be misread as "no events recorded".
    expect(
      screen.queryByText(/No audit events recorded yet/i),
    ).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: /retry/i }));
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it("keeps client network metadata out of the overview", () => {
    mockUseAuditLogs.mockReturnValue(
      withRows([
        makeEvent({
          sourceIp: "172.16.0.5",
          userAgent: null,
        }),
      ]),
    );

    renderTable();

    expect(screen.getByText("Time")).toBeInTheDocument();
    expect(screen.queryByText("Where")).toBeNull();
    expect(screen.queryByText("172.16.0.5")).toBeNull();
  });

  it("Clear filters resets URL search params via router.push", async () => {
    const push = vi.fn();
    vi.mocked(useRouter).mockReturnValue({
      push,
      replace: vi.fn(),
    } as unknown as ReturnType<typeof useRouter>);
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams(
        "action=agent.updated&search=findme&outcome=denied",
      ) as unknown as ReturnType<typeof useSearchParams>,
    );

    mockUseAuditLogs.mockReturnValue(withEmpty());

    renderTable();

    await userEvent.click(
      screen.getByRole("button", { name: /Clear filters/i }),
    );

    expect(push).toHaveBeenCalled();
    const url = String(push.mock.calls[push.mock.calls.length - 1][0]);
    expect(url).not.toContain("action=agent.updated");
    expect(url).not.toContain("search=findme");
    expect(url).not.toContain("outcome=denied");
  });
});
