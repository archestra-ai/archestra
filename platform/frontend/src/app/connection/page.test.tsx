import {
  archestraApiClient,
  archestraApiSdk,
  DocsPage,
  getDocsUrl,
} from "@archestra/shared";
import { NATIVE_SESSION_CLIENT_LABELS } from "@archestra/shared/connection-setup";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render as rtlRender,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import type { ReactElement, ReactNode } from "react";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { useAgentOptionsByIds } from "@/lib/agent-options.query";
import { useDefaultMcpGateway, useProfile } from "@/lib/agent.query";
import {
  useHasPermissions,
  useScopedCapabilities,
} from "@/lib/auth/auth.query";
import { useConfig, useFeature } from "@/lib/config/config.query";
import { postConnected } from "@/lib/connect-signal";
import { useGuardrailsDeployment } from "@/lib/guardrails-deployment.query";
import { useAppName } from "@/lib/hooks/use-app-name";
import { useLlmProxy } from "@/lib/llm-proxy.query";
import {
  useAllCatalogTools,
  useInternalMcpCatalog,
} from "@/lib/mcp/internal-mcp-catalog.query";
import { useSearchParams } from "@/lib/navigation";
import { organizationKeys, useOrganization } from "@/lib/organization.query";
import { usePlugins } from "@/lib/plugins/plugin.query";
import { markShellSeeded } from "@/lib/shell-deferral";
import { saveConnectChoices } from "./connect-choices";
import ConnectionPage from "./page";

const connectionFlowMock = vi.fn((_props: unknown) => (
  <div data-testid="connection-flow">
    <input aria-label="Selected gateway" defaultValue="Default gateway" />
  </div>
));
const refetchOrganizationMock = vi.fn();

const { catalogHookMock, rowsByIdsCache } = vi.hoisted(() => ({
  catalogHookMock: vi.fn(),
  rowsByIdsCache: new WeakMap<object, Map<string, unknown>>(),
}));

vi.mock("@/lib/navigation");
// The page loads each view as its own chunk. Resolve both before the tests
// render, so a test sees the view on its first render, as a server-rendered
// document does.
const dynamicViews = vi.hoisted(() => [] as Promise<unknown>[]);
vi.mock("@/lib/dynamic", () => ({
  default: (load: () => Promise<React.ComponentType<object>>) => {
    let View: React.ComponentType<object> | null = null;
    dynamicViews.push(
      load().then((loaded) => {
        View = loaded;
      }),
    );
    return (props: object) => (View ? <View {...props} /> : null);
  },
}));
beforeAll(async () => {
  await Promise.all(dynamicViews);
});
vi.mock("@/lib/clipboard");
vi.mock("@/lib/agent.query");
vi.mock("@/lib/agent-options.query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/agent-options.query")>()),
  useAgentOptionsByIds: vi.fn(),
}));
vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/config/config.query");
vi.mock("@/lib/guardrails-deployment.query");
vi.mock("@/lib/plugins/plugin.query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/plugins/plugin.query")>()),
  usePlugins: vi.fn(),
}));
vi.mock("@/lib/hooks/use-app-name");
vi.mock("@/lib/llm-proxy.query");
vi.mock("@/lib/mcp/internal-mcp-catalog.query", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/lib/mcp/internal-mcp-catalog.query")
  >()),
  useAllCatalogTools: vi.fn(),
  useInternalMcpCatalog: catalogHookMock,
}));
// A gateway's own catalogs are read by id; answer from the catalog mock.
vi.mock("@/lib/mcp/use-mcp-registry-rows-by-ids", () => ({
  useMcpRegistryRowsByIds: (ids: string[]) => {
    // Stable for the same rows and ids, as the real hook's result is.
    const rows = (catalogHookMock().data ?? []) as Array<{ id: string }>;
    const key = ids.join(",");
    let byIds = rowsByIdsCache.get(rows);
    if (!byIds) {
      byIds = new Map();
      rowsByIdsCache.set(rows, byIds);
    }
    let result = byIds.get(key);
    if (!result) {
      result = {
        data: rows.filter((row) => ids.includes(row.id)),
        isPending: false,
        isError: false,
      };
      byIds.set(key, result);
    }
    return result;
  },
}));
vi.mock("@/lib/organization.query");
vi.mock("@archestra/shared/api-sdk", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@archestra/shared/api-sdk")>()),
  getSkills: vi.fn(async () => ({ data: null })),
}));
vi.mock("@/components/page-layout", () => ({
  PageLayout: ({
    children,
    actionButton,
    title,
  }: {
    children: ReactNode;
    actionButton?: ReactNode;
    title: ReactNode;
  }) => (
    <>
      <h1>{title}</h1>
      {actionButton}
      {children}
    </>
  ),
}));
vi.mock("./connect-command-panel", () => ({
  ConnectCommandPanel: (props: {
    variant?: string;
    exclude?: readonly string[];
    onStarted?: () => void;
    onRoutingChange?: (routed: boolean) => void;
    terminal?: boolean;
    platform?: string;
  }) => (
    <div
      data-testid={props.variant === "download" ? "desktop-download" : "panel"}
      data-exclude={props.exclude?.join(",")}
      data-terminal={props.terminal ? "true" : undefined}
      data-platform={props.platform}
    >
      {props.onStarted && (
        <button type="button" onClick={props.onStarted}>
          Installer downloaded
        </button>
      )}
      {props.onRoutingChange && (
        <button type="button" onClick={() => props.onRoutingChange?.(false)}>
          No provider to route
        </button>
      )}
    </div>
  ),
}));
vi.mock("./connection-flow", () => ({
  ConnectionFlow: (props: unknown) => connectionFlowMock(props),
}));

function render(ui: ReactElement) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return rtlRender(ui, {
    wrapper: ({ children }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    ),
  });
}

/** Tool definitions and token counting start only after opening server details. */
async function requestToolCounts() {
  await userEvent.click(
    screen.getByRole("button", { name: /^\d+ MCP servers?$/ }),
  );
  await userEvent.keyboard("{Escape}");
}

function mockOrganization(overrides: Record<string, unknown>) {
  vi.mocked(useOrganization).mockReturnValue({
    data: {},
    isPending: false,
    isFetchedAfterMount: true,
    isFetching: false,
    isError: false,
    refetch: refetchOrganizationMock,
    ...overrides,
  } as unknown as ReturnType<typeof useOrganization>);
}

beforeEach(() => {
  vi.clearAllMocks();
  Element.prototype.scrollIntoView = vi.fn();
  vi.mocked(useAppName).mockReturnValue("Example Platform");
  vi.mocked(useHasPermissions).mockReturnValue({
    data: false,
  } as ReturnType<typeof useHasPermissions>);
  vi.mocked(useSearchParams).mockReturnValue(
    new URLSearchParams(
      "connectRequest=request&clientId=claude-code",
    ) as ReturnType<typeof useSearchParams>,
  );
  refetchOrganizationMock.mockResolvedValue({});
  vi.mocked(useDefaultMcpGateway).mockReturnValue({
    data: undefined,
  } as ReturnType<typeof useDefaultMcpGateway>);
  vi.mocked(useLlmProxy).mockReturnValue({
    data: undefined,
  } as ReturnType<typeof useLlmProxy>);
  vi.mocked(useProfile).mockReturnValue({
    data: undefined,
    isPending: false,
  } as ReturnType<typeof useProfile>);
  vi.mocked(useInternalMcpCatalog).mockReturnValue({
    data: [],
  } as unknown as ReturnType<typeof useInternalMcpCatalog>);
  vi.mocked(useAllCatalogTools).mockReturnValue({
    data: undefined,
  } as ReturnType<typeof useAllCatalogTools>);
  vi.mocked(useAgentOptionsByIds).mockReturnValue({
    data: [],
  } as unknown as ReturnType<typeof useAgentOptionsByIds>);
  vi.mocked(useConfig).mockReturnValue({
    data: undefined,
  } as ReturnType<typeof useConfig>);
  vi.mocked(usePlugins).mockReturnValue({
    data: undefined,
  } as ReturnType<typeof usePlugins>);
  vi.mocked(useGuardrailsDeployment).mockReturnValue({
    data: undefined,
  } as ReturnType<typeof useGuardrailsDeployment>);
});

