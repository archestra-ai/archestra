import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  render as rtlRender,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useMcpRegistryIssueIndex } from "@/lib/mcp/mcp-registry.query";
import { useMcpServers } from "@/lib/mcp/mcp-server.query";
import { useMcpToolCalls } from "@/lib/mcp/mcp-tool-call.query";
import { usePathname, useRouter, useSearchParams } from "@/lib/navigation";
import McpGatewayLogsPage from "./page.client";

// The cmdk-backed picker reaches for pointer-capture / scrollIntoView /
// ResizeObserver, which jsdom omits.
Element.prototype.scrollIntoView = vi.fn();
Element.prototype.hasPointerCapture = vi.fn().mockReturnValue(false);
Element.prototype.setPointerCapture = vi.fn();
Element.prototype.releasePointerCapture = vi.fn();
globalThis.ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
};

// Legacy behavior fixtures remain local; real HTTP paging is covered by the
// remote-selector integration suite.
const agentOptions = vi.hoisted(() => ({ rows: [] as unknown[] }));
const agentRows = () => ({ data: agentOptions.rows as never[] });
vi.mock("@/lib/agent-options.query", () => ({
  useAgentOptionsByIds: () => agentRows(),
  useAgentOptionIds: () => ({
    data: (agentRows().data ?? []).map((row: { id: string }) => row.id),
    isSuccess: true,
  }),
  useAgentOptionsPage: (params: { search?: string }) => {
    const result = agentRows();
    const search = params.search?.trim().toLowerCase() ?? "";
    const rows = (result.data ?? []).filter(
      (row: {
        name?: string;
        description?: string | null;
        authorEmail?: string | null;
      }) =>
        !search ||
        [row.name, row.description, row.authorEmail].some((value) =>
          value?.toLowerCase().includes(search),
        ),
    );
    return {
      data: {
        pages: [
          { data: rows, pagination: { hasNext: false, nextCursor: null } },
        ],
      },
      isSuccess: true,
      isLoading: false,
      isPending: false,
      isError: false,
      hasNextPage: false,
      isFetchingNextPage: false,
      fetchNextPage: vi.fn(),
      refetch: vi.fn(),
    };
  },
}));

vi.mock("@/lib/navigation");
vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/hooks/use-app-name");
vi.mock("@/lib/organization.query");

vi.mock("@/lib/mcp/internal-mcp-catalog.query", () => ({
  useMcpCatalogCredentialPreflight: () => ({ data: [] }),
}));
vi.mock("@/lib/mcp/mcp-registry.query", () => ({
  useMcpRegistryIssueIndex: vi.fn(),
}));
vi.mock("@/lib/mcp/mcp-server.query", () => ({ useMcpServers: vi.fn() }));
vi.mock("@/lib/mcp/mcp-tool-call.query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/mcp/mcp-tool-call.query")>()),
  useMcpToolCalls: vi.fn(),
}));

// Two users can each name their own gateway "My Gateway", so the filter has to
// carry enough context to tell them apart.
const personalGateway = {
  id: "g1",
  name: "My Gateway",
  agentType: "mcp_gateway",
  scope: "personal",
  authorEmail: "owner@example.com",
};

const orgGateway = {
  id: "g2",
  name: "Shared Gateway",
  agentType: "mcp_gateway",
  scope: "org",
};

const push = vi.fn();

// The registry's issue index as the display hook reads it: install names and
// their catalog items. Tests set these before rendering.
let registryServers: Array<{ name: string; catalogId: string }> = [];
let registryCatalogItems: Array<{
  id: string;
  name: string;
  icon?: string;
  iconUrl?: string;
}> = [];

// role="combobox" takes no accessible name from its contents, so the trigger is
// addressed by the label it renders.
async function openGatewayFilter(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByText("All Agents & MCP Gateways"));
}

