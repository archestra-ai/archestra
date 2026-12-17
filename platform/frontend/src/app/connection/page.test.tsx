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
  onTestFinished,
  vi,
} from "vitest";
import { useAgentOptionsByIds } from "@/lib/agent-options.query";
import { useDefaultMcpGateway, useProfile } from "@/lib/agent.query";
import {
  useHasPermissions,
  useScopedCapabilities,
} from "@/lib/auth/auth.query";
import { copyToClipboard } from "@/lib/clipboard";
import { useConfig, useFeature } from "@/lib/config/config.query";
import {
  type ConnectManifest,
  useConnectManifest,
} from "@/lib/connect-program.query";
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
const programRequestFlowMock = vi.fn((_props: unknown) => (
  <div data-testid="program-request-flow" />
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
// The deployment's answer about the `archestra` program: today's commands
// unless a test says otherwise.
vi.mock("@/lib/connect-program.query", () => ({
  useConnectManifest: vi.fn(),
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
vi.mock("./program-request-flow", () => ({
  ProgramRequestFlow: (props: unknown) => programRequestFlowMock(props),
}));
// The one button's waits, short: the order of what happens stays the same.
// A test that looks at the button while it waits makes the wait longer.
const SHORT_WAITS = { download: 60, over: 120 };
const buttonWaits = vi.hoisted(() => ({ download: 60, over: 120 }));
vi.mock("./connect-run.utils", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./connect-run.utils")>()),
  get DOWNLOAD_AFTER_MS() {
    return buttonWaits.download;
  },
  get WAIT_OVER_AFTER_MS() {
    return buttonWaits.over;
  },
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
  mockProgram({ manifest: null });
});

/**
 * What the deployment says about the `archestra` program (null: no answer,
 * so today's commands).
 */
function mockProgram(params: {
  manifest: ConnectManifest | null;
  pending?: boolean;
}) {
  vi.mocked(useConnectManifest).mockReturnValue({
    data: params.manifest,
    isPending: params.pending ?? false,
  } as unknown as ReturnType<typeof useConnectManifest>);
}

/** A deployment that sets Claude Code up with the program, and no other app. */
function programManifest(
  overrides: Partial<ConnectManifest> = {},
): ConnectManifest {
  const app = (
    id: ConnectManifest["apps"][number]["id"],
    hasPlan: boolean,
  ): ConnectManifest["apps"][number] => ({
    id,
    label: id,
    enabled: true,
    hasPlan,
    revision: 1,
    minProgramVersion: null,
    command: hasPlan ? "claude" : null,
    detect: [],
    footprint: [],
    quitsApp: false,
  });
  return {
    format: 1,
    deploymentId: null,
    appName: "Example Platform",
    programVersion: "0.2.0",
    programSha256: null,
    appTargets: [],
    minProgramVersion: "0.2.0",
    mcpToolPrefix: "archestra__",
    resultFields: ["parts", "signIn"],
    startFields: ["exclude"],
    setupRefresh: true,
    platformVersion: "1.6.0",
    icon: null,
    apps: [app("claude-code", true), app("cursor", false)],
    ...overrides,
  };
}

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

  it("has Claude Desktop users add the gateway as a custom connector when the LLM proxy is off", async () => {
    window.localStorage.clear();
    vi.mocked(useHasPermissions).mockReturnValue({
      data: true,
    } as ReturnType<typeof useHasPermissions>);
    vi.mocked(useLlmProxy).mockReturnValue({
      data: { id: "proxy-1" },
    } as unknown as ReturnType<typeof useLlmProxy>);
    vi.mocked(useProfile).mockReturnValue({
      data: { id: "gw-1", name: "Team gateway", slug: "team", tools: [] },
      isPending: false,
    } as unknown as ReturnType<typeof useProfile>);
    mockOrganization({
      data: {
        connectionShownClientIds: ["claude-code", "claude-desktop"],
        connectionDefaultMcpGatewayId: "gw-1",
        connectionLlmProxyEnabled: true,
      },
    });
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams("clientId=claude-desktop") as ReturnType<
        typeof useSearchParams
      >,
    );
    render(<ConnectionPage />);

    // With the proxy, Desktop leaves Claude.ai and loads the gateway the
    // installer registers: the user only connects it.
    const band = screen.getByRole("region", { name: "Connect" });
    expect(within(band).getAllByText(/connect the new/).length).toBeGreaterThan(
      0,
    );
    expect(within(band).queryByText(/Add custom connector/)).toBeNull();

    await userEvent.click(
      within(
        screen.getByRole("complementary", { name: "What Claude Desktop gets" }),
      ).getByRole("button", { name: /Choose what to include/ }),
    );
    await userEvent.click(screen.getByRole("switch", { name: /LLM proxy/ }));
    await userEvent.keyboard("{Escape}");

    // Signed in to Claude.ai, Desktop ignores installer-added connectors, so
    // the steps name the reason and the URL to add by hand.
    expect(within(band).queryByText(/connect the new/)).toBeNull();
    expect(
      within(band).getAllByText(
        /Without the LLM proxy, Desktop ignores connectors the installer adds/,
      ).length,
    ).toBeGreaterThan(0);
    for (const url of within(band).getAllByText(/\/mcp\/team$/)) {
      expect(url.tagName).toBe("CODE");
    }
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

describe("ConnectionPage (a request of the archestra program)", () => {
  const origin = "http://localhost:9000";
  const api = setupServer();
  beforeAll(() => api.listen({ onUnhandledRequest: "bypass" }));
  afterAll(() => api.close());
  beforeEach(() => {
    archestraApiClient.setConfig({ baseUrl: origin });
    // The program's link names the request, not an app.
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams(
        "platform=linux&connectRequest=request-2",
      ) as ReturnType<typeof useSearchParams>,
    );
    mockOrganization({});
  });
  afterEach(() => api.resetHandlers());

  function requestFor(clientIds: string[]) {
    api.use(
      http.get(`${origin}/api/client-connections/request-2`, () =>
        HttpResponse.json({
          id: "request-2",
          clientId: clientIds[0],
          platform: "linux",
          exclude: [],
          gateway: null,
          plugins: null,
          deviceName: "work-laptop",
          userCode: "WXYZ-2345",
          expiresAt: "2099-01-01T00:00:00Z",
          kind: "batch",
          clients: clientIds.map((clientId) => ({
            clientId,
            mode: "new",
            previous: null,
            fromPage: null,
            revokedInArchestra: false,
          })),
        }),
      ),
    );
  }

  it("shows the apps the request names, not the default app", async () => {
    requestFor(["claude-code", "codex"]);
    render(<ConnectionPage />);
    expect(
      await screen.findByRole("heading", {
        name: "Connect your apps to Example Platform",
      }),
    ).toBeVisible();
    expect(programRequestFlowMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ requestId: "request-2" }),
    );
    expect(connectionFlowMock).not.toHaveBeenCalled();
  });

  it("names the one app of a request for one app", async () => {
    requestFor(["claude-code"]);
    render(<ConnectionPage />);
    expect(
      await screen.findByRole("heading", {
        name: "Connect Claude Code to Example Platform",
      }),
    ).toBeVisible();
    expect(connectionFlowMock).not.toHaveBeenCalled();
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
    // No LLM proxy: Desktop stays on Claude.ai, so the gateway is added by
    // hand.
    expect(band).toHaveTextContent(
      "When it finishesIf Desktop doesn't restart after extension installation, quit it and open it again.Without the LLM proxy, Desktop ignores connectors the installer adds, so add it yourself: Settings → Connectors → Add custom connector, named team_gateway, with this URL:",
    );
    expect(band).toHaveTextContent(
      "Click Connect and approve in your browser. In a chat, turn it on under + → Connectors.",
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

describe("ConnectPage with the archestra program", () => {
  const origin = "http://localhost:9000";
  const api = setupServer(
    // The subscription card the connected card opens.
    http.get(`${origin}/api/llm-provider-api-keys`, () =>
      HttpResponse.json([]),
    ),
    http.get(`${origin}/api/agent-runtime/claude-code/account`, () =>
      HttpResponse.json({ state: "disconnected" }),
    ),
  );

  /** The files the page saved by itself, by a hidden link's click. */
  let saved: { href: string | null; download: string }[];

  /** The click's connect runs: what each start sent, and what a read says. */
  let runStarts: unknown[];
  let runNow: Record<string, unknown> | null;
  const runIds = [
    "0123456789abcdef0123456789abcdef",
    "fedcba9876543210fedcba9876543210",
  ];
  const later = "2099-01-01T00:00:00.000Z";
  /** The run as the server tells it, in this state. */
  function runIs(state: string, more: Record<string, unknown> = {}) {
    runNow = { state, clientId: "claude-code", expiresAt: later, ...more };
  }

  beforeAll(() => api.listen({ onUnhandledRequest: "bypass" }));
  afterAll(() => api.close());
  beforeEach(() => {
    archestraApiClient.setConfig({ baseUrl: origin });
    window.localStorage.clear();
    runStarts = [];
    runIs("waiting");
    api.use(
      http.post(
        `${origin}/api/client-connections/runs`,
        async ({ request }) => {
          runStarts.push(await request.json());
          return HttpResponse.json({
            id: runIds[runStarts.length - 1],
            expiresAt: later,
          });
        },
      ),
      http.get(`${origin}/api/client-connections/runs/:id`, () =>
        runNow
          ? HttpResponse.json(runNow)
          : HttpResponse.json(
              {
                error: {
                  message: "Unknown connect run.",
                  type: "api_not_found_error",
                },
              },
              { status: 404 },
            ),
      ),
    );
    // A link's click here would navigate the test's window.
    saved = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      saved.push({ href: this.getAttribute("href"), download: this.download });
    });
  });
  afterEach(() => {
    api.resetHandlers();
    vi.restoreAllMocks();
    openAt("http://localhost:3000/connection");
  });

  function show(
    clientId = "claude-code",
    organization: Record<string, unknown> = {},
  ) {
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams(`clientId=${clientId}`) as ReturnType<
        typeof useSearchParams
      >,
    );
    mockOrganization({
      data: { connectionShownClientIds: [clientId], ...organization },
    });
    return render(<ConnectionPage />);
  }
  /** The page opens at this address (happy-dom's own way to move it). */
  function openAt(url: string) {
    (
      window as unknown as { happyDOM: { setURL: (url: string) => void } }
    ).happyDOM.setURL(url);
  }
  /** The browser tells this system. */
  function onSystem(userAgent: string) {
    vi.spyOn(window.navigator, "userAgent", "get").mockReturnValue(userAgent);
  }
  /** The setup card's command. */
  /**
   * The command boxes a person sees under `root`: the box that only keeps
   * the size of the button's box is not one.
   */
  const pres = (root: ParentNode) =>
    [...root.querySelectorAll("pre")].filter(
      (pre) => !pre.closest("[data-sizer]"),
    );
  const command = () =>
    pres(screen.queryByRole("region", { name: "Connect" }) ?? document)[0]
      ?.textContent ?? "";
  /** The download card's line that starts a downloaded file, on macOS and Linux. */
  const firstStart = () => pres(tile())[0]?.textContent ?? "";
  const firstStartCommand =
    "$ chmod +x ~/Downloads/archestra && ~/Downloads/archestra setup";
  /** The card of its own for the program's download. */
  const tile = () =>
    screen.getByRole("region", { name: "Download Archestra desktop app" });
  const noTile = () =>
    screen.queryByRole("region", {
      name: "Download Archestra desktop app",
    }) === null;
  /** The program's download: the download card's button. */
  const download = () => screen.queryByRole("link", { name: /^Download for / });
  /** Downloads of the program in the setup card: the card above has it. */
  const programDownloadsInBand = () =>
    within(band())
      .queryAllByRole("link")
      .filter((link) =>
        /^\/api\/archestra-cli\/(?!context$)/.test(
          link.getAttribute("href") ?? "",
        ),
      );
  /** The old "Nothing happened?" line and its two links: gone in every state. */
  const expectNoNothingHappened = () => {
    expect(screen.queryByText(/Nothing happened/)).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Try the link again" }),
    ).toBeNull();
    expect(screen.queryByRole("link", { name: "Download again" })).toBeNull();
  };
  /**
   * A click on a download link. The test's window cannot follow a link, so
   * the click's default goes; the page's own handler still hears it.
   */
  const clickDownload = async (link: HTMLElement | null) => {
    const stay = (event: Event) => event.preventDefault();
    document.addEventListener("click", stay, { capture: true });
    try {
      await userEvent.click(link as HTMLElement);
    } finally {
      document.removeEventListener("click", stay, { capture: true });
    }
  };
  /** The setup card's heading without the one button: the command's step. */
  const commandHeading = "Run the command in your terminal";
  /** The setup card's command: it names this deployment by the page's host. */
  const programCommand =
    "$ archestra connect claude-code --host localhost:3000";
  /** The link that saves the file that names this deployment: its profile. */
  const expectSavesProfile = (link: HTMLElement) => {
    expect(link).toHaveAttribute("href", "/api/archestra-cli/context");
    expect(link).toHaveAttribute(
      "download",
      "archestra-context-localhost-3000.json",
    );
  };
  /** Under the command: how a computer that has the app gets this deployment. */
  const expectFirstTimeLine = () => {
    expect(band()).toHaveTextContent(
      "First time with this deployment on this computer? Download its profile, then run archestra context add with the file.",
    );
    expectSavesProfile(
      within(band()).getByRole("link", { name: "Download its profile" }),
    );
    // The line of before, which told a person to look the deployment up.
    expect(screen.queryByText(/that the app is set to/)).toBeNull();
  };
  /** The download card's link that adds this deployment to the app. */
  const addDeploymentLink = () =>
    within(tile()).queryByRole("link", { name: "Add this deployment to it" });
  const contextFileLink = () =>
    screen.queryByRole("link", {
      name: "Download archestra-context-localhost-3000.json",
    });
  const contextFileNote =
    "Copying the command also saves archestra-context-localhost-3000.json to your Downloads folder. It tells the app which Example Platform this is.";
  const copyCommand = (card = band()) =>
    userEvent.click(
      within(card).getByRole("button", { name: /^(Copy|Copied)$/ }),
    );
  /** A copy of the command box's selected text, as the page hears it. */
  const copyCommandByHand = (card = band()) => fireEvent.copy(pres(card)[0]);
  /** Past the task in which the page saves a file after a copy. */
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
  const contextFile = {
    href: "/api/archestra-cli/context",
    download: "archestra-context-localhost-3000.json",
  };
  const status = () =>
    screen.queryByRole("region", { name: "Connection status" });
  const windowsBrowser =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36";
  const linuxBrowser =
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36";
  const macBrowser =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15";
  /** The link of the click's run. */
  const connectLink = (run = runIds[0]) =>
    `archestra://connect?url=http%3A%2F%2Flocalhost%3A3000&app=claude-code&run=${run}`;
  const connectButton = () => screen.queryByRole("button", { name: "Connect" });
  const findConnectButton = () =>
    screen.findByRole("button", { name: "Connect" });
  /** The setup card's switch, on the heading's line like Claude Desktop's. */
  const useTheCommand = "Or connect with the CLI";
  const useTheButton = "Or use the desktop app";
  const showCommand = async () =>
    userEvent.click(await screen.findByRole("button", { name: useTheCommand }));
  const noSwitch = () =>
    screen.queryByRole("button", { name: useTheCommand }) === null &&
    screen.queryByRole("button", { name: useTheButton }) === null;
  /** The lines that told a person how to open a file they downloaded. */
  const noteOnTheFile =
    /Open the file you downloaded|Or press|sets itself up|Then press Connect/;
  /** After a Windows download the card says no more than before it. */
  const expectNoNoteOnTheFile = () =>
    expect(tile()).not.toHaveTextContent(noteOnTheFile);
  /** What the download card says after a macOS or Linux download. */
  const expectFirstStartInTile = () => {
    expect(
      within(tile()).getByText(
        "Start the file you downloaded once, in a terminal:",
      ),
    ).toBeVisible();
    expect(firstStart()).toBe(firstStartCommand);
    expect(tile()).not.toHaveTextContent(noteOnTheFile);
    expect(
      within(tile()).getByText(contextFileNote, { exact: false }),
    ).toBeVisible();
    expect(
      within(tile()).getByText(
        "If your browser saved the file as archestra (1), change the name in the command.",
      ),
    ).toBeVisible();
  };
  /** Past the page's waits after the click. */
  const pastTheWaits = () => new Promise((resolve) => setTimeout(resolve, 250));
  /** The program's own download, for this run. */
  const programFile = (target: string, file: string, run = runIds[0]) => ({
    href: `/api/archestra-cli/${target}?run=${run}`,
    download: file,
  });
  const band = () => screen.getByRole("region", { name: "Connect" });
  const parts = [
    {
      part: "tools",
      label: "Tools",
      state: "done",
      detail: 'Added as "archestra"',
    },
    { part: "proxy", label: "LLM proxy", state: "done" },
    {
      part: "plugins",
      label: "Plugins",
      state: "needs_step",
      detail: "Run /plugin in Claude Code to install them.",
    },
  ];
  /** The status moves on at the page's next read of the run. */
  const nextRead = { timeout: 4000 };
  /** The `archestra://` links the page opened, each in a frame of its own. */
  const openedLinks = () =>
    [...document.querySelectorAll("iframe")].map((frame) =>
      frame.getAttribute("src"),
    );
  beforeEach(() => {
    for (const frame of document.querySelectorAll("iframe")) frame.remove();
    Object.assign(buttonWaits, SHORT_WAITS);
  });
  /**
   * The browser asks to open Archestra as soon as the page opens a link: the
   * question takes the focus from the page. The page listens for it from the
   * moment it opens the link.
   */
  const browserAsksOnEachLink = () => {
    const observer = new MutationObserver((changes) => {
      const opened = changes.some((change) =>
        [...change.addedNodes].some(
          (node) => node instanceof HTMLIFrameElement,
        ),
      );
      if (opened) fireEvent.blur(window);
    });
    observer.observe(document.body, { childList: true });
    onTestFinished(() => observer.disconnect());
  };

  it("keeps the download and the command on a Mac where the deployment serves no app, approved in a browser tab", async () => {
    onSystem(macBrowser);
    mockProgram({ manifest: programManifest() });
    show();

    expect(
      await screen.findByRole("heading", { name: commandHeading }),
    ).toBeVisible();
    // The download is a card of its own, right above the command's.
    expect(
      within(tile()).getByRole("heading", {
        name: "Download Archestra desktop app",
      }),
    ).toBeVisible();
    expect(
      tile().compareDocumentPosition(band()) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(tile()).toHaveTextContent(
      "Install it on your computer to easily connect your agents to Example Platform and control your connections.",
    );
    // One short command, with no setup code: the program opens the approval
    // page itself, for the deployment that the command names by its host.
    expect(command()).toBe(programCommand);
    expectFirstTimeLine();
    // macOS does not open the program's links: a person who has the app
    // adds this deployment with its profile.
    expect(tile()).toHaveTextContent(
      "Already have the app? Download the profile of this deployment.",
    );
    expectSavesProfile(
      within(tile()).getByRole("link", {
        name: "Download the profile of this deployment",
      }),
    );
    expect(addDeploymentLink()).toBeNull();
    expect(download()).toHaveAttribute(
      "href",
      "/api/archestra-cli/darwin-arm64",
    );
    expect(download()).toHaveAttribute("download", "archestra");
    expect(
      within(tile()).getByRole("combobox", { name: "Download for" }),
    ).toHaveTextContent("macOS, Apple silicon");
    expect(programDownloadsInBand()).toEqual([]);
    // Nothing about a downloaded file before a download.
    expect(pres(document)).toHaveLength(1);
    expect(contextFileLink()).toBeNull();
    expect(screen.queryByText(/Copying the command also saves/)).toBeNull();
    // Approved in the browser page the command opens, with nothing to
    // install first.
    expect(
      screen.getByText(
        "It opens a browser page, and changes nothing until you approve.",
      ),
    ).toBeVisible();
    expect(screen.queryByText(/on this page/)).toBeNull();
    expect(screen.queryByText(/Node\.js/)).toBeNull();
    expect(
      screen.getByText(
        "Open a new terminal and run claude to start Claude Code.",
      ),
    ).toBeVisible();
    // The command is the same on every system; the download picks one.
    expect(
      screen.queryByRole("button", { name: "Use the Windows command" }),
    ).toBeNull();
    // macOS does not open the program's links: no button, and no switch.
    expect(connectButton()).toBeNull();
    expect(noSwitch()).toBe(true);

    // A click opens no downloaded program on a Mac: after a download, the
    // download card has the one line that starts the file. The file that
    // names this deployment comes with its copy; the link is for a person
    // who types the line.
    await clickDownload(download());
    expectFirstStartInTile();
    expect(contextFileLink()).toHaveAttribute(
      "href",
      "/api/archestra-cli/context",
    );
    expect(contextFileLink()).toHaveAttribute(
      "download",
      "archestra-context-localhost-3000.json",
    );
    expect(saved).toEqual([]);
    // The setup card keeps its one short command.
    expect(command()).toBe(programCommand);
    expectNoNothingHappened();
  });

  it("connects with one button on Windows, and follows the connect the program takes", async () => {
    onSystem(windowsBrowser);
    mockProgram({ manifest: programManifest() });
    show();

    expect(
      await screen.findByRole("heading", {
        name: "Set up Claude Code on this computer",
      }),
    ).toBeVisible();
    expect(
      screen.getByText(
        "Do this on the computer where you use Claude Code. Connecting opens a browser page, and changes nothing until you approve.",
      ),
    ).toBeVisible();
    // The program's download is a card of its own above, before any click.
    expect(
      tile().compareDocumentPosition(band()) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      within(tile()).getByRole("heading", {
        name: "Download Archestra desktop app",
      }),
    ).toBeVisible();
    expect(tile()).toHaveTextContent(
      "Install it on your computer to easily connect your agents to Example Platform and control your connections.",
    );
    expect(download()).toHaveAttribute(
      "href",
      "/api/archestra-cli/windows-x86_64",
    );
    expect(download()).toHaveAttribute("download", "archestra.exe");
    // One choice of system, the card's: none beside the Connect button.
    expect(
      screen.getAllByRole("combobox", { name: "Download for" }),
    ).toHaveLength(1);
    expect(
      within(tile()).getByRole("combobox", { name: "Download for" }),
    ).toHaveTextContent("Windows, x64");
    expectNoNothingHappened();
    // One button in the setup card: no download, command or next steps
    // until asked.
    expect(programDownloadsInBand()).toEqual([]);
    expect(pres(document)).toHaveLength(0);
    // The button is at the right of its box, like the other apps' download.
    expect(
      within(band()).getByText("Connect Claude Code for this setup"),
    ).toBeVisible();
    expect(screen.queryByText("When it finishes")).toBeNull();
    // The other way is one switch on the heading's line.
    expect(screen.getByRole("button", { name: useTheCommand })).toBeVisible();

    // The program on this computer takes the click's run at once.
    runIs("approval", { approval: { expiresAt: later } });
    await userEvent.click(await findConnectButton());
    // The run carries the setup's choices.
    await waitFor(() =>
      expect(runStarts).toEqual([
        {
          clientId: "claude-code",
          platform: "windows",
          // The deployment offers no tools, LLM proxy, skills or plugins.
          exclude: ["tools", "proxy", "skills", "plugins"],
        },
      ]),
    );
    // The link opens in a hidden frame; the page stays where it is.
    await waitFor(() => expect(openedLinks()).toEqual([connectLink()]));
    expect(window.location.href).toBe("http://localhost:3000/connection");
    await waitFor(() =>
      expect(status()).toHaveTextContent("Connecting Claude Code"),
    );
    const steps = within(status() as HTMLElement).getAllByRole("listitem");
    // No MCP gateway here, so no sign-in to expect until the program
    // reports one.
    expect(steps.map((step) => step.textContent)).toEqual([
      "Approve in the tab that opensWaiting for you",
      "Set up Claude Code on this computer",
    ]);
    // Taken: no download, and this browser is remembered. The card's
    // download names no run: none waits.
    await pastTheWaits();
    expect(saved).toEqual([]);
    expectNoNothingHappened();
    expect(window.localStorage.getItem("connect-program-took-run")).toBe("1");
    expect(download()).toHaveAttribute(
      "href",
      "/api/archestra-cli/windows-x86_64",
    );

    // Set up and signed in: the connected card, with the parts.
    runIs("done", {
      result: {
        clientId: "claude-code",
        outcome: "applied",
        parts,
        signIn: { state: "done" },
        reportedAt: new Date().toISOString(),
      },
    });
    await waitFor(
      () =>
        expect(status()).toHaveTextContent(
          "Connected. Next, ask Claude Code what it can do now",
        ),
      nextRead,
    );
    expect(status()).toHaveTextContent(
      "Start Claude Code with claude, then paste this into the new session.",
    );
    expect(status()).toHaveTextContent('ToolsConnectedAdded as "archestra"');
    expect(status()).toHaveTextContent(
      "PluginsNeeds a stepRun /plugin in Claude Code to install them.",
    );
    expect(status()).toHaveTextContent("MCP gatewaySigned in");
  });

  it("downloads Archestra when nothing takes the run, and adds no note on the file", async () => {
    onSystem(windowsBrowser);
    mockProgram({ manifest: programManifest() });
    show();

    await userEvent.click(await findConnectButton());
    await waitFor(() => expect(openedLinks()).toEqual([connectLink()]));
    // While the run waits, the card's download names it too.
    await waitFor(() =>
      expect(download()).toHaveAttribute(
        "href",
        programFile("windows-x86_64", "archestra.exe").href,
      ),
    );
    // The download names the run, so the program's first start finds it.
    await waitFor(() =>
      expect(saved).toEqual([programFile("windows-x86_64", "archestra.exe")]),
    );
    // The browser shows the file by itself: the card says no more.
    expectNoNoteOnTheFile();
    expectNoNothingHappened();
    // The wait is over: the button turns no more, and the card is the one
    // download.
    expect(connectButton()).not.toHaveAttribute("aria-busy");
    expect(
      screen.getAllByRole("link", { name: /^Download for / }),
    ).toHaveLength(1);
    // No terminal in the click's way.
    expect(
      within(band())
        .queryAllByText(/terminal/)
        // The command's versions of the heading and the line wait, hidden.
        .filter((line) => !line.closest("[inert]"))
        .map((line) => line.textContent),
    ).toEqual([]);
    expect(tile()).not.toHaveTextContent(/terminal/i);

    // The downloaded program starts and takes the run.
    runIs("taken");
    await waitFor(
      () => expect(status()).toHaveTextContent("Waiting for you"),
      nextRead,
    );
    expectNoNoteOnTheFile();
    expectNoNothingHappened();
    // Taken: the card's download names no run.
    expect(download()).toHaveAttribute(
      "href",
      "/api/archestra-cli/windows-x86_64",
    );
    // The page downloaded once.
    expect(saved).toHaveLength(1);
  });

  it("adds no note on the file after a download from the card, before any click", async () => {
    onSystem(windowsBrowser);
    mockProgram({ manifest: programManifest() });
    show();

    await clickDownload(
      await screen.findByRole("link", { name: /^Download for / }),
    );
    expectNoNoteOnTheFile();
    // No click waits for the program.
    expect(runStarts).toEqual([]);
    expectNoNothingHappened();

    // A click before the file is opened downloads no second copy.
    await userEvent.click(await findConnectButton());
    await waitFor(() => expect(openedLinks()).toEqual([connectLink()]));
    await pastTheWaits();
    expect(saved).toEqual([]);
    expect(connectButton()).not.toHaveAttribute("aria-busy");
    expectNoNoteOnTheFile();
  });

  it("says how to start the file after a Linux download from the card", async () => {
    onSystem(linuxBrowser);
    mockProgram({ manifest: programManifest() });
    show();

    await screen.findByRole("heading", {
      name: "Set up Claude Code on this computer",
    });
    expect(pres(document)).toHaveLength(0);
    await clickDownload(download());
    // A click opens no downloaded program on Linux: the download card has
    // the one line that starts the file.
    expectFirstStartInTile();
    // The setup card stays the Connect button's.
    expect(pres(band())).toHaveLength(0);
    expect(connectButton()).toBeVisible();
    expect(programDownloadsInBand()).toEqual([]);
    expectNoNothingHappened();
  });

  it("sends the setup's gateway and left-out parts with the run", async () => {
    onSystem(windowsBrowser);
    const gateway = {
      id: "gw-1",
      name: "Default gateway",
      slug: "default-gateway",
      agentType: "mcp_gateway",
      tools: [],
      accessAllTools: false,
    };
    vi.mocked(useDefaultMcpGateway).mockReturnValue({
      data: gateway,
    } as unknown as ReturnType<typeof useDefaultMcpGateway>);
    vi.mocked(useProfile).mockReturnValue({
      data: gateway,
      isPending: false,
    } as unknown as ReturnType<typeof useProfile>);
    vi.mocked(useAgentOptionsByIds).mockImplementation(
      (params) =>
        ({
          data: params.ids.includes(gateway.id) ? [gateway] : [],
          isPending: false,
        }) as unknown as ReturnType<typeof useAgentOptionsByIds>,
    );
    vi.mocked(useLlmProxy).mockReturnValue({
      data: { id: "proxy-1" },
    } as unknown as ReturnType<typeof useLlmProxy>);
    vi.mocked(useHasPermissions).mockReturnValue({
      data: true,
    } as ReturnType<typeof useHasPermissions>);
    mockProgram({ manifest: programManifest() });
    show("claude-code", { connectionLlmProxyEnabled: true });

    await userEvent.click(
      await screen.findByRole("button", { name: /Choose what to include/ }),
    );
    await userEvent.click(screen.getByRole("switch", { name: /LLM proxy/ }));
    await userEvent.keyboard("{Escape}");
    await userEvent.click(await findConnectButton());
    await waitFor(() =>
      expect(runStarts).toEqual([
        {
          clientId: "claude-code",
          platform: "windows",
          gateway: "gw-1",
          // Skills and plugins are not on offer here: left out too.
          exclude: ["proxy", "skills", "plugins"],
        },
      ]),
    );
  });

  it("downloads nothing when the browser asked to open Archestra; the card's download names the waiting run", async () => {
    onSystem(windowsBrowser);
    mockProgram({ manifest: programManifest() });
    show();
    // Long enough to see the button wait on a busy machine.
    buttonWaits.over = 1500;
    browserAsksOnEachLink();

    await userEvent.click(await findConnectButton());
    await waitFor(() => expect(openedLinks()).toEqual([connectLink()]));
    expect(connectButton()).toHaveAttribute("aria-busy", "true");
    // The wait is over; the run still waits for the program.
    await waitFor(
      () => expect(connectButton()).not.toHaveAttribute("aria-busy"),
      { timeout: 3000 },
    );
    expect(saved).toEqual([]);
    expectNoNoteOnTheFile();
    expectNoNothingHappened();
    expect(download()).toHaveAttribute(
      "href",
      programFile("windows-x86_64", "archestra.exe").href,
    );
    expect(download()).toHaveAttribute("download", "archestra.exe");

    // Downloaded by hand: the card says no more.
    await clickDownload(download());
    expectNoNoteOnTheFile();
  });

  it("downloads nothing in a browser where the program took a run before, and a new click makes a new run", async () => {
    onSystem(windowsBrowser);
    window.localStorage.setItem("connect-program-took-run", "1");
    mockProgram({ manifest: programManifest() });
    show();

    // A run that nothing takes in time.
    runIs("expired");
    await userEvent.click(await findConnectButton());
    await pastTheWaits();
    expect(connectButton()).not.toHaveAttribute("aria-busy");
    expect(saved).toEqual([]);
    expect(status()).toBeNull();
    expectNoNothingHappened();
    // Nothing waits: the card's download names no run.
    expect(download()).toHaveAttribute(
      "href",
      "/api/archestra-cli/windows-x86_64",
    );

    // Connect again: a new run, and no download by itself.
    runIs("waiting");
    await userEvent.click(await findConnectButton());
    await waitFor(() => expect(runStarts).toHaveLength(2));
    await waitFor(() =>
      expect(openedLinks()).toEqual([connectLink(), connectLink(runIds[1])]),
    );
    await pastTheWaits();
    expect(saved).toEqual([]);
  });

  it("waits for the program's sign-in, then says when it did not finish", async () => {
    onSystem(windowsBrowser);
    mockProgram({ manifest: programManifest() });
    show();

    runIs("done", {
      result: {
        clientId: "claude-code",
        outcome: "applied",
        parts,
        signIn: { state: "needed" },
        reportedAt: new Date().toISOString(),
      },
    });
    await userEvent.click(await findConnectButton());
    await waitFor(() =>
      expect(status()).toHaveTextContent("Connecting Claude Code"),
    );
    const steps = () =>
      within(status() as HTMLElement)
        .getAllByRole("listitem")
        .filter((item) => item.parentElement?.tagName === "OL");
    expect(steps()).toHaveLength(3);
    expect(steps()[0]).toHaveTextContent(
      "Approve in the tab that opensApproved",
    );
    expect(steps()[1]).toHaveTextContent(
      "Set up Claude Code on this computerConnected",
    );
    expect(steps()[1]).toHaveTextContent("LLM proxyConnected");
    expect(steps()[2]).toHaveTextContent("Waiting for you");

    // The program's sign-in had its time and never reported its end. The
    // plan of the app says how to sign in by hand.
    runIs("done", {
      plan: {
        signIn: {
          howTo: 'Start claude, run /mcp, pick "archestra" and sign in.',
        },
      },
      result: {
        clientId: "claude-code",
        outcome: "applied",
        parts,
        signIn: { state: "needed" },
        reportedAt: new Date(Date.now() - 7 * 60_000).toISOString(),
      },
    });
    await waitFor(
      () => expect(status()).toHaveTextContent("Sign-in needed"),
      nextRead,
    );
    expect(status()).toHaveTextContent(
      'Claude Code is set up. To use its tools, sign in to the MCP gateway: Start claude, run /mcp, pick "archestra" and sign in.',
    );
    expect(steps()[2]).toHaveTextContent(
      "Sign in to the MCP gatewaySign-in needed",
    );
  });

  it("says how a connect ended that set nothing up", async () => {
    for (const [state, title, text] of [
      [
        "declined",
        "Not approved",
        "Nothing changed on this computer. Press Connect to start again.",
      ],
      ["failed", "Setup failed", "Press Connect to try again."],
    ] as const) {
      onSystem(windowsBrowser);
      mockProgram({ manifest: programManifest() });
      runIs(state, {
        result:
          state === "failed"
            ? {
                clientId: "claude-code",
                outcome: "failed",
                reportedAt: new Date().toISOString(),
              }
            : undefined,
      });
      const { unmount } = show();
      await userEvent.click(await findConnectButton());
      await waitFor(() => expect(status()).toHaveTextContent(title));
      expect(status()).toHaveTextContent(text);
      await userEvent.click(
        within(status() as HTMLElement).getByRole("button", { name: "Close" }),
      );
      expect(status()).toBeNull();
      unmount();
    }
  });

  it("downloads the Linux program with the click, then says how to start the file", async () => {
    onSystem(linuxBrowser);
    mockProgram({ manifest: programManifest() });
    show();

    await screen.findByRole("heading", {
      name: "Set up Claude Code on this computer",
    });
    // The system is the download card's to pick; none beside the button.
    expect(
      within(tile()).getByRole("combobox", { name: "Download for" }),
    ).toHaveTextContent("Linux, x86-64");
    expect(
      screen.getAllByRole("combobox", { name: "Download for" }),
    ).toHaveLength(1);
    expect(pres(document)).toHaveLength(0);

    await userEvent.click(await findConnectButton());
    await waitFor(() =>
      expect(runStarts).toEqual([
        expect.objectContaining({ clientId: "claude-code", platform: "linux" }),
      ]),
    );
    await waitFor(() =>
      expect(saved).toEqual([programFile("linux-x86_64", "archestra")]),
    );
    expectFirstStartInTile();
    // The setup card stays the Connect button's, and the card above the one
    // download.
    expect(pres(band())).toHaveLength(0);
    expect(connectButton()).toBeVisible();
    expect(programDownloadsInBand()).toEqual([]);
    expect(
      screen.getAllByRole("link", { name: /^Download for / }),
    ).toHaveLength(1);
    expectNoNothingHappened();
  });

  it("asks for Linux's processor once, in the download card: the command and the click use it", async () => {
    onSystem(linuxBrowser);
    mockProgram({ manifest: programManifest() });
    show();

    await userEvent.click(
      await within(
        await screen.findByRole("region", {
          name: "Download Archestra desktop app",
        }),
      ).findByRole("combobox", { name: "Download for" }),
    );
    // The logo of a system stands in place of its name: the name is there
    // for a screen reader only, and the processor is in words.
    const option = await screen.findByRole("option", { name: "Linux, ARM64" });
    expect(option.querySelector("svg[aria-hidden='true']")).not.toBeNull();
    expect(within(option).getByText("Linux,")).toHaveClass("sr-only");
    expect(
      screen.getAllByRole("option").map((item) => item.textContent),
    ).toEqual([
      "macOS, Apple silicon",
      "macOS, Intel",
      "Linux, x86-64",
      "Linux, ARM64",
      "Windows, x64",
      "Windows, ARM64",
    ]);
    await userEvent.click(option);
    // The body of the button names the system that it downloads for, and
    // the arrow beside it is the one control that picks another.
    expect(
      screen.getByRole("link", { name: "Download for Linux, ARM64" }),
    ).toBeInTheDocument();
    expect(download()).toHaveAttribute(
      "href",
      "/api/archestra-cli/linux-arm64",
    );

    // One choice of system with the command shown too.
    await showCommand();
    expect(
      screen.getAllByRole("combobox", { name: "Download for" }),
    ).toHaveLength(1);
    expect(command()).toBe(programCommand);
    await userEvent.click(screen.getByRole("button", { name: useTheButton }));
    await userEvent.click(await findConnectButton());
    await waitFor(() =>
      expect(saved).toEqual([programFile("linux-arm64", "archestra")]),
    );
  });

  describe("the CLI's install command in the download card", () => {
    const useTheCli = "Or install with the CLI";
    const useTheApp = "Or download the desktop app";
    const cliTile = () =>
      screen.getByRole("region", { name: "Install Archestra CLI" });
    const windowsInstall =
      "$ $env:ARCHESTRA_URL = 'http://localhost:3000'; `\n" +
      "  irm http://localhost:3000/api/archestra-cli/install.ps1 | iex; `\n" +
      '  & "$env:USERPROFILE\\.archestra\\bin\\archestra.exe" `\n' +
      "    context add http://localhost:3000";
    const shellInstall =
      "$ curl -fsSL http://localhost:3000/api/archestra-cli/install.sh \\\n" +
      "  | sh -s -- --url http://localhost:3000 && \\\n" +
      "  ~/.archestra/bin/archestra context add http://localhost:3000";

    it("installs the CLI in a terminal in place of the download, and turns the setup card to its command", async () => {
      onSystem(windowsBrowser);
      mockProgram({ manifest: programManifest() });
      show();
      await findConnectButton();

      await userEvent.click(screen.getByRole("button", { name: useTheCli }));
      expect(
        within(cliTile()).getByRole("heading", {
          name: "Install Archestra CLI",
        }),
      ).toBeVisible();
      // The command for this browser's system, in place of the download.
      expect(pres(cliTile())[0]?.textContent).toBe(windowsInstall);
      expect(download()).toBeNull();
      expect(cliTile()).not.toHaveTextContent(/Already have the app/);
      expect(
        within(cliTile()).getByText(
          "Run it in a terminal. It installs the CLI and adds this deployment to it. Then run the command below in a new terminal.",
        ),
      ).toBeVisible();
      await userEvent.click(
        within(cliTile()).getByRole("button", { name: /^(Copy|Copied)$/ }),
      );
      expect(vi.mocked(copyToClipboard)).toHaveBeenLastCalledWith(
        windowsInstall.slice(2),
      );
      // The next step is the setup card's command, with no profile to
      // download: the install added this deployment.
      expect(
        screen.getByRole("heading", { name: commandHeading }),
      ).toBeVisible();
      expect(command()).toBe(programCommand);
      expect(connectButton()).toBeNull();
      expect(screen.queryByText(/First time with this deployment/)).toBeNull();

      // The macOS and Linux command is a click away.
      await userEvent.click(
        within(cliTile()).getByRole("button", {
          name: "Use the macOS / Linux command",
        }),
      );
      expect(pres(cliTile())[0]?.textContent).toBe(shellInstall);

      // And back to the app: the download and the Connect button return.
      await userEvent.click(screen.getByRole("button", { name: useTheApp }));
      expect(download()).toBeVisible();
      expect(tile()).toHaveTextContent(
        "Already have the app? Add this deployment to it, or download its profile.",
      );
      expect(connectButton()).toBeVisible();
    });

    it("is the install alone where the served program adds the deployment itself", async () => {
      onSystem(macBrowser);
      mockProgram({ manifest: programManifest({ programVersion: "0.2.5" }) });
      show();
      await screen.findByRole("heading", { name: commandHeading });

      await userEvent.click(screen.getByRole("button", { name: useTheCli }));
      expect(pres(cliTile())[0]?.textContent).toBe(
        "$ curl -fsSL http://localhost:3000/api/archestra-cli/install.sh \\\n" +
          "  | sh -s -- --url http://localhost:3000",
      );
    });

    it("gives macOS and Linux the shell command, beside a setup card that has only the command", async () => {
      onSystem(macBrowser);
      mockProgram({ manifest: programManifest() });
      show();
      await screen.findByRole("heading", { name: commandHeading });

      await userEvent.click(screen.getByRole("button", { name: useTheCli }));
      expect(pres(cliTile())[0]?.textContent).toBe(shellInstall);
      expect(
        within(cliTile()).getByRole("button", {
          name: "Use the Windows command",
        }),
      ).toBeVisible();
      expect(command()).toBe(programCommand);
      expect(screen.queryByText(/First time with this deployment/)).toBeNull();
    });

    it("gives the command of the system picked for the download", async () => {
      onSystem(windowsBrowser);
      mockProgram({ manifest: programManifest() });
      show();
      await findConnectButton();

      await userEvent.click(
        within(tile()).getByRole("combobox", { name: "Download for" }),
      );
      await userEvent.click(
        await screen.findByRole("option", { name: "Linux, x86-64" }),
      );
      await userEvent.click(screen.getByRole("button", { name: useTheCli }));
      expect(pres(cliTile())[0]?.textContent).toBe(shellInstall);
    });

    it("leaves the setup card as the person had it on the way back to the app", async () => {
      onSystem(windowsBrowser);
      mockProgram({ manifest: programManifest() });
      show();
      await showCommand();

      await userEvent.click(screen.getByRole("button", { name: useTheCli }));
      await userEvent.click(screen.getByRole("button", { name: useTheApp }));
      // The person picked the command before the CLI: it stays.
      expect(command()).toBe(programCommand);
      expect(connectButton()).toBeNull();

      // A pick in the setup card while the CLI's command shows is the one
      // that stays.
      await userEvent.click(screen.getByRole("button", { name: useTheCli }));
      await userEvent.click(screen.getByRole("button", { name: useTheButton }));
      await userEvent.click(screen.getByRole("button", { name: useTheApp }));
      expect(connectButton()).toBeVisible();
    });
  });

  it("switches between the Connect button and the one short command on the heading's line", async () => {
    onSystem(windowsBrowser);
    mockProgram({ manifest: programManifest() });
    show();

    // The command replaces the button, as terminal setup replaces Claude
    // Desktop's installer: the heading and the line under it change too.
    await showCommand();
    expect(screen.getByRole("heading", { name: commandHeading })).toBeVisible();
    expect(
      screen.getByText(
        "Run it in a terminal on the computer where you use Claude Code. It opens a browser page, and changes nothing until you approve.",
      ),
    ).toBeVisible();
    expect(connectButton()).toBeNull();
    // One command, the same on every system, with no downloaded file in it.
    expect(pres(document)).toHaveLength(1);
    expect(command()).toBe(programCommand);
    expectFirstTimeLine();
    expect(screen.getByText("When it finishes")).toBeVisible();
    expect(screen.queryByText(/Copying the command also saves/)).toBeNull();
    expect(screen.queryByText(/change the name in the command/)).toBeNull();
    // The download card stays the one download.
    expect(programDownloadsInBand()).toEqual([]);
    expect(
      screen.getAllByRole("link", { name: /^Download for / }),
    ).toHaveLength(1);
    expect(download()).toHaveAttribute(
      "href",
      "/api/archestra-cli/windows-x86_64",
    );
    expectNoNothingHappened();
    // A copy of the command saves no file.
    await copyCommand();
    copyCommandByHand();
    await settle();
    expect(saved).toEqual([]);

    // And back.
    await userEvent.click(screen.getByRole("button", { name: useTheButton }));
    expect(
      screen.getByRole("heading", {
        name: "Set up Claude Code on this computer",
      }),
    ).toBeVisible();
    expect(pres(document)).toHaveLength(0);
    expect(connectButton()).toBeVisible();
    expect(download()).toBeVisible();
  });

  it("keeps the command alone with a CLI too old to open links", async () => {
    onSystem(windowsBrowser);
    // The deployment still takes it; it predates the links.
    mockProgram({
      manifest: programManifest({
        programVersion: "0.1.9",
        minProgramVersion: "0.1.0",
      }),
    });
    show();

    await waitFor(() => expect(command()).toBe(programCommand));
    expect(screen.getByRole("heading", { name: commandHeading })).toBeVisible();
    expect(tile()).toHaveTextContent(
      "Install it on your computer to easily connect your agents to Example Platform and control your connections.",
    );
    expect(programDownloadsInBand()).toEqual([]);
    // No button, so nothing to switch to.
    expect(connectButton()).toBeNull();
    expect(noSwitch()).toBe(true);

    // The downloaded file opens with a click on Windows: the card says no
    // more.
    await clickDownload(download());
    expectNoNoteOnTheFile();
  });

  it("offers no Connect button and no download card for an app the CLI does not set up", async () => {
    onSystem(windowsBrowser);
    mockProgram({ manifest: programManifest() });
    show("cursor");

    await waitFor(() =>
      expect(command()).toContain("/api/client-connections/installer"),
    );
    expect(screen.queryByRole("button", { name: /^Connect / })).toBeNull();
    expect(noTile()).toBe(true);
    expect(download()).toBeNull();
  });

  describe("on a Mac where the deployment serves the app", () => {
    const withApp = () =>
      programManifest({ appTargets: ["darwin-arm64", "darwin-x86_64"] });
    const macChromeBrowser =
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36";
    /** The app's download, for this run. */
    const appFile = (target: string, run?: string) => ({
      href: `/api/archestra-cli/${target}/app${run ? `?run=${run}` : ""}`,
      download: "Archestra.dmg",
    });
    const intelLink = () =>
      screen.queryByRole("link", { name: "Download the Intel version" });
    const openTheApp =
      "Double-click Archestra.dmg in your Downloads folder, drag Archestra to Applications, then open it from there. When macOS asks, choose Open.";
    /** The browser tells its processor, as Chromium's client hints do. */
    function processorIs(architecture: string) {
      Object.defineProperty(window.navigator, "userAgentData", {
        configurable: true,
        value: { getHighEntropyValues: async () => ({ architecture }) },
      });
    }
    afterEach(() => {
      delete (window.navigator as { userAgentData?: unknown }).userAgentData;
    });

    it("connects with one button, downloads the app when nothing takes the run, and says how to open it", async () => {
      onSystem(macBrowser);
      mockProgram({ manifest: withApp() });
      show();

      expect(
        await screen.findByRole("heading", {
          name: "Set up Claude Code on this computer",
        }),
      ).toBeVisible();
      // The app, as on Windows: no command until asked.
      expect(pres(document)).toHaveLength(0);
      expect(screen.getByRole("button", { name: useTheCommand })).toBeVisible();
      expect(download()).toHaveAttribute("href", appFile("darwin-arm64").href);
      expect(download()).toHaveAttribute("download", "Archestra.dmg");
      expect(
        within(tile()).getByRole("combobox", { name: "Download for" }),
      ).toHaveTextContent("macOS, Apple silicon");
      // The app takes the program's links: a person who has it adds this
      // deployment by one.
      expect(addDeploymentLink()).toHaveAttribute(
        "href",
        "archestra://context?url=http%3A%2F%2Flocalhost%3A3000",
      );
      // Safari does not tell the processor: the Intel app is a line away.
      expect(tile()).toHaveTextContent(
        "On an Intel Mac? Download the Intel version",
      );
      expect(intelLink()).toHaveAttribute(
        "href",
        appFile("darwin-x86_64").href,
      );
      expect(intelLink()).toHaveAttribute("download", "Archestra.dmg");
      expect(tile()).not.toHaveTextContent(/Double-click/);

      await userEvent.click(await findConnectButton());
      await waitFor(() =>
        expect(runStarts).toEqual([
          {
            clientId: "claude-code",
            platform: "macos",
            // The deployment offers no tools, LLM proxy, skills or plugins.
            exclude: ["tools", "proxy", "skills", "plugins"],
          },
        ]),
      );
      await waitFor(() => expect(openedLinks()).toEqual([connectLink()]));
      // Nothing takes the run: the page downloads the app, whose address
      // names the run, and says where it is.
      await waitFor(() =>
        expect(saved).toEqual([appFile("darwin-arm64", runIds[0])]),
      );
      expect(within(tile()).getByText(openTheApp)).toBeVisible();
      // No terminal on the way: the app opens with a double-click.
      expect(pres(document)).toHaveLength(0);
      expect(tile()).not.toHaveTextContent(/terminal/i);
      expect(connectButton()).toBeVisible();
      expect(download()).toHaveAttribute(
        "href",
        appFile("darwin-arm64", runIds[0]).href,
      );
      expectNoNothingHappened();

      // The app starts and takes the run.
      runIs("approval", { approval: { expiresAt: later } });
      await waitFor(
        () => expect(status()).toHaveTextContent("Connecting Claude Code"),
        nextRead,
      );
      expect(download()).toHaveAttribute("href", appFile("darwin-arm64").href);
      expect(saved).toHaveLength(1);
    });

    it("says the same way to open the disk image in every browser", async () => {
      onSystem(macChromeBrowser);
      mockProgram({ manifest: withApp() });
      show();

      await clickDownload(
        await screen.findByRole("link", { name: /^Download for / }),
      );
      expect(within(tile()).getByText(openTheApp)).toBeVisible();
      expect(pres(document)).toHaveLength(0);
      // The card's own download is one gesture, one file.
      expect(saved).toEqual([]);
    });

    it("downloads the Intel app from its line, and the click uses it from then on", async () => {
      onSystem(macBrowser);
      mockProgram({ manifest: withApp() });
      show();

      await findConnectButton();
      await clickDownload(intelLink());
      expect(download()).toHaveAttribute("href", appFile("darwin-x86_64").href);
      expect(
        within(tile()).getByRole("combobox", { name: "Download for" }),
      ).toHaveTextContent("macOS, Intel");
      expect(intelLink()).toBeNull();
      expect(within(tile()).getByText(openTheApp)).toBeVisible();

      // A click after it downloads no second copy.
      await userEvent.click(await findConnectButton());
      await waitFor(() => expect(openedLinks()).toEqual([connectLink()]));
      await pastTheWaits();
      expect(saved).toEqual([]);
    });

    it("offers the app of the processor the browser tells, with no Intel line", async () => {
      for (const [architecture, target] of [
        ["x86", "darwin-x86_64"],
        ["arm", "darwin-arm64"],
      ]) {
        processorIs(architecture);
        onSystem(macChromeBrowser);
        mockProgram({ manifest: withApp() });
        const { unmount } = show();

        await waitFor(() =>
          expect(download()).toHaveAttribute("href", appFile(target).href),
        );
        expect(intelLink()).toBeNull();
        unmount();
      }
    });

    it("offers the program file and its command for a Mac the deployment has no app for", async () => {
      onSystem(macBrowser);
      mockProgram({
        manifest: programManifest({ appTargets: ["darwin-arm64"] }),
      });
      show();

      await findConnectButton();
      expect(download()).toHaveAttribute("href", appFile("darwin-arm64").href);
      expect(intelLink()).toHaveAttribute(
        "href",
        "/api/archestra-cli/darwin-x86_64",
      );
      expect(intelLink()).toHaveAttribute("download", "archestra");
      await clickDownload(intelLink());
      expectFirstStartInTile();
    });
  });

  it("downloads the Mac program on a Mac", async () => {
    onSystem(macBrowser);
    mockProgram({ manifest: programManifest() });
    show();

    await waitFor(() =>
      expect(download()).toHaveAttribute(
        "href",
        "/api/archestra-cli/darwin-arm64",
      ),
    );
    expect(command()).toBe(programCommand);
  });

  it("saves archestra-context-localhost-3000.json with the first copy of the line that starts the file, once", async () => {
    onSystem(macBrowser);
    mockProgram({ manifest: programManifest() });
    show();
    await screen.findByRole("heading", { name: commandHeading });
    await clickDownload(download());

    await copyCommand(tile());
    await waitFor(() => expect(saved).toEqual([contextFile]));
    // A second copy, by the button or by hand, saves nothing more.
    await copyCommand(tile());
    copyCommandByHand(tile());
    await settle();
    expect(saved).toEqual([contextFile]);
  });

  it("saves archestra-context-localhost-3000.json when that line is copied by hand", async () => {
    onSystem(macBrowser);
    mockProgram({ manifest: programManifest() });
    show();
    await screen.findByRole("heading", { name: commandHeading });
    await clickDownload(download());

    copyCommandByHand(tile());
    await waitFor(() => expect(saved).toEqual([contextFile]));
    await copyCommand(tile());
    await settle();
    expect(saved).toEqual([contextFile]);
  });

  it("adds this deployment to an app the person already has, by a link or by its profile", async () => {
    onSystem(windowsBrowser);
    mockProgram({ manifest: programManifest() });
    show();
    await findConnectButton();

    expect(tile()).toHaveTextContent(
      "Already have the app? Add this deployment to it, or download its profile.",
    );
    expectSavesProfile(
      within(tile()).getByRole("link", { name: "download its profile" }),
    );
    // The link names this deployment by the page's address and nothing
    // else. It opens in a hidden frame, as the Connect button's does: the
    // page stays where it is, and no connect starts.
    const link = "archestra://context?url=http%3A%2F%2Flocalhost%3A3000";
    expect(addDeploymentLink()).toHaveAttribute("href", link);
    await userEvent.click(addDeploymentLink() as HTMLElement);
    expect(openedLinks()).toEqual([link]);
    expect(window.location.href).toBe("http://localhost:3000/connection");
    await pastTheWaits();
    expect(runStarts).toEqual([]);
    expect(saved).toEqual([]);
    expect(status()).toBeNull();
    // The one button needs no profile: the line about a first time comes
    // with the command.
    expect(screen.queryByText(/First time with this deployment/)).toBeNull();
    await showCommand();
    expectFirstTimeLine();
  });

  it("names the deployment in the command and in the link by the page's own address", async () => {
    onSystem(windowsBrowser);
    openAt("https://acme.example.com/connection");
    mockProgram({ manifest: programManifest() });
    show();

    await findConnectButton();
    expect(addDeploymentLink()).toHaveAttribute(
      "href",
      "archestra://context?url=https%3A%2F%2Facme.example.com",
    );
    await showCommand();
    // The host alone: no scheme, and no port where the address has none.
    expect(command()).toBe(
      "$ archestra connect claude-code --host acme.example.com",
    );
  });

  it("keeps today's installer for an app without a plan", async () => {
    mockProgram({ manifest: programManifest() });
    show("cursor");

    await waitFor(() =>
      expect(command()).toContain("/api/client-connections/installer"),
    );
    expect(command()).not.toContain("archestra connect");
    expect(download()).toBeNull();
  });

  it("keeps today's installer when the program cannot use the page's address", async () => {
    openAt("http://archestra.internal:3000/connection");
    mockProgram({ manifest: programManifest() });
    show();

    await waitFor(() =>
      expect(command()).toContain(
        "http://archestra.internal:3000/api/client-connections/installer",
      ),
    );
    expect(command()).not.toContain("archestra connect");
    expect(download()).toBeNull();
  });

  it("keeps today's installer while the deployment serves an older program", async () => {
    mockProgram({ manifest: programManifest({ programVersion: "0.1.9" }) });
    show();

    await waitFor(() =>
      expect(command()).toContain("/api/client-connections/installer"),
    );
    expect(download()).toBeNull();
  });

  it("shows no command until the deployment answers", () => {
    mockProgram({ manifest: null, pending: true });
    show();
    expect(
      screen.queryByRole("heading", { name: /Connect your agent/ }),
    ).toBeNull();
    expect(pres(document)).toHaveLength(0);
  });

  it("waits for the approval in the browser tab the command opens, then shows what's next", async () => {
    onSystem(macBrowser);
    mockProgram({ manifest: programManifest() });
    show();

    await copyCommand();
    expect(status()).toHaveTextContent(
      "Waiting for approvalThe command opens a browser page. Approve there and this card moves on by itself.",
    );
    // Nothing to approve on this page.
    expect(
      screen.queryByRole("button", { name: "Approve connection" }),
    ).toBeNull();
    expect(
      screen.queryByRole("checkbox", { name: /^This code matches the code/ }),
    ).toBeNull();

    // The approval tab says the connection was approved. The page starts to
    // listen in an effect, a moment after the copy: send it until heard.
    await waitFor(() => {
      postConnected();
      expect(status()).toHaveTextContent(
        "Connected. Next, ask Claude Code what it can do now",
      );
    });
    expect(status()).toHaveTextContent(
      "Once the terminal says setup is done, open a new terminal and run claude. Then paste this into the new Claude Code session.",
    );
  });
});