describe("ConnectPage gateway footprint", () => {
  const api = setupServer();
  const previewUrl = "http://localhost:9000/api/agents/gw-1/mcp-tool-preview";

  beforeAll(() => api.listen({ onUnhandledRequest: "bypass" }));
  afterEach(() => api.resetHandlers());
  afterAll(() => api.close());

  function show(progressive = false) {
    archestraApiClient.setConfig({ baseUrl: "http://localhost:9000" });
    window.localStorage.clear();
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams("clientId=claude-code") as ReturnType<
        typeof useSearchParams
      >,
    );
    vi.mocked(useHasPermissions).mockReturnValue({ data: true } as ReturnType<
      typeof useHasPermissions
    >);
    vi.mocked(useProfile).mockReturnValue({
      data: {
        id: "gw-1",
        name: "Team gateway",
        slug: "team",
        accessAllTools: progressive,
        toolExposureMode: progressive ? "search_and_run_only" : "full",
        tools: ["read", "write", "hidden"].map((name) => ({
          name: `example__${name}`,
          catalogId: "catalog-1",
          description: name,
        })),
      },
      isPending: false,
    } as unknown as ReturnType<typeof useProfile>);
    vi.mocked(useInternalMcpCatalog).mockReturnValue({
      data: [
        {
          id: "catalog-1",
          name: "Example server",
          serverType: "remote",
          toolCount: 3,
        },
      ],
    } as unknown as ReturnType<typeof useInternalMcpCatalog>);
    mockOrganization({
      data: {
        connectionDefaultMcpGatewayId: "gw-1",
        connectionShownClientIds: ["claude-code", "codex"],
      },
    });
    return render(<ConnectionPage />);
  }

  const listed = (tokens: number) => ({
    toolExposureMode: "full",
    tools: [
      {
        name: "example__read",
        catalogId: "catalog-1",
        description: "Read items",
        tokens,
      },
      {
        name: "example__write",
        catalogId: "catalog-1",
        description: "Write items",
        tokens,
      },
    ],
  });

  it("counts served tools instead of catalog rows and changes the estimate with the client", async () => {
    let requests = 0;
    api.use(
      http.get(previewUrl, ({ request }) => {
        requests++;
        return HttpResponse.json(
          listed(
            new URL(request.url).searchParams.get("client") === "claude-code"
              ? 1200
              : 550,
          ),
        );
      }),
    );
    show();
    expect(screen.getByText("View tool counts and context cost")).toBeVisible();
    expect(requests).toBe(0);
    await requestToolCounts();
    const summary = screen.getByRole("complementary", {
      name: "What Claude Code gets",
    });
    expect(await within(summary).findByText("2 tools")).toBeVisible();
    expect(within(summary).getByText("~2.4K tokens")).toBeVisible();
    expect(within(summary).queryByText("3 tools")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: /Codex CLI$/ }));
    await requestToolCounts();
    expect(await screen.findByText("~1.1K tokens")).toBeVisible();
  });

  it("uses the preview's loading mode even when the cached profile has the old mode", async () => {
    api.use(
      http.get(previewUrl, () =>
        HttpResponse.json({
          ...listed(1200),
          toolExposureMode: "search_and_run_only",
        }),
      ),
    );
    show();
    await requestToolCounts();
    const summary = screen.getByRole("complementary", {
      name: "What Claude Code gets",
    });
    expect(
      await within(summary).findByText("2 tools loaded, more on demand"),
    ).toBeVisible();
    expect(within(summary).getByText("~2.4K tokens")).toBeVisible();
  });

  it.each([
    [11732, "~11.7K tokens"],
    [0, "~0 tokens"],
  ])(
    "shows provider total %i instead of summing fallback estimates",
    async (total, label) => {
      api.use(
        http.get(previewUrl, () =>
          HttpResponse.json({
            ...listed(8443),
            tokenCount: {
              total,
              source: "claude-provider",
              model: "claude-sonnet-5-5",
              observedAt: "2026-10-09T12:00:00.000Z",
            },
          }),
        ),
      );
      show();
      await requestToolCounts();
      const summary = screen.getByRole("complementary", {
        name: "What Claude Code gets",
      });
      expect(await within(summary).findByText(label)).toBeVisible();
      await userEvent.hover(
        within(summary).getByRole("button", { name: "How tools load" }),
      );
      expect(await screen.findByRole("tooltip")).toHaveTextContent(
        "Last matching provider count for claude-sonnet-5-5",
      );
      await userEvent.click(
        within(summary).getByRole("button", { name: "1 MCP server" }),
      );
      const dialog = await screen.findByRole("dialog");
      expect(within(dialog).getByText("Example server")).toBeVisible();
      expect(within(dialog).queryByText(/16\.9K tokens/)).toBeNull();
    },
  );

  it("links each server name to its registry page and lists no tool names", async () => {
    api.use(http.get(previewUrl, () => HttpResponse.json(listed(1200))));
    show();
    await requestToolCounts();
    const summary = screen.getByRole("complementary", {
      name: "What Claude Code gets",
    });
    await userEvent.click(
      await within(summary).findByRole("button", { name: "1 MCP server" }),
    );
    const dialog = await screen.findByRole("dialog");
    const row = within(dialog).getByRole("listitem");
    expect(
      within(row).getByRole("link", { name: "Example server" }),
    ).toHaveAttribute("href", "/mcp/registry/catalog-1");
    expect(within(row).getByText("2 tools")).toBeVisible();
    // The server page lists the tools; the dialog stays one line per server.
    expect(within(dialog).queryByText("example__read")).toBeNull();
  });

  it("shows an empty gateway instead of retaining catalog counts", async () => {
    api.use(
      http.get(previewUrl, () =>
        HttpResponse.json({ toolExposureMode: "full", tools: [] }),
      ),
    );
    show();
    await requestToolCounts();
    expect(await screen.findByText("0 tools")).toBeVisible();
    expect(screen.queryByText("3 tools")).toBeNull();
    expect(screen.queryByText("Example server")).toBeNull();
  });

  it("does not substitute catalog totals when the preview fails", async () => {
    api.use(
      http.get(previewUrl, () =>
        HttpResponse.json(
          { error: { message: "Unavailable" } },
          { status: 503 },
        ),
      ),
    );
    show();
    await requestToolCounts();
    expect(await screen.findByText("Tool counts unavailable")).toBeVisible();
    expect(screen.queryByText("3 tools")).toBeNull();
  });
});

describe("ConnectPage saved agent order", () => {
  it("renders saved order in tiles, including agents previously in Other agents", async () => {
    const user = userEvent.setup();
    window.localStorage.clear();
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams() as ReturnType<typeof useSearchParams>,
    );
    mockOrganization({
      data: {
        connectionClientOrder: ["n8n", "codex", "claude-code"],
        connectionDefaultClientId: "codex",
        connectionShownClientIds: ["claude-code", "n8n", "codex"],
      },
    });
    render(<ConnectionPage />);
    const names = screen
      .getAllByRole("button")
      .map((button) => button.textContent?.trim());
    const tileNames = names.filter((name) =>
      ["n8n", "Codex CLI", "Claude Code"].includes(name ?? ""),
    );
    expect(tileNames).toEqual(["n8n", "Codex CLI", "Claude Code"]);
    expect(screen.getByRole("button", { name: /Codex CLI$/ })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await user.click(screen.getByRole("button", { name: "Other agents" }));
    await user.click(screen.getByRole("option", { name: /Generic client/ }));
    expect(
      screen.getByRole("button", { name: "Generic client, change agent" }),
    ).toHaveAttribute("aria-pressed", "true");
  });

  it("keeps saved order in the overflow search when tiles do not fit", async () => {
    const width = vi
      .spyOn(HTMLElement.prototype, "clientWidth", "get")
      .mockReturnValue(320);
    try {
      vi.mocked(useSearchParams).mockReturnValue(
        new URLSearchParams() as ReturnType<typeof useSearchParams>,
      );
      mockOrganization({
        data: {
          connectionClientOrder: [
            "n8n",
            "codex",
            "openclaw",
            "cursor",
            "claude-code",
          ],
          connectionShownClientIds: [
            "claude-code",
            "cursor",
            "codex",
            "n8n",
            "openclaw",
          ],
        },
      });
      render(<ConnectionPage />);
      const user = userEvent.setup();
      await user.click(screen.getByRole("button", { name: "Other agents" }));
      expect(
        screen
          .getAllByRole("option")
          .map((option) => option.getAttribute("data-value")),
      ).toEqual(["openclaw", "cursor", "claude-code", "generic"]);
      await user.type(screen.getByPlaceholderText("Search agents"), "cl");
      expect(
        screen
          .getAllByRole("option")
          .map((option) => option.getAttribute("data-value")),
      ).toEqual(["openclaw", "claude-code", "generic"]);
      await user.click(screen.getByRole("option", { name: /Claude Code/ }));
      expect(
        within(
          screen.getByRole("button", { name: "Claude Code, change agent" }),
        ).getByRole("img", { name: "Supports LLM proxy guardrails" }),
      ).toBeVisible();
    } finally {
      width.mockRestore();
    }
  });
});