describe("McpGatewayLogsPage filters", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(useRouter).mockReturnValue({
      push,
      replace: vi.fn(),
    } as unknown as ReturnType<typeof useRouter>);
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams() as unknown as ReturnType<typeof useSearchParams>,
    );
    vi.mocked(usePathname).mockReturnValue("/mcp/logs");
    agentOptions.rows = [personalGateway, orgGateway];
    vi.mocked(useMcpServers).mockReturnValue({
      data: [],
    } as unknown as ReturnType<typeof useMcpServers>);
    vi.mocked(useHasPermissions).mockReturnValue({
      data: true,
    } as ReturnType<typeof useHasPermissions>);
    registryServers = [];
    registryCatalogItems = [];
    vi.mocked(useMcpRegistryIssueIndex).mockImplementation(
      () =>
        ({
          data: {
            servers: registryServers,
            catalogItems: registryCatalogItems,
          },
        }) as unknown as ReturnType<typeof useMcpRegistryIssueIndex>,
    );
    vi.mocked(useMcpToolCalls).mockReturnValue({
      data: {
        data: [],
        pagination: { limit: 10, nextCursor: null, hasNext: false },
      },
      isFetching: false,
    } as unknown as ReturnType<typeof useMcpToolCalls>);
  });

  it("shows the owner email of a personal gateway alongside its name", async () => {
    const user = userEvent.setup();
    render(<McpGatewayLogsPage />);

    await openGatewayFilter(user);

    const option = await screen.findByRole("option", { name: /My Gateway/ });
    expect(within(option).getByText("owner@example.com")).toBeVisible();
  });

  it("shows no owner email for a non-personal gateway", async () => {
    const user = userEvent.setup();
    render(<McpGatewayLogsPage />);

    await openGatewayFilter(user);

    const option = await screen.findByRole("option", {
      name: /Shared Gateway/,
    });
    expect(within(option).queryByText("owner@example.com")).toBeNull();
  });

  // A bookmarked filter outlives the gateway it points at; the picker must not
  // claim "All Agents & MCP Gateways" while the table is still filtered.
  it("does not read as unfiltered when the pinned gateway no longer resolves", () => {
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams({
        profileId: "deleted-gateway",
      }) as unknown as ReturnType<typeof useSearchParams>,
    );

    render(<McpGatewayLogsPage />);

    expect(screen.getByText("Filter by Agent")).toBeVisible();
    expect(screen.queryByText("All Agents & MCP Gateways")).toBeNull();
  });

  it("filters tool calls by the picked gateway", async () => {
    const user = userEvent.setup();
    render(<McpGatewayLogsPage />);

    await openGatewayFilter(user);
    await user.click(await screen.findByText("My Gateway"));

    expect(push).toHaveBeenCalledWith(
      expect.stringContaining("profileId=g1"),
      expect.anything(),
    );
    expect(vi.mocked(useMcpToolCalls)).toHaveBeenLastCalledWith(
      expect.objectContaining({ agentId: "g1" }),
    );
  });

  it("filters tool calls by the picked user", async () => {
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams({
        userId: "user-alex",
      }) as unknown as ReturnType<typeof useSearchParams>,
    );

    render(<McpGatewayLogsPage />);

    expect(vi.mocked(useMcpToolCalls)).toHaveBeenLastCalledWith(
      expect.objectContaining({ userId: "user-alex" }),
    );
  });

  // Without log:admin the server scopes the listing to the caller anyway.
  it("offers no user filter without log:admin", () => {
    vi.mocked(useHasPermissions).mockReturnValue({
      data: false,
    } as ReturnType<typeof useHasPermissions>);

    render(<McpGatewayLogsPage />);

    expect(screen.queryByText("All Users")).toBeNull();
  });

  it("distinguishes MCP server installations by owner instead of installation id", async () => {
    vi.mocked(useMcpServers).mockReturnValue({
      data: [
        {
          name: "document-search-installation-a1b2c3",
          catalogName: "Document Search",
          catalogId: "document-search-catalog",
          scope: "personal",
          ownerEmail: "first.owner@example.com",
        },
        {
          name: "document-search-installation-d4e5f6",
          catalogName: "Document Search",
          catalogId: "document-search-catalog",
          scope: "personal",
          ownerEmail: "second.owner@example.com",
        },
      ],
    } as unknown as ReturnType<typeof useMcpServers>);
    registryServers = [
      {
        name: "document-search-installation-a1b2c3",
        catalogId: "document-search-catalog",
      },
      {
        name: "document-search-installation-d4e5f6",
        catalogId: "document-search-catalog",
      },
    ];
    registryCatalogItems = [
      {
        id: "document-search-catalog",
        name: "Document Search",
        icon: "📚",
      },
    ];
    const user = userEvent.setup();
    render(<McpGatewayLogsPage />);

    await user.click(
      screen.getByRole("combobox", { name: "Filter by MCP server" }),
    );
    expect(screen.getByPlaceholderText("Search MCP servers…")).toBeVisible();
    expect(screen.getAllByText("📚")).toHaveLength(2);
    expect(screen.getByText("first.owner@example.com")).toBeVisible();
    expect(screen.getByText("second.owner@example.com")).toBeVisible();
    expect(
      screen.queryByText("document-search-installation-a1b2c3"),
    ).toBeNull();
    await user.click(
      screen.getByRole("option", {
        name: /Document Search.*first\.owner@example\.com/,
      }),
    );

    expect(push).toHaveBeenCalledWith(
      expect.stringContaining(
        "mcpServerName=document-search-installation-a1b2c3",
      ),
      expect.anything(),
    );
  });

  it("uses the installation scope when an MCP server owner is unavailable", async () => {
    vi.mocked(useMcpServers).mockReturnValue({
      data: [
        {
          name: "shared-search-installation",
          catalogName: "Document Search",
          catalogId: "document-search-catalog",
          scope: "org",
          ownerEmail: null,
        },
      ],
    } as unknown as ReturnType<typeof useMcpServers>);
    registryServers = [
      {
        name: "shared-search-installation",
        catalogId: "document-search-catalog",
      },
    ];
    registryCatalogItems = [
      { id: "document-search-catalog", name: "Document Search", icon: "📚" },
    ];
    const user = userEvent.setup();
    render(<McpGatewayLogsPage />);

    await user.click(
      screen.getByRole("combobox", { name: "Filter by MCP server" }),
    );

    expect(screen.getByText("Organization installation")).toBeVisible();
    expect(screen.queryByText("shared-search-installation")).toBeNull();
  });

  // The install list only labels the filter's options; the page's own rows
  // read names and icons from the registry's issue index, which every page
  // already holds.
  it("loads the install list only once the server filter opens", async () => {
    const user = userEvent.setup();
    render(<McpGatewayLogsPage />);

    expect(vi.mocked(useMcpServers)).toHaveBeenLastCalledWith({
      includeAssignedAgents: false,
      enabled: false,
    });

    await user.click(
      screen.getByRole("combobox", { name: "Filter by MCP server" }),
    );

    await waitFor(() =>
      expect(vi.mocked(useMcpServers)).toHaveBeenLastCalledWith({
        includeAssignedAgents: false,
        enabled: true,
      }),
    );
  });

  describe("call rows", () => {
    beforeEach(() => {
      vi.mocked(useMcpServers).mockReturnValue({
        data: [
          {
            name: "document-search-deployment",
            catalogName: "Document Search",
            catalogId: "document-search-catalog",
          },
        ],
      } as unknown as ReturnType<typeof useMcpServers>);
      registryServers = [
        {
          name: "document-search-deployment",
          catalogId: "document-search-catalog",
        },
      ];
      registryCatalogItems = [
        {
          id: "document-search-catalog",
          name: "Document Search",
          icon: "📚",
        },
      ];
    });

    it("shows the call, its gateway, credential, duration and time", () => {
      mockCalls([makeCall()]);

      render(<McpGatewayLogsPage />);

      for (const header of [
        "Call",
        "Gateway",
        "Credential",
        "Status",
        "Duration",
        "Time",
      ]) {
        expect(
          screen.getByRole("columnheader", { name: header }),
        ).toBeInTheDocument();
      }
      expect(screen.getByText("search_documents")).toBeVisible();
      expect(screen.getByText("Document Search")).toBeVisible();
      expect(screen.getByText("📚")).toBeInTheDocument();
      expect(screen.getByText("Demo Admin")).toBeVisible();
      expect(screen.getByText(orgGateway.name)).toBeVisible();
      expect(screen.getByText("386ms")).toBeVisible();
      expect(screen.queryByText(/raw argument only belongs/)).toBeNull();
    });

    it("says the caller's own connection without repeating their name", () => {
      mockCalls([
        makeCall({
          toolResult: {
            content: [],
            _meta: {
              archestraExecutedAs: {
                kind: "personal",
                ownerUserId: "user-1",
                ownerName: "Demo Admin",
              },
            },
          },
        }),
      ]);

      render(<McpGatewayLogsPage />);

      expect(screen.getByText("Own connection")).toBeVisible();
      expect(screen.getAllByText("Demo Admin")).toHaveLength(1);
    });

    it("names whose connection served the call when it is not the caller's", () => {
      mockCalls([
        makeCall({
          toolResult: {
            content: [],
            _meta: {
              archestraExecutedAs: {
                kind: "personal",
                ownerUserId: "user-2",
                ownerName: "Grace Hopper",
              },
            },
          },
        }),
      ]);

      render(<McpGatewayLogsPage />);

      expect(screen.getByText("Grace Hopper's connection")).toBeVisible();
    });

    it("flags a failed call with its error and names the team credential", () => {
      mockCalls([
        makeCall({
          toolResult: {
            isError: true,
            content: [{ type: "text", text: "Forbidden: missing scope" }],
            _meta: {
              archestraExecutedAs: {
                kind: "team",
                teamId: "team-1",
                teamName: "Support",
              },
            },
          },
        }),
      ]);

      render(<McpGatewayLogsPage />);

      // The Status column names the outcome; the reason stays on the row.
      expect(screen.getByText("Error")).toBeVisible();
      expect(screen.getByText("Forbidden: missing scope")).toBeVisible();
      expect(screen.getByText("Support")).toBeVisible();
    });
  });

  it("opens a call recorded in an LLM session in that session's trace", async () => {
    const user = userEvent.setup();
    mockCalls([makeCall({ id: "call-linked", sessionId: "session-1" })]);

    render(<McpGatewayLogsPage />);
    await user.click(screen.getByText("search_documents"));

    expect(push).toHaveBeenCalledWith(
      "/llm/logs/session-1?toolCall=call-linked",
    );
  });

  it("opens a call with no session on its own page", async () => {
    const user = userEvent.setup();
    mockCalls([makeCall({ id: "call-bare", sessionId: null })]);

    render(<McpGatewayLogsPage />);
    await user.click(screen.getByText("search_documents"));

    expect(push).toHaveBeenCalledWith("/mcp/logs/call-bare");
  });
});

function makeCall(overrides: Record<string, unknown> = {}) {
  return {
    id: "call-1",
    durationMs: 386,
    ownerType: "agent",
    agentId: orgGateway.id,
    appId: null,
    mcpServerName: "document-search-deployment",
    method: "tools/call",
    toolCall: {
      id: "tool-call-1",
      name: "documents__search_documents",
      arguments: { query: "raw argument only belongs in details" },
    },
    toolResult: { isError: false, content: [] },
    userId: "user-1",
    authMethod: "session",
    source: "api",
    sessionId: null,
    llmToolCallId: null,
    createdAt: "2026-08-23T16:30:00.000Z",
    userName: "Demo Admin",
    appName: null,
    ...overrides,
  };
}

function mockCalls(calls: ReturnType<typeof makeCall>[]) {
  vi.mocked(useMcpToolCalls).mockReturnValue({
    data: {
      data: calls,
      pagination: { limit: 10, nextCursor: null, hasNext: false },
    },
    isFetching: false,
  } as unknown as ReturnType<typeof useMcpToolCalls>);
}

function render(element: React.ReactElement) {
  return rtlRender(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      {element}
    </QueryClientProvider>,
  );
}