describe("ConnectPage guardrails chip", () => {
  const api = setupServer();
  beforeAll(() => api.listen({ onUnhandledRequest: "bypass" }));
  afterEach(() => api.resetHandlers());
  afterAll(() => api.close());

  function renderPage(
    clientId: string,
    deployment: {
      active: boolean;
      unsupportedClientAction: "bypass" | "block";
      featureEnabled?: boolean;
      mode?: "observe" | "enforce";
    },
  ) {
    window.localStorage.clear();
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams() as ReturnType<typeof useSearchParams>,
    );
    vi.mocked(useHasPermissions).mockReturnValue({
      data: true,
    } as ReturnType<typeof useHasPermissions>);
    vi.mocked(useLlmProxy).mockReturnValue({
      data: { id: "proxy-1" },
    } as unknown as ReturnType<typeof useLlmProxy>);
    vi.mocked(useGuardrailsDeployment).mockReturnValue({
      data: {
        featureEnabled: true,
        ...deployment,
        enabled: deployment.active,
      },
    } as ReturnType<typeof useGuardrailsDeployment>);
    mockOrganization({
      data: {
        connectionShownClientIds: [clientId],
        connectionLlmProxyEnabled: true,
      },
    });
    render(<ConnectionPage />);
  }

  function setup(
    clientId: string,
    deployment: {
      active: boolean;
      unsupportedClientAction: "bypass" | "block";
      mode?: "observe" | "enforce";
    },
  ) {
    renderPage(clientId, deployment);
    // The chip is status only; its info button sits inside it.
    const chip = screen
      .getByRole("button", { name: "What the guardrails do" })
      .closest("[data-status-chip]");
    expect(chip).toHaveTextContent("Guardrails");
    expect(chip).not.toHaveTextContent("OpenAPPA");
    return chip as HTMLElement;
  }

  it("says guardrails are not enforced when enforcement is off", () => {
    expect(
      setup("claude-code", { active: false, unsupportedClientAction: "block" }),
    ).toHaveTextContent("Not enforced");
  });

  it("is enforced for an agent the guardrails recognize", () => {
    expect(
      setup("claude-code", { active: true, unsupportedClientAction: "block" }),
    ).toHaveTextContent("Enforced");
  });

  it("under Observe a recognized agent reads as observed, not enforced", () => {
    const chip = setup("claude-code", {
      active: true,
      unsupportedClientAction: "block",
      mode: "observe",
    });
    expect(chip).toHaveTextContent("Observe only");
    expect(chip).not.toHaveTextContent("Enforced");
  });

  it("under Observe an agent the guardrails don't recognize is still blocked", () => {
    expect(
      setup("n8n", {
        active: true,
        unsupportedClientAction: "block",
        mode: "observe",
      }),
    ).toHaveTextContent("Blocked");
  });

  it.each(Object.entries(NATIVE_SESSION_CLIENT_LABELS))(
    "marks %s as supporting guardrails even before enforcement is enabled",
    async (clientId, label) => {
      setup(clientId, { active: false, unsupportedClientAction: "block" });
      const clientLabel = clientId === "codex" ? "Codex CLI" : label;
      const tile = screen.getByRole("button", {
        name: new RegExp(`${clientLabel}$`),
      });
      const badge = within(tile).getByRole("img", {
        name: "Supports LLM proxy guardrails",
      });
      expect(badge).toBeVisible();
      // Separate from the label text so the shield does not shift the agent name.
      expect(within(tile).getByText(clientLabel)).not.toContainElement(badge);
      await userEvent.hover(badge);
      expect(await screen.findByRole("tooltip")).toHaveTextContent(
        "Enforcement depends on your organization's settings.",
      );
    },
  );

  it("stacks the last connected mark below the guardrails mark in the same corner", async () => {
    archestraApiClient.setConfig({ baseUrl: "http://localhost:9000" });
    const now = new Date().toISOString();
    api.use(
      http.get("http://localhost:9000/api/connected-clients", () =>
        HttpResponse.json([
          {
            clientId: "codex",
            name: "Codex",
            lastConnectedAt: now,
            deviceNames: [],
            lastSeenAt: now,
          },
        ]),
      ),
    );
    setup("codex", { active: true, unsupportedClientAction: "block" });
    const tile = screen.getByRole("button", { name: "Codex CLI" });
    const lastConnected = await within(tile).findByRole("img", {
      name: "Last connected",
    });
    const guardrails = within(tile).getByRole("img", {
      name: "Supports LLM proxy guardrails",
    });
    const corner = guardrails.parentElement;
    expect(lastConnected.parentElement).toBe(corner);
    expect(within(tile).getByText("Codex CLI")).not.toContainElement(
      guardrails,
    );
    expect(
      within(corner as HTMLElement)
        .getAllByRole("img")
        .map((mark) => mark.getAttribute("aria-label")),
    ).toEqual(["Supports LLM proxy guardrails", "Last connected"]);
  });

  it("does not mark an unsupported client as supporting guardrails", () => {
    setup("n8n", { active: true, unsupportedClientAction: "block" });
    expect(
      screen.queryByRole("img", { name: "Supports LLM proxy guardrails" }),
    ).not.toBeInTheDocument();
  });

  it("keeps the selected client button name concise when it has a support hint", () => {
    setup("codex", { active: true, unsupportedClientAction: "block" });
    const tile = screen.getByRole("button", { name: "Codex CLI" });
    expect(tile).toHaveAttribute("aria-pressed", "true");
    expect(tile).toHaveAccessibleDescription("Supports LLM proxy guardrails");
  });

  it.each(Object.keys(NATIVE_SESSION_CLIENT_LABELS))(
    "omits the supported-client notice for %s",
    async (clientId) => {
      setup(clientId, { active: true, unsupportedClientAction: "block" });
      await userEvent.hover(
        screen.getByRole("button", { name: "What the guardrails do" }),
      );
      expect(await screen.findByRole("tooltip")).not.toHaveTextContent(
        "LLM proxy guardrails support only",
      );
    },
  );

  it.each(["block", "bypass"] as const)(
    "lists the supported clients for an unrecognized agent (%s)",
    async (unsupportedClientAction) => {
      setup("n8n", { active: true, unsupportedClientAction });
      await userEvent.hover(
        screen.getByRole("button", { name: "What the guardrails do" }),
      );
      const tooltip = await screen.findByRole("tooltip");
      expect(tooltip).toHaveTextContent("LLM proxy guardrails support only");
      for (const label of Object.values(NATIVE_SESSION_CLIENT_LABELS)) {
        expect(tooltip).toHaveTextContent(label);
      }
      expect(within(tooltip).getAllByRole("link")[0]).toHaveAttribute(
        "href",
        getDocsUrl(DocsPage.PlatformAiToolGuardrailsClients),
      );
      expect(
        within(tooltip).getByRole("link", {
          name: "add APPA session headers",
        }),
      ).toHaveAttribute(
        "href",
        getDocsUrl(DocsPage.PlatformAiToolGuardrailsClients, "session-headers"),
      );
    },
  );

  it("says guardrails are not enforced for an allowed unrecognized agent", () => {
    expect(
      setup("n8n", { active: true, unsupportedClientAction: "bypass" }),
    ).toHaveTextContent("Not enforced");
  });

  it("hides the chip while the guardrails beta is off", () => {
    renderPage("claude-code", {
      active: false,
      unsupportedClientAction: "block",
      featureEnabled: false,
    });
    expect(
      screen.queryByRole("button", { name: "What the guardrails do" }),
    ).toBeNull();
  });

  it("says Cursor is enforced while it keeps its own models", async () => {
    // Cursor's model routing starts off: setup's hooks check its chats. The
    // hooks come with the gateway.
    const gateway = {
      id: "default-gateway",
      name: "Default gateway",
      slug: "default-gateway",
      agentType: "mcp_gateway",
      tools: [],
      accessAllTools: false,
    };
    vi.mocked(useDefaultMcpGateway).mockReturnValue({
      data: gateway,
    } as unknown as ReturnType<typeof useDefaultMcpGateway>);
    vi.mocked(useAgentOptionsByIds).mockImplementation(
      (params) =>
        ({
          data: params.ids.includes(gateway.id) ? [gateway] : [],
          isPending: false,
        }) as unknown as ReturnType<typeof useAgentOptionsByIds>,
    );
    vi.mocked(useProfile).mockReturnValue({
      data: gateway,
      isPending: false,
    } as unknown as ReturnType<typeof useProfile>);
    expect(
      setup("cursor", { active: true, unsupportedClientAction: "block" }),
    ).toHaveTextContent("Enforced");
    await userEvent.hover(
      screen.getByRole("button", { name: "What the guardrails do" }),
    );
    expect(await screen.findByRole("tooltip")).toHaveTextContent(
      "Each of Cursor's tool calls is checked against your organization's policy, through hooks that setup adds to Cursor. Cursor keeps its own models and your Cursor plan.",
    );
  });

  it("says Cursor is not enforced when its setup has no gateway, and so adds no hooks", async () => {
    vi.mocked(useDefaultMcpGateway).mockReturnValue({
      data: null,
    } as unknown as ReturnType<typeof useDefaultMcpGateway>);
    expect(
      setup("cursor", { active: true, unsupportedClientAction: "block" }),
    ).toHaveTextContent("Not enforced");
    await userEvent.hover(
      screen.getByRole("button", { name: "What the guardrails do" }),
    );
    expect(await screen.findByRole("tooltip")).toHaveTextContent(
      "Guardrails reach Cursor through hooks that setup adds together with the MCP gateway, and the gateway is left out",
    );
  });

  it("says an unrecognized agent is blocked", () => {
    expect(
      setup("n8n", { active: true, unsupportedClientAction: "block" }),
    ).toHaveTextContent("Blocked");
  });
});

describe("ConnectPage (no connect request)", () => {
  beforeEach(() => {
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams() as ReturnType<typeof useSearchParams>,
    );
  });

  it.each([true, false, undefined])(
    "shows the settings link only with read access (%s)",
    (allowed) => {
      vi.mocked(useHasPermissions).mockImplementation(
        (permissions) =>
          ({
            data: permissions.organizationSettings?.includes("read")
              ? allowed
              : false,
          }) as ReturnType<typeof useHasPermissions>,
      );
      mockOrganization({});
      render(<ConnectionPage />);
      const link = screen.queryByRole("link", { name: "Settings" });
      if (allowed) {
        expect(link).toHaveAttribute("href", "/settings/connection");
      } else {
        expect(link).not.toBeInTheDocument();
      }
    },
  );

  it.each([true, false])(
    "shows the Statistics link only to usage readers (%s)",
    (allowed) => {
      vi.mocked(useHasPermissions).mockImplementation(
        (permissions) =>
          ({
            data: permissions.usage?.includes("read") ? allowed : false,
          }) as ReturnType<typeof useHasPermissions>,
      );
      mockOrganization({});
      render(<ConnectionPage />);
      const link = screen.queryByRole("link", { name: "Statistics" });
      if (allowed) {
        expect(link).toHaveAttribute(
          "href",
          "/usage?timeframe=30d&metric=sessions&group=agent&split=person&chart=bars&view=summary&columns=split&sort=total&direction=desc&rows=15",
        );
      } else {
        expect(link).not.toBeInTheDocument();
      }
    },
  );

  it("offers only the agents the admin shows", () => {
    mockOrganization({ data: { connectionShownClientIds: ["cursor"] } });
    render(<ConnectionPage />);
    expect(
      screen.getByRole("heading", {
        name: "Connect your agent to Example Platform",
      }),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: /Cursor/, pressed: true }),
    ).toBeVisible();
    expect(screen.queryByRole("button", { name: /Claude Code/ })).toBeNull();
    expect(connectionFlowMock).not.toHaveBeenCalled();
  });

  it("carries what the user left out in the installer command", () => {
    window.localStorage.clear();
    saveConnectChoices("cursor", {
      tools: false,
      skills: false,
      proxy: true,
      plugins: false,
    });
    mockOrganization({ data: { connectionShownClientIds: ["cursor"] } });
    render(<ConnectionPage />);
    // Tools are always included, whatever was saved.
    expect(
      screen.getByText(/--client cursor --exclude skills,plugins$/),
    ).toBeVisible();
    expect(screen.getByText("Run the command in your terminal")).toBeVisible();
    // The installer is the only way in: no prompt to switch to.
    expect(screen.queryByRole("button", { name: "Prompt" })).toBeNull();
  });

  it("shows the LLM proxy as on for supported agents, not active when the admin turned it off", () => {
    window.localStorage.clear();
    vi.mocked(useHasPermissions).mockReturnValue({
      data: true,
    } as ReturnType<typeof useHasPermissions>);
    vi.mocked(useLlmProxy).mockReturnValue({
      data: { id: "proxy-1" },
    } as unknown as ReturnType<typeof useLlmProxy>);
    mockOrganization({
      data: {
        connectionShownClientIds: ["claude-code", "hermes-agent"],
        connectionLlmProxyEnabled: true,
      },
    });
    const { unmount } = render(<ConnectionPage />);
    expect(screen.getByText("On")).toBeVisible();
    unmount();

    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams("clientId=hermes-agent") as ReturnType<
        typeof useSearchParams
      >,
    );
    const other = render(<ConnectionPage />);
    expect(screen.getByText("On")).toBeVisible();
    other.unmount();

    mockOrganization({
      data: {
        connectionShownClientIds: ["claude-code", "hermes-agent"],
        connectionLlmProxyEnabled: false,
      },
    });
    render(<ConnectionPage />);
    expect(screen.getByText("Not active")).toBeVisible();
  });

  it("Grok includes shared marketplace delivery in its connection command", () => {
    window.localStorage.clear();
    mockOrganization({
      data: {
        connectionShownClientIds: ["grok-build"],
        connectionSkillsEnabled: true,
      },
    });
    render(<ConnectionPage />);
    expect(screen.getByText(/--client grok-build$/)).toBeVisible();
    expect(
      screen.queryByText(
        "Your organization hasn't shared any skills yet. They show up here.",
      ),
    ).toBeNull();
  });

  it("Pi keeps model routing required and includes shared skills while excluding plugins", async () => {
    window.localStorage.clear();
    saveConnectChoices("pi", {
      tools: true,
      proxy: false,
      skills: true,
      plugins: true,
    });
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams("clientId=pi") as ReturnType<typeof useSearchParams>,
    );
    vi.mocked(useHasPermissions).mockReturnValue({ data: true } as ReturnType<
      typeof useHasPermissions
    >);
    vi.mocked(useLlmProxy).mockReturnValue({
      data: { id: "proxy-1" },
    } as unknown as ReturnType<typeof useLlmProxy>);
    mockOrganization({
      data: {
        connectionShownClientIds: ["pi"],
        connectionLlmProxyEnabled: true,
        connectionSkillsEnabled: true,
        connectionPluginsEnabled: true,
      },
    });
    vi.mocked(archestraApiSdk.getSkills).mockResolvedValue({
      data: {
        data: [
          {
            id: "native-checks",
            name: "native-checks",
            description: "Check arithmetic",
            usageCount: 0,
          },
        ],
        pagination: { total: 1, limit: 10, offset: 0 },
      },
    } as unknown as Awaited<ReturnType<typeof archestraApiSdk.getSkills>>);
    render(<ConnectionPage />);
    expect(screen.getByText(/--client pi --exclude plugins$/)).toBeVisible();
    expect(screen.getByText(/Open a new terminal and run arcpi/)).toBeVisible();
    await userEvent.click(
      screen.getByRole("button", { name: /Choose what to include/ }),
    );
    expect(screen.getByRole("switch", { name: /LLM proxy/ })).toBeDisabled();
    expect(screen.getByRole("switch", { name: /LLM proxy/ })).toBeChecked();
    expect(await screen.findByRole("switch", { name: /Skills/ })).toBeChecked();
  });

  it("says at the bottom of the Claude Desktop setup card that new conversations stay on this computer", async () => {
    window.localStorage.clear();
    vi.mocked(useHasPermissions).mockReturnValue({
      data: true,
    } as ReturnType<typeof useHasPermissions>);
    vi.mocked(useLlmProxy).mockReturnValue({
      data: { id: "proxy-1" },
    } as unknown as ReturnType<typeof useLlmProxy>);
    mockOrganization({
      data: {
        connectionShownClientIds: ["claude-code", "claude-desktop"],
        connectionLlmProxyEnabled: true,
      },
    });
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams("clientId=claude-desktop") as ReturnType<
        typeof useSearchParams
      >,
    );
    render(<ConnectionPage />);

    // The fact is the setup card's last line, after its steps.
    const band = screen.getByRole("region", { name: "Connect" });
    const notice = within(band).getByRole("note");
    expect(
      within(band)
        .getByText("When it finishes")
        .compareDocumentPosition(notice) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      within(
        screen.getByRole("complementary", { name: "What Claude Desktop gets" }),
      ).queryByRole("note"),
    ).not.toBeInTheDocument();
    expect(notice).toHaveTextContent(
      /^New conversations stay on this computer\. They do not sync with Claude\.ai or your other devices\. To keep sync, turn off the LLM proxy in Choose what to include\. Learn more\(opens in new tab\)$/,
    );
    // Learn more opens Anthropic's own statement of the limit.
    expect(
      within(notice).getByRole("link", { name: /Learn more/ }),
    ).toHaveAttribute(
      "href",
      "https://claude.com/docs/third-party/claude-desktop/feature-matrix#key-differences-from-claude-enterprise",
    );

    // The note names the card's own control, which opens its dialog and
    // returns focus to the name on close.
    const control = within(notice).getByRole("button", {
      name: "Choose what to include",
    });
    await userEvent.click(control);
    expect(
      screen.getByRole("dialog", { name: "Choose what to include" }),
    ).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(control).toHaveFocus());

    // Terminal setup applies the same proxy, so the note stays.
    await userEvent.click(
      within(band).getByRole("button", {
        name: "Desktop in third-party mode? Use terminal setup",
      }),
    );
    expect(within(band).getByRole("note")).toBe(notice);

    // A proxy with no provider to back it routes nothing: Desktop keeps
    // syncing, so the note goes until the panel routes again.
    await userEvent.click(
      within(band).getByRole("button", { name: "No provider to route" }),
    );
    expect(within(band).queryByRole("note")).not.toBeInTheDocument();
  });

  it("drops the Desktop note once the LLM proxy is off, and hands the focus to the card's control", async () => {
    window.localStorage.clear();
    vi.mocked(useHasPermissions).mockReturnValue({
      data: true,
    } as ReturnType<typeof useHasPermissions>);
    vi.mocked(useLlmProxy).mockReturnValue({
      data: { id: "proxy-1" },
    } as unknown as ReturnType<typeof useLlmProxy>);
    mockOrganization({
      data: {
        connectionShownClientIds: ["claude-code", "claude-desktop"],
        connectionLlmProxyEnabled: true,
      },
    });
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams("clientId=claude-desktop") as ReturnType<
        typeof useSearchParams
      >,
    );
    render(<ConnectionPage />);

    const band = screen.getByRole("region", { name: "Connect" });
    await userEvent.click(
      within(within(band).getByRole("note")).getByRole("button", {
        name: "Choose what to include",
      }),
    );
    await userEvent.click(screen.getByRole("switch", { name: /LLM proxy/ }));
    await userEvent.keyboard("{Escape}");

    // Without the proxy Desktop keeps syncing. The note's control went with
    // it, so the card's own Choose what to include takes the focus back.
    expect(within(band).queryByRole("note")).not.toBeInTheDocument();
    await waitFor(() =>
      expect(
        within(
          screen.getByRole("complementary", {
            name: "What Claude Desktop gets",
          }),
        ).getByRole("button", { name: /Choose what to include/ }),
      ).toHaveFocus(),
    );
  });

  it("keeps the conversation note to Claude Desktop", () => {
    window.localStorage.clear();
    vi.mocked(useHasPermissions).mockReturnValue({
      data: true,
    } as ReturnType<typeof useHasPermissions>);
    vi.mocked(useLlmProxy).mockReturnValue({
      data: { id: "proxy-1" },
    } as unknown as ReturnType<typeof useLlmProxy>);
    mockOrganization({
      data: {
        connectionShownClientIds: ["claude-code", "claude-desktop"],
        connectionLlmProxyEnabled: true,
      },
    });
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams("clientId=claude-code") as ReturnType<
        typeof useSearchParams
      >,
    );
    render(<ConnectionPage />);
    expect(screen.getByText("On")).toBeVisible();
    expect(screen.queryByRole("note")).not.toBeInTheDocument();
  });

  it("lets any agent leave the LLM proxy out", async () => {
    window.localStorage.clear();
    vi.mocked(useHasPermissions).mockReturnValue({
      data: true,
    } as ReturnType<typeof useHasPermissions>);
    vi.mocked(useLlmProxy).mockReturnValue({
      data: { id: "proxy-1" },
    } as unknown as ReturnType<typeof useLlmProxy>);
    mockOrganization({
      data: {
        connectionShownClientIds: ["claude-code", "hermes-agent"],
        connectionLlmProxyEnabled: true,
      },
    });
    for (const id of ["claude-code", "hermes-agent"]) {
      vi.mocked(useSearchParams).mockReturnValue(
        new URLSearchParams(`clientId=${id}`) as ReturnType<
          typeof useSearchParams
        >,
      );
      const { unmount } = render(<ConnectionPage />);
      await userEvent.click(
        screen.getByRole("button", { name: /Choose what to include/ }),
      );
      await userEvent.click(screen.getByRole("switch", { name: /LLM proxy/ }));
      expect(screen.getByText("Off")).toBeVisible();
      expect(
        screen.getByText(/^Off\. .+ calls its model provider directly\.$/),
      ).toBeVisible();
      // Other agents' prompt is covered by the generic prompt tests.
      if (id === "claude-code")
        expect(
          screen.getByText(/--client claude-code --exclude proxy$/),
        ).toBeVisible();
      unmount();
    }
  });

  it("gives other agents the generic prompt with the gateway to set up", () => {
    window.localStorage.clear();
    vi.mocked(useHasPermissions).mockReturnValue({
      data: true,
    } as ReturnType<typeof useHasPermissions>);
    vi.mocked(useProfile).mockReturnValue({
      data: { id: "gw-1", name: "Team gateway", slug: "team", tools: [] },
      isPending: false,
    } as unknown as ReturnType<typeof useProfile>);
    mockOrganization({
      data: {
        connectionShownClientIds: ["hermes-agent"],
        connectionDefaultMcpGatewayId: "gw-1",
      },
    });
    render(<ConnectionPage />);
    expect(
      screen.getByText(
        /connect\.md\?client=generic&gateway=team&exclude=skills,proxy(&base=[^ ]+)? and connect Hermes Agent\./,
      ),
    ).toBeVisible();
  });

  it("sets the generic client up by hand", () => {
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams("clientId=generic") as ReturnType<
        typeof useSearchParams
      >,
    );
    mockOrganization({});
    render(<ConnectionPage />);
    expect(screen.getByText("Follow the steps for your agent")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Prompt" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Copy prompt" })).toBeNull();
  });

  it("gives other agents the prompt only, even when linked to manual setup", () => {
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams("clientId=hermes-agent&mode=manual") as ReturnType<
        typeof useSearchParams
      >,
    );
    mockOrganization({});
    render(<ConnectionPage />);
    expect(
      screen.getByText("Paste the prompt into Hermes Agent"),
    ).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Manual setup" }),
    ).not.toBeInTheDocument();
  });

  it("opens Claude Desktop on its installer download when linked", async () => {
    window.localStorage.clear();
    saveConnectChoices("claude-desktop", {
      tools: true,
      skills: false,
      proxy: true,
      plugins: true,
    });
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams("clientId=claude-desktop") as ReturnType<
        typeof useSearchParams
      >,
    );
    mockOrganization({});
    render(<ConnectionPage />);
    expect(
      screen.getByRole("button", { name: /Claude Desktop/, pressed: true }),
    ).toBeVisible();
    expect(
      screen.getByText("Download the installer for Claude Desktop"),
    ).toBeVisible();
    expect(await screen.findByTestId("desktop-download")).toHaveAttribute(
      "data-exclude",
      "skills",
    );
  });

  it("offers ChatGPT one desktop command and keeps web plugin setup separate", async () => {
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams("clientId=chatgpt") as ReturnType<
        typeof useSearchParams
      >,
    );
    vi.mocked(useHasPermissions).mockReturnValue({
      data: true,
    } as ReturnType<typeof useHasPermissions>);
    vi.mocked(useProfile).mockReturnValue({
      data: { id: "gw-1", name: "Team gateway", slug: "team", tools: [] },
      isPending: false,
    } as unknown as ReturnType<typeof useProfile>);
    mockOrganization({ data: { connectionDefaultMcpGatewayId: "gw-1" } });
    render(<ConnectionPage />);
    const band = screen.getByRole("region", { name: "Connect" });
    expect(band).toHaveTextContent("Run the command in your terminal");
    expect(band).toHaveTextContent("--client chatgpt");
    expect(band).not.toHaveTextContent("--exclude plugins");
    expect(band).toHaveTextContent("Quit ChatGPT");
    expect(
      within(band).queryByRole("button", { name: "Download ChatGPT plugin" }),
    ).not.toBeInTheDocument();
    await userEvent.click(
      within(band).getByRole("button", {
        name: "Using ChatGPT on the web? Download the plugin",
      }),
    );
    expect(
      within(band).getByRole("heading", {
        name: "Download the plugin for ChatGPT",
      }),
    ).toBeVisible();
    expect(
      within(band).queryByRole("button", { name: "Copy" }),
    ).not.toBeInTheDocument();
    expect(
      within(band).getByRole("button", { name: "Download ChatGPT plugin" }),
    ).toBeVisible();
    expect(
      within(band).queryByRole("button", {
        name: "Use the Windows command",
      }),
    ).not.toBeInTheDocument();
    await userEvent.click(
      within(band).getByRole("button", {
        name: "Using the desktop app? Use terminal setup",
      }),
    );
    expect(within(band).getByRole("button", { name: "Copy" })).toBeVisible();
    await userEvent.click(
      within(band).getByRole("button", { name: "Use the Windows command" }),
    );
    expect(band).toHaveTextContent("irm ");
    await userEvent.click(
      within(band).getByRole("button", {
        name: "Using ChatGPT on the web? Download the plugin",
      }),
    );
    await userEvent.click(
      within(band).getByRole("button", {
        name: "Using the desktop app? Use terminal setup",
      }),
    );
    expect(
      within(band).getByRole("button", {
        name: "Use the macOS / Linux command",
      }),
    ).toBeVisible();
  });

  it("re-reads the connection settings when the tab comes back", () => {
    mockOrganization({});
    render(<ConnectionPage />);
    refetchOrganizationMock.mockClear();
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(refetchOrganizationMock).toHaveBeenCalledTimes(1);
  });

  it("holds the connect band while settings are re-read, but not the picker", () => {
    mockOrganization({ data: {}, isFetching: true });
    render(<ConnectionPage />);
    const band = screen.getByRole("region", { name: "Connect" });
    expect(band).toHaveAttribute("inert");
    const tile = screen.getByRole("button", { name: /Cursor/ });
    expect(tile.closest("[inert]")).toBeNull();
  });

  it("does not wait on the gateway reference lookup when there is no gateway to resolve", () => {
    vi.mocked(useHasPermissions).mockReturnValue({
      data: true,
    } as ReturnType<typeof useHasPermissions>);
    // A disabled query without IDs stays pending forever.
    vi.mocked(useAgentOptionsByIds).mockImplementation(
      (params) =>
        ({
          data: undefined,
          isPending: params.ids.length === 0,
        }) as unknown as ReturnType<typeof useAgentOptionsByIds>,
    );
    render(<ConnectionPage />);
    expect(useAgentOptionsByIds).toHaveBeenCalledWith(
      expect.objectContaining({ ids: [] }),
    );
    expect(screen.getByRole("button", { name: /Cursor/ })).toBeVisible();
  });

  it("waits for the organization settings before offering agents", () => {
    mockOrganization({ data: undefined, isPending: true });
    render(<ConnectionPage />);
    expect(
      screen.queryByRole("heading", {
        name: "Connect your agent to Example Platform",
      }),
    ).toBeNull();
    expect(screen.queryByRole("button", { name: /Cursor/ })).toBeNull();
  });
});

describe("ConnectionPage (connect request approval)", () => {
  it("keeps connection settings off the approval page", () => {
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams(
        "connectRequest=request&clientId=cursor",
      ) as ReturnType<typeof useSearchParams>,
    );
    vi.mocked(useHasPermissions).mockReturnValue({
      data: true,
    } as ReturnType<typeof useHasPermissions>);
    vi.mocked(useOrganization).mockReturnValue({
      data: {},
      isFetchedAfterMount: true,
      isFetching: false,
      isError: false,
      refetch: refetchOrganizationMock,
    } as unknown as ReturnType<typeof useOrganization>);

    render(<ConnectionPage />);

    expect(
      screen.getByRole("heading", {
        name: "Connect Cursor to Example Platform",
      }),
    ).toBeVisible();
    expect(
      screen.queryByRole("link", { name: "Settings" }),
    ).not.toBeInTheDocument();
  });

  it("opens setup directly for the requested client", () => {
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams(
        "connectRequest=request&clientId=codex",
      ) as ReturnType<typeof useSearchParams>,
    );
    mockOrganization({});
    render(<ConnectionPage />);
    expect(screen.queryByRole("button", { name: "Copy prompt" })).toBeNull();
    expect(connectionFlowMock).toHaveBeenCalled();
  });

  it("fails closed while a persisted enabled value is being revalidated", () => {
    vi.mocked(useOrganization).mockReturnValue({
      data: {
        connectionSkillsEnabled: true,
        connectionLlmProxyEnabled: true,
        connectionPluginsEnabled: true,
      },
      isFetchedAfterMount: false,
      isFetching: true,
      isError: false,
      refetch: refetchOrganizationMock,
    } as unknown as ReturnType<typeof useOrganization>);

    render(<ConnectionPage />);

    expect(useOrganization).toHaveBeenCalledWith(true, { fresh: true });
    expect(useLlmProxy).toHaveBeenCalledWith({ enabled: false });
    expect(connectionFlowMock).not.toHaveBeenCalled();
    expect(
      screen.getByRole("status", { name: "Checking connection settings" }),
    ).toBeInTheDocument();
  });

  it("renders the flow at once from the settings the server read for this document", () => {
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams(
        "connectRequest=request&clientId=opencode",
      ) as ReturnType<typeof useSearchParams>,
    );
    const settings = {
      connectionSkillsEnabled: true,
      connectionLlmProxyEnabled: true,
      connectionPluginsEnabled: true,
    };
    // No read has happened since mount: only the server seed holds the data.
    vi.mocked(useOrganization).mockReturnValue({
      data: settings,
      isFetchedAfterMount: false,
      isFetching: false,
      isError: false,
      refetch: refetchOrganizationMock,
    } as unknown as ReturnType<typeof useOrganization>);
    const seeded = new QueryClient();
    markShellSeeded(seeded);
    seeded.setQueryData(organizationKeys.details(), settings);

    rtlRender(<ConnectionPage />, {
      wrapper: ({ children }) => (
        <QueryClientProvider client={seeded}>{children}</QueryClientProvider>
      ),
    });

    expect(
      screen.queryByRole("status", { name: "Checking connection settings" }),
    ).toBeNull();
    expect(connectionFlowMock).toHaveBeenCalledWith(
      expect.objectContaining({ skillsEnabled: true, llmProxyEnabled: true }),
    );
  });

  it("keeps the flow visible during revalidation without dropping selections", () => {
    const query = {
      data: {
        connectionSkillsEnabled: true,
        connectionLlmProxyEnabled: true,
        connectionPluginsEnabled: true,
      },
      isFetchedAfterMount: true,
      isFetching: false,
      isError: false,
      refetch: refetchOrganizationMock,
    } as unknown as ReturnType<typeof useOrganization>;
    vi.mocked(useOrganization).mockReturnValue(query);
    const { rerender } = render(<ConnectionPage />);
    fireEvent.change(screen.getByLabelText("Selected gateway"), {
      target: { value: "Chosen gateway" },
    });

    vi.mocked(useOrganization).mockReturnValue({ ...query, isFetching: true });
    rerender(<ConnectionPage />);
    expect(screen.getByTestId("connection-flow")).toBeVisible();
    expect(
      screen.queryByRole("status", { name: "Checking connection settings" }),
    ).toBeNull();
    expect(connectionFlowMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        skillsEnabled: true,
        llmProxyEnabled: true,
        pluginsEnabled: true,
      }),
    );

    vi.mocked(useOrganization).mockReturnValue(query);
    rerender(<ConnectionPage />);
    expect(screen.getByTestId("connection-flow")).toBeVisible();
    expect(screen.getByLabelText("Selected gateway")).toHaveValue(
      "Chosen gateway",
    );
  });

  it("offers retry instead of a partial setup when settings cannot be verified", () => {
    vi.mocked(useOrganization).mockReturnValue({
      data: {
        connectionSkillsEnabled: true,
        connectionLlmProxyEnabled: true,
        connectionPluginsEnabled: true,
      },
      isFetchedAfterMount: true,
      isFetching: false,
      isError: true,
      refetch: refetchOrganizationMock,
    } as unknown as ReturnType<typeof useOrganization>);
    render(<ConnectionPage />);
    expect(connectionFlowMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(refetchOrganizationMock).toHaveBeenCalledTimes(1);
  });

  it("refreshes organization settings when the Connect tab visibility changes", () => {
    vi.mocked(useOrganization).mockReturnValue({
      data: undefined,
      isFetchedAfterMount: true,
      isFetching: false,
      isError: false,
      refetch: refetchOrganizationMock,
    } as unknown as ReturnType<typeof useOrganization>);

    render(<ConnectionPage />);
    act(() => document.dispatchEvent(new Event("visibilitychange")));

    expect(refetchOrganizationMock).toHaveBeenCalledTimes(1);
  });

  it("fails closed for plugins while preserving a non-plugin Connect flow", () => {
    vi.mocked(useOrganization).mockReturnValue({
      data: {
        connectionSkillsEnabled: true,
        connectionLlmProxyEnabled: true,
        connectionPluginsEnabled: false,
      },
      isFetchedAfterMount: true,
      isFetching: false,
      isError: false,
      refetch: refetchOrganizationMock,
    } as unknown as ReturnType<typeof useOrganization>);

    render(<ConnectionPage />);

    expect(connectionFlowMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ pluginsEnabled: false }),
    );
  });
});

describe("ConnectPage guardrails for members", () => {
  it("reads the guardrails status without organization settings access", () => {
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams() as ReturnType<typeof useSearchParams>,
    );
    mockOrganization({ data: { connectionShownClientIds: ["claude-code"] } });
    render(<ConnectionPage />);
    expect(useGuardrailsDeployment).toHaveBeenCalledWith({ anyMember: true });
  });
});

describe("ConnectPage gateway pick", () => {
  const api = setupServer();
  beforeAll(() => api.listen({ onUnhandledRequest: "bypass" }));
  afterEach(() => api.resetHandlers());
  afterAll(() => api.close());

  it("connects through a picked gateway outside the bounded preview and counts its tools", async () => {
    archestraApiClient.setConfig({ baseUrl: "http://localhost:9000" });
    let previewRequests = 0;
    api.use(
      http.get(
        "http://localhost:9000/api/agents/options/page",
        ({ request }) => {
          const query = new URL(request.url).searchParams;
          expect(query.get("limit")).toBe("20");
          expect(query.has("cursor")).toBe(false);
          previewRequests++;
          return HttpResponse.json({
            data: [
              {
                id: "default-gateway",
                name: "Default gateway",
                slug: "default-gateway",
                agentType: "mcp_gateway",
              },
            ],
            pagination: { limit: 20, nextCursor: "later", hasNext: true },
          });
        },
      ),
      http.get(
        "http://localhost:9000/api/agents/:id/mcp-tool-preview",
        ({ params, request }) => {
          expect(new URL(request.url).searchParams.get("client")).toBe(
            "claude-code",
          );
          return HttpResponse.json({
            toolExposureMode: "full",
            tools: [
              {
                name: "example__read",
                catalogId: null,
                description: "Read",
                tokens: params.id === "coding-gateway" ? 2300 : 100,
              },
            ],
          });
        },
      ),
    );
    window.localStorage.clear();
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams() as ReturnType<typeof useSearchParams>,
    );
    vi.mocked(useHasPermissions).mockReturnValue({
      data: true,
    } as ReturnType<typeof useHasPermissions>);
    const gateway = (id: string, name: string) => ({
      id,
      name,
      slug: id,
      agentType: "mcp_gateway",
      tools: [],
      accessAllTools: false,
    });
    const gateways = [
      gateway("default-gateway", "Default gateway"),
      gateway("coding-gateway", "Coding gateway"),
    ];
    vi.mocked(useDefaultMcpGateway).mockReturnValue({
      data: gateways[0],
    } as unknown as ReturnType<typeof useDefaultMcpGateway>);
    vi.mocked(useAgentOptionsByIds).mockImplementation(
      (params) =>
        ({
          data: gateways.filter((gateway) => params.ids.includes(gateway.id)),
          isPending: false,
        }) as unknown as ReturnType<typeof useAgentOptionsByIds>,
    );
    vi.mocked(useProfile).mockImplementation(
      (id) =>
        ({
          data: gateways.find((g) => g.id === id),
          isPending: false,
        }) as unknown as ReturnType<typeof useProfile>,
    );
    mockOrganization({ data: { connectionShownClientIds: ["claude-code"] } });
    saveConnectChoices(
      "claude-code",
      { tools: true, skills: true, proxy: true, plugins: true },
      { gatewayId: "coding-gateway", pluginIds: null },
    );
    render(<ConnectionPage />);
    expect(
      await screen.findByText(/--client claude-code --gateway coding-gateway$/),
    ).toBeVisible();
    await requestToolCounts();
    expect(await screen.findByText("~2.3K tokens")).toBeVisible();
    expect(previewRequests).toBe(1);
    expect(useAgentOptionsByIds).toHaveBeenCalledWith(
      expect.objectContaining({ ids: ["coding-gateway", "default-gateway"] }),
    );
  });
});

describe("ConnectPage plugins", () => {
  const plugin = (
    id: string,
    clientType: string,
    supportedPlatforms: string[],
  ) => ({
    id,
    pluginSlug: `plugin-${id}`,
    displayName: `Plugin ${id}`,
    description: null,
    clientType,
    supportedPlatforms,
    enabled: true,
    contentHash: "h",
    approvedContentHash: "h",
  });

  function setup(clientId: string, extra: ReturnType<typeof plugin>[] = []) {
    window.localStorage.clear();
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams() as ReturnType<typeof useSearchParams>,
    );
    vi.mocked(useHasPermissions).mockReturnValue({
      data: true,
    } as ReturnType<typeof useHasPermissions>);
    vi.mocked(useScopedCapabilities).mockReturnValue({
      data: [
        {
          organizationId: "org-1",
          resource: "plugin",
          scope: "*",
          action: "use",
        },
      ],
      isPending: false,
    } as unknown as ReturnType<typeof useScopedCapabilities>);
    vi.mocked(useConfig).mockReturnValue({
      data: { features: { plugins: true } },
    } as unknown as ReturnType<typeof useConfig>);
    vi.mocked(usePlugins).mockReturnValue({
      data: [
        plugin("a", "claude-code", ["posix", "windows"]),
        plugin("b", "claude-code", ["windows"]),
        plugin("c", "codex", ["posix"]),
        ...extra,
      ],
    } as unknown as ReturnType<typeof usePlugins>);
    mockOrganization({
      data: {
        connectionShownClientIds: [clientId],
        connectionPluginsEnabled: true,
      },
    });
    render(<ConnectionPage />);
  }

  it("lists the agent's plugins for this computer's OS", () => {
    setup("claude-code");
    expect(screen.getByText("+1 plugin")).toBeVisible();
    expect(screen.getByText("Plugin a")).toBeVisible();
    expect(screen.queryByText("Plugin b")).toBeNull();
  });

  it("leaves plugins out of the command when switched off", async () => {
    setup("claude-code");
    await userEvent.click(
      screen.getByRole("button", { name: "Choose what to include" }),
    );
    await userEvent.click(screen.getByRole("switch", { name: /Plugins/ }));
    expect(screen.getByText("Plugins off")).toBeVisible();
    expect(
      screen.getByText(/--client claude-code --exclude plugins$/),
    ).toBeVisible();
  });

  it("keeps only the plugins picked in the dialog", async () => {
    setup("claude-code", [plugin("d", "claude-code", ["posix", "windows"])]);
    await userEvent.click(
      screen.getByRole("button", { name: "Choose what to include" }),
    );
    const dialog = screen.getByRole("dialog");
    expect(
      within(dialog).getByText(/All 2 plugins your org approved/),
    ).toBeVisible();
    // Only these starts from nothing picked, in the pane over the dialog.
    await userEvent.click(
      within(dialog).getByRole("radio", { name: /Only these/ }),
    );
    const pane = screen.getByRole("region", { name: "Pick plugins" });
    await userEvent.click(
      within(pane).getByRole("checkbox", { name: /Plugin a/ }),
    );
    await userEvent.click(within(pane).getByRole("button", { name: "Done" }));
    expect(within(dialog).getByText(/1 of 2 plugins/)).toBeVisible();
    expect(
      screen.getByText(/--client claude-code --plugins plugin-a$/),
    ).toBeVisible();
    // Removing the last pick is leaving plugins out.
    await userEvent.click(
      within(dialog).getByRole("button", { name: "Remove Plugin a" }),
    );
    expect(within(dialog).getByText("No plugins picked")).toBeVisible();
    expect(
      within(dialog).getByText(/^Off\. Claude Code gets none of the 2 plugins/),
    ).toBeVisible();
    expect(
      screen.getByText(/--client claude-code --exclude plugins$/),
    ).toBeVisible();
  });

  it("shows no plugins for an agent without any", () => {
    setup("cursor");
    expect(screen.queryByText(/plugin/i)).toBeNull();
  });
});

describe("ConnectPage Amp", () => {
  it("offers Amp with the LLM proxy not supported", () => {
    window.localStorage.clear();
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams("clientId=amp") as ReturnType<typeof useSearchParams>,
    );
    vi.mocked(useHasPermissions).mockReturnValue({
      data: true,
    } as ReturnType<typeof useHasPermissions>);
    vi.mocked(useLlmProxy).mockReturnValue({
      data: { id: "proxy-1" },
    } as unknown as ReturnType<typeof useLlmProxy>);
    vi.mocked(useGuardrailsDeployment).mockReturnValue({
      data: {
        active: true,
        enabled: true,
        featureEnabled: true,
        unsupportedClientAction: "block",
      },
    } as ReturnType<typeof useGuardrailsDeployment>);
    mockOrganization({
      data: {
        connectionShownClientIds: ["amp"],
        connectionLlmProxyEnabled: true,
      },
    });
    render(<ConnectionPage />);
    const chip = screen
      .getByRole("button", { name: "What the LLM proxy does" })
      .closest("[data-status-chip]");
    expect(chip).toHaveTextContent("Not supported");
    // The proxy never sees Amp, so the block setting can't apply to it.
    const guard = screen
      .getByRole("button", { name: "What the guardrails do" })
      .closest("[data-status-chip]");
    expect(guard).toHaveTextContent("Not enforced");
  });
});

describe("ConnectPage loading", () => {
  it("waits for the default gateway instead of rendering twice", () => {
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams() as ReturnType<typeof useSearchParams>,
    );
    vi.mocked(useDefaultMcpGateway).mockReturnValue({
      data: undefined,
      isLoading: true,
    } as ReturnType<typeof useDefaultMcpGateway>);
    mockOrganization({ data: { connectionShownClientIds: ["claude-code"] } });
    render(<ConnectionPage />);
    expect(
      screen.queryByRole("heading", { name: /Connect your agent/ }),
    ).toBeNull();
  });
});

describe("ConnectPage after copying the command", () => {
  // Cursor's installer registers the gateway under its name; Generic client
  // picks its own, so its prompt names no server.
  const welcome =
    "Read http://localhost:3000/welcome.md?server=team_gateway and show me what I can do with Example Platform. Do not call, test, reconnect or sign in to my other MCP servers. Leave them out of your answer.";
  const genericWelcome =
    "Read http://localhost:3000/welcome.md and show me what I can do with Example Platform.";
  // What the subscriptions card reads once an agent is connected: nobody
  // here has a subscription yet.
  const api = setupServer(
    http.get("http://localhost:9000/api/llm-provider-api-keys", () =>
      HttpResponse.json([]),
    ),
    http.get(
      "http://localhost:9000/api/agent-runtime/claude-code/account",
      () => HttpResponse.json({ state: "disconnected" }),
    ),
  );

  beforeAll(() => api.listen({ onUnhandledRequest: "bypass" }));
  afterAll(() => api.close());
  beforeEach(() => {
    archestraApiClient.setConfig({ baseUrl: "http://localhost:9000" });
    window.localStorage.clear();
  });
  afterEach(() => {
    vi.mocked(useFeature).mockReset();
  });

  function show(clientIds: string[], query = "") {
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams(query) as ReturnType<typeof useSearchParams>,
    );
    // A gateway, so other agents' prompt has something to set up.
    vi.mocked(useHasPermissions).mockReturnValue({
      data: true,
    } as ReturnType<typeof useHasPermissions>);
    vi.mocked(useProfile).mockReturnValue({
      data: { id: "gw-1", name: "Team gateway", slug: "team", tools: [] },
      isPending: false,
    } as unknown as ReturnType<typeof useProfile>);
    mockOrganization({
      data: {
        connectionShownClientIds: clientIds,
        connectionDefaultMcpGatewayId: "gw-1",
      },
    });
    return render(<ConnectionPage />);
  }

  const copyCommand = () =>
    userEvent.click(screen.getByRole("button", { name: /^(Copy|Copied)$/ }));
  const status = () =>
    screen.queryByRole("region", { name: "Connection status" });
  // The page starts to listen in an effect, a moment after the copy that
  // makes it wait. An approval sent before then is lost, so send it until
  // the page has heard one.
  const approveElsewhere = () =>
    waitFor(() => {
      postConnected();
      expect(screen.getByText(/^Connected\./)).toBeVisible();
    });

  it("waits for approval once the command is copied, then offers the welcome prompt", async () => {
    show(["cursor"]);
    expect(status()).toBeNull();
    await copyCommand();
    expect(status()).toHaveTextContent(
      "Waiting for approvalThe command opens a browser page. Approve there and this card moves on by itself.",
    );

    await approveElsewhere();
    expect(status()).toHaveTextContent(
      "Connected. Next, ask Cursor what it can do now",
    );
    expect(status()).toHaveTextContent(
      "Once your terminal says setup is done, paste this into a new Cursor session.",
    );
    expect(screen.getByText(welcome)).toBeVisible();
    // The connect band steps back.
    expect(screen.getByRole("region", { name: "Connect" })).toHaveClass(
      "opacity-50",
    );
    // Copying the welcome prompt doesn't start waiting again.
    await userEvent.click(
      within(status() as HTMLElement).getByRole("button", {
        name: "Copy prompt",
      }),
    );
    expect(status()).toHaveTextContent("Connected.");

    await userEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(status()).toBeNull();
    expect(
      screen.getByRole("button", { name: "Show the starter prompt" }),
    ).toBeVisible();
  });

  it("lists Claude Desktop's steps after setup, and offers the starter prompt once its installer downloads", async () => {
    show(["claude-desktop"]);
    const band = screen.getByRole("region", { name: "Connect" });
    expect(band).toHaveTextContent(
      "Open Claude Desktop Settings → Extensions and install the downloaded .MCPB file.",
    );
    expect(band).toHaveTextContent(
      "When it finishesIf Desktop doesn't restart after extension installation, quit it and open it again.Open Settings → Connectors in Desktop and connect the new team_gateway connector.",
    );
    expect(band).toHaveTextContent(
      "In a new conversation, open + → Connectors and turn on team_gateway if it is off.",
    );
    expect(screen.queryByRole("region", { name: "Next steps" })).toBeNull();
    await userEvent.click(
      await screen.findByRole("button", { name: "Installer downloaded" }),
    );
    // No approval page reports back from Desktop, so nothing waits for one.
    expect(status()).toBeNull();
    const next = screen.getByRole("region", { name: "Next steps" });
    expect(next).toHaveTextContent(
      "Next, ask Claude Desktop what it can do now",
    );
    expect(next).toHaveTextContent(
      "Once team_gateway is connected and turned on in Desktop, paste this into a new conversation.",
    );
    expect(within(next).getByText(welcome)).toBeVisible();
    await userEvent.click(within(next).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("region", { name: "Next steps" })).toBeNull();
  });

  it("switches Claude Desktop to terminal setup for third-party mode", async () => {
    show(["claude-desktop"]);
    // The band stacks each version of a spot in one place, so only the
    // shown one counts: the others are hidden from people and screen readers.
    const shown = (text: RegExp) =>
      expect(screen.getByText(text).closest("[aria-hidden]")).toHaveAttribute(
        "aria-hidden",
        "false",
      );
    await userEvent.click(
      screen.getByRole("button", {
        name: "Desktop in third-party mode? Use terminal setup",
      }),
    );
    expect(
      screen.getByRole("heading", { name: "Run the command in your terminal" }),
    ).toBeVisible();
    expect(
      screen.queryByRole("heading", {
        name: "Download the installer for Claude Desktop",
      }),
    ).toBeNull();
    expect(screen.getByTestId("desktop-download")).toHaveAttribute(
      "data-terminal",
      "true",
    );
    shown(/^Run it in a terminal on the computer where you use Claude Desktop/);
    // The terminal command follows the page's shared OS switch.
    expect(screen.getByTestId("desktop-download")).toHaveAttribute(
      "data-platform",
      "macos",
    );
    await userEvent.click(
      screen.getByRole("button", { name: "Use the Windows command" }),
    );
    expect(screen.getByTestId("desktop-download")).toHaveAttribute(
      "data-platform",
      "windows",
    );
    shown(/^When the terminal asks, choose Exit from the Claude icon/);
    expect(
      screen.getByRole("button", { name: "Use the macOS / Linux command" }),
    ).toBeVisible();
    await userEvent.click(
      screen.getByRole("button", {
        name: "Desktop in standard mode? Download the installer",
      }),
    );
    expect(
      screen.getByRole("heading", {
        name: "Download the installer for Claude Desktop",
      }),
    ).toBeVisible();
    // The installer runs where it is downloaded: no OS choice, and the steps
    // are for this computer's OS again.
    expect(screen.getByTestId("desktop-download")).not.toHaveAttribute(
      "data-platform",
    );
    expect(
      screen.queryByRole("button", { name: "Use the macOS / Linux command" }),
    ).toBeNull();
    shown(
      /^If Desktop doesn't restart after extension installation, quit it and open it again/,
    );
  });

  it("offers the agent's subscription in a card of its own, which opens when the agent connects and closes and opens apart from the prompt card", async () => {
    show(["codex"]);
    const offer = () =>
      screen.queryByRole("region", {
        name: "Use your ChatGPT subscription",
      });
    const starter = () =>
      screen.queryByRole("region", { name: "Starter prompt" });

    // Before the agent is connected, each card opens from its own link.
    await userEvent.click(
      screen.getByRole("button", { name: "Show the starter prompt" }),
    );
    expect(starter()).toBeVisible();
    expect(offer()).toBeNull();
    await userEvent.click(
      within(starter() as HTMLElement).getByRole("button", { name: "Close" }),
    );

    await userEvent.click(
      await screen.findByRole("button", {
        name: "Show your ChatGPT subscription",
      }),
    );
    expect(offer()).toBeVisible();
    expect(starter()).toBeNull();
    await userEvent.click(
      within(offer() as HTMLElement).getByRole("button", {
        name: "Close subscription card",
      }),
    );

    await copyCommand();
    expect(status()).toHaveTextContent("Waiting for approval");
    expect(offer()).toBeNull();

    await approveElsewhere();
    const card = await screen.findByRole("region", {
      name: "Use your ChatGPT subscription",
    });
    expect(
      await within(card).findByRole("button", { name: "Connect" }),
    ).toBeVisible();
    // A card of choices: the Connected card is read out, this one is not.
    expect(status()?.closest("[aria-live]")).not.toBeNull();
    expect(card.closest("[aria-live]")).toBeNull();

    // Each card closes alone, to a link of its own that takes the keyboard.
    await userEvent.click(
      within(status() as HTMLElement).getByRole("button", { name: "Close" }),
    );
    expect(status()).toBeNull();
    expect(offer()).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Show the starter prompt" }),
    ).toHaveFocus();

    await userEvent.click(
      within(card).getByRole("button", { name: "Close subscription card" }),
    );
    expect(offer()).toBeNull();
    expect(
      screen.getByRole("button", { name: "Show your ChatGPT subscription" }),
    ).toHaveFocus();

    // And each link opens its own card only.
    await userEvent.click(
      screen.getByRole("button", { name: "Show the starter prompt" }),
    );
    expect(starter()).toBeVisible();
    expect(offer()).toBeNull();
    expect(
      screen.getByRole("heading", { name: "Starter prompt" }),
    ).toHaveFocus();
    // The other card's link keeps its place right under the band, above the
    // card that opened.
    expect(
      screen
        .getByRole("button", { name: "Show your ChatGPT subscription" })
        .compareDocumentPosition(starter() as HTMLElement) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    await userEvent.click(
      screen.getByRole("button", { name: "Show your ChatGPT subscription" }),
    );
    expect(offer()).toBeVisible();
    expect(
      screen.getByRole("heading", {
        name: "Use your ChatGPT subscription",
      }),
    ).toHaveFocus();
    // Under the starter prompt, as under the Connected card.
    expect(
      (starter() as HTMLElement).compareDocumentPosition(
        offer() as HTMLElement,
      ) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("offers no subscription to an agent without one of its own, before or after it connects", async () => {
    show(["cursor"]);
    const subscription = () =>
      screen.queryByRole("button", { name: /subscription/i });
    expect(
      screen.getByRole("button", { name: "Show the starter prompt" }),
    ).toBeVisible();
    expect(subscription()).toBeNull();

    await copyCommand();
    await approveElsewhere();
    expect(status()).toHaveTextContent("Connected.");
    expect(subscription()).toBeNull();
    // The Connected card is the only one.
    expect(screen.getAllByRole("button", { name: /^Close/ })).toHaveLength(1);
  });

  it("offers Claude Desktop's own subscription with its next steps, where Agent Runtime can use it", async () => {
    vi.mocked(useFeature).mockImplementation(
      (feature) => feature === "agentRuntime",
    );
    show(["claude-desktop"]);
    const offer = () =>
      screen.queryByRole("region", {
        name: "Use your Claude subscription",
      });
    expect(offer()).toBeNull();

    await userEvent.click(
      await screen.findByRole("button", { name: "Installer downloaded" }),
    );
    expect(screen.getByRole("region", { name: "Next steps" })).toBeVisible();
    await waitFor(() => expect(offer()).toBeVisible());
    expect(
      await within(offer() as HTMLElement).findByRole("button", {
        name: "Connect",
      }),
    ).toBeVisible();
  });

  it("starts waiting when the command text is copied by hand", () => {
    show(["cursor"]);
    fireEvent.copy(screen.getByText(/--client cursor --exclude proxy$/));
    expect(status()).toHaveTextContent("Waiting for approval");
  });

  it("moves on with Done, and goes back to the link on Cancel", async () => {
    show(["cursor"]);
    await copyCommand();
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(status()).toBeNull();

    await copyCommand();
    await userEvent.click(
      screen.getByRole("button", { name: "Done? Show the next step" }),
    );
    expect(status()).toHaveTextContent("Connected.");
  });

  it("stops waiting when the agent changes, and the connected card follows the selected agent", async () => {
    show(["cursor", "codex"]);
    await copyCommand();
    await userEvent.click(screen.getByRole("button", { name: /Codex/ }));
    expect(status()).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: /Cursor/ }));
    await copyCommand();
    await approveElsewhere();
    await userEvent.click(screen.getByRole("button", { name: /Codex/ }));
    expect(status()).toBeNull();
    expect(screen.getByRole("region", { name: "Connect" })).not.toHaveClass(
      "opacity-50",
    );
    expect(
      screen.getByRole("button", { name: "Show the starter prompt" }),
    ).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: /Cursor/ }));
    expect(status()).toHaveTextContent(
      "Connected. Next, ask Cursor what it can do now",
    );
  });

  it("stops waiting when the gateway server name changes, but keeps a connected prompt", async () => {
    const view = show(["cursor"]);
    await copyCommand();
    expect(status()).toHaveTextContent("Waiting for approval");

    const rename = (name: string) => {
      vi.mocked(useProfile).mockReturnValue({
        data: { id: "gw-1", name, slug: "team", tools: [] },
        isPending: false,
      } as unknown as ReturnType<typeof useProfile>);
      view.rerender(<ConnectionPage />);
    };
    rename("Renamed gateway");
    expect(status()).toBeNull();

    await copyCommand();
    await approveElsewhere();
    const renamedWelcome = welcome.replace("team_gateway", "renamed_gateway");
    expect(screen.getByText(renamedWelcome)).toBeVisible();

    rename("Another gateway name");
    expect(screen.getByText(renamedWelcome)).toBeVisible();
  });

  it("shows the starter prompt from the link", async () => {
    show(["generic"]);
    await userEvent.click(
      screen.getByRole("button", { name: "Show the starter prompt" }),
    );
    const card = screen.getByRole("region", { name: "Starter prompt" });
    expect(card).toHaveTextContent(
      "Works once your agent is connected. If it isn't yet, it points you back to the Connect page.",
    );
    expect(within(card).getByText(genericWelcome)).toBeVisible();
    await userEvent.click(within(card).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("region", { name: "Starter prompt" })).toBeNull();
  });

  it("offers the starter prompt in manual setup, but not for n8n", () => {
    show(["generic"]);
    expect(
      screen.getByRole("button", { name: "Show the starter prompt" }),
    ).toBeVisible();
    cleanup();
    show(["n8n"]);
    expect(
      screen.queryByRole("button", { name: "Show the starter prompt" }),
    ).toBeNull();
  });
});

describe("Connect skill catalogue preview", () => {
  it("shows the full count while fetching only one preview page", async () => {
    window.localStorage.clear();
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams("clientId=claude-code") as ReturnType<
        typeof useSearchParams
      >,
    );
    vi.mocked(useHasPermissions).mockReturnValue({ data: true } as ReturnType<
      typeof useHasPermissions
    >);
    mockOrganization({ data: { connectionSkillsEnabled: true } });
    const skills = Array.from({ length: 10 }, (_, index) => ({
      id: `preview-${index}`,
      name: `Preview skill ${index}`,
      description: "Useful instructions",
      scope: "org",
      usageCount: 10 - index,
    }));
    vi.mocked(archestraApiSdk.getSkills).mockResolvedValueOnce({
      data: {
        data: skills,
        pagination: { total: 10000, limit: 10, offset: 0 },
      },
    } as never);
    render(<ConnectionPage />);
    expect(await screen.findByText("+10,000 skills")).toBeVisible();
    expect(screen.getByText("Preview skill 0")).toBeVisible();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(archestraApiSdk.getSkills).toHaveBeenCalledTimes(1);
    expect(archestraApiSdk.getSkills).toHaveBeenCalledWith({
      query: { limit: 10, offset: 0, includeContent: false },
    });
  });
});
