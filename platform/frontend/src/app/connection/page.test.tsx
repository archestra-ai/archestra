import { archestraApiClient } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render as rtlRender,
  screen,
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
import { useDefaultMcpGateway, useProfile } from "@/lib/agent.query";
import {
  useHasPermissions,
  useScopedCapabilities,
  useSession,
} from "@/lib/auth/auth.query";
import {
  type ConnectManifest,
  useConnectManifest,
} from "@/lib/connect-program.query";
import { postConnected } from "@/lib/connect-signal";
import {
  type ConnectedClient,
  useConnectedClients,
  useConnectedClientsLastSeen,
} from "@/lib/connected-client.query";
import { useConnectedDevices } from "@/lib/connected-device.query";
import { useGuardrailsDeployment } from "@/lib/guardrails-deployment.query";
import { useAppName } from "@/lib/hooks/use-app-name";
import { useLlmProxy } from "@/lib/llm-proxy.query";
import { LocalModeProvider } from "@/lib/local-mode.context";
import { useInternalMcpCatalog } from "@/lib/mcp/internal-mcp-catalog.query";
import { useRouter, useSearchParams } from "@/lib/navigation";
import { useOrganization } from "@/lib/organization.query";
import { usePlugins } from "@/lib/plugins/plugin.query";
import { useSkillsPaginated } from "@/lib/skills/skill.query";
import ConnectionPage from "./page";

const refetchOrganizationMock = vi.fn();
const refreshConnectedMock = vi.fn();

vi.mock("@/lib/navigation");
vi.mock("@/lib/agent.query");
vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/config/config.query");
vi.mock("@/lib/guardrails-deployment.query");
vi.mock("@/lib/plugins/plugin.query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/plugins/plugin.query")>()),
  usePlugins: vi.fn(),
}));
vi.mock("@/lib/skills/skill.query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/skills/skill.query")>()),
  useSkillsPaginated: vi.fn(),
}));
vi.mock("@/lib/hooks/use-app-name");
vi.mock("@/lib/llm-proxy.query");
vi.mock("@/lib/mcp/internal-mcp-catalog.query", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/lib/mcp/internal-mcp-catalog.query")
  >()),
  useInternalMcpCatalog: vi.fn(),
}));
vi.mock("@/lib/mcp/use-mcp-registry-rows-by-ids", () => ({
  useMcpRegistryRowsByIds: () => NO_ROWS,
}));
const NO_ROWS = { data: [], isPending: false, isError: false };
vi.mock("@/lib/organization.query");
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
// The deployment's answer about the `archestra` app: none unless a test
// says otherwise.
vi.mock("@/lib/connect-program.query", () => ({
  useConnectManifest: vi.fn(),
}));
vi.mock("@/lib/connected-client.query", () => ({
  useConnectedClients: vi.fn(),
  useConnectedClientsLastSeen: vi.fn(),
  useRefreshConnectedClients: () => refreshConnectedMock,
}));
vi.mock("@/lib/connected-device.query", () => ({
  useConnectedDevices: vi.fn(),
  usePrefetchConnectedDevices: vi.fn(),
  useRevokeConnectedDevice: () => ({ mutate: vi.fn(), isPending: false }),
}));

const routerReplace = vi.fn();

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
  // The reader's browser is on a Mac, whatever system runs the tests.
  vi.spyOn(Navigator.prototype, "platform", "get").mockReturnValue("MacIntel");
  Element.prototype.scrollIntoView = vi.fn();
  vi.mocked(useAppName).mockReturnValue("Example Platform");
  vi.mocked(useRouter).mockReturnValue({
    replace: routerReplace,
  } as unknown as ReturnType<typeof useRouter>);
  mockDevices([]);
  mockLastSeen({ data: {} });
  vi.mocked(useHasPermissions).mockReturnValue({
    data: false,
  } as ReturnType<typeof useHasPermissions>);
  vi.mocked(useScopedCapabilities).mockReturnValue({
    data: [],
  } as unknown as ReturnType<typeof useScopedCapabilities>);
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
  vi.mocked(usePlugins).mockReturnValue({
    data: undefined,
  } as ReturnType<typeof usePlugins>);
  vi.mocked(useSkillsPaginated).mockReturnValue({
    data: undefined,
  } as ReturnType<typeof useSkillsPaginated>);
  vi.mocked(useGuardrailsDeployment).mockReturnValue({
    data: undefined,
  } as ReturnType<typeof useGuardrailsDeployment>);
  mockApp({ manifest: null });
  mockConnected({ appSignedIn: false, clients: [] });
});

/** What the deployment says about the `archestra` app (null: not offered). */
function mockApp(params: { manifest: ConnectManifest | null }) {
  vi.mocked(useConnectManifest).mockReturnValue({
    data: params.manifest,
    isPending: false,
  } as unknown as ReturnType<typeof useConnectManifest>);
}

/** What the reader connected. */
/** The reader's devices: the computers the app is signed in on. */
function mockDevices(
  names: string[],
  options?: { online?: boolean; offline?: string[] },
) {
  vi.mocked(useConnectedDevices).mockReturnValue({
    data: names.map((name) => ({
      id: name,
      name,
      platform: "macos",
      signedInAt: "2026-01-01T00:00:00.000Z",
      lastActiveAt: "2026-01-02T00:00:00.000Z",
      online: options?.online ?? !options?.offline?.includes(name),
      agents: [{ clientId: "claude-code", name: "Claude Code" }],
      programVersion: "0.4.0",
      programUpdate: null,
      programAutoUpdate: true,
      servers: [],
    })),
    isLoadingError: false,
  } as unknown as ReturnType<typeof useConnectedDevices>);
}

function mockConnected(data: {
  appSignedIn: boolean;
  clients: ConnectedClient[];
}) {
  vi.mocked(useConnectedClients).mockReturnValue({
    data,
    isPending: false,
  } as unknown as ReturnType<typeof useConnectedClients>);
}

/** When the reader's agents were last active, which is read on its own. */
function mockLastSeen(state: {
  data?: Record<string, string | null>;
  isFetching?: boolean;
}) {
  vi.mocked(useConnectedClientsLastSeen).mockReturnValue({
    isFetching: false,
    ...state,
  } as unknown as ReturnType<typeof useConnectedClientsLastSeen>);
}

/** A deployment that serves the app and connects these agents with it. */
function appManifest(
  overrides: Partial<ConnectManifest> = {},
): ConnectManifest {
  const app = (
    id: ConnectManifest["apps"][number]["id"],
  ): ConnectManifest["apps"][number] => ({
    id,
    label: id,
    enabled: true,
    hasPlan: true,
    revision: 1,
    minProgramVersion: null,
    command: id,
    detect: [],
    footprint: [],
    quitsApp: false,
  });
  return {
    format: 1,
    deploymentId: null,
    appName: "Example Platform",
    programVersion: "0.4.0",
    programSha256: null,
    appTargets: ["darwin-arm64", "darwin-x86_64"],
    minProgramVersion: "0.2.0",
    mcpToolPrefix: "archestra__",
    resultFields: ["parts", "signIn"],
    startFields: ["exclude"],
    setupRefresh: true,
    cliGrant: true,
    platformVersion: "1.6.0",
    icon: null,
    apps: [app("claude-code"), app("cursor"), app("codex")],
    ...overrides,
  };
}

/** The page with no connect request: the Connect page itself. */
function openConnectPage() {
  vi.mocked(useSearchParams).mockReturnValue(
    new URLSearchParams() as ReturnType<typeof useSearchParams>,
  );
  mockOrganization({});
  return render(<ConnectionPage />);
}

describe("ConnectPage (no connect request)", () => {
  it("offers the app's download for the reader's system", () => {
    mockApp({ manifest: appManifest() });
    openConnectPage();

    expect(
      screen.getByRole("heading", {
        name: "Bring the agents on your computer into Example Platform",
      }),
    ).toBeVisible();
    // The agents the app connects, by their marks.
    expect(
      within(
        screen.getByRole("list", { name: "Agents the app connects" }),
      ).getAllByRole("listitem"),
    ).toHaveLength(3);
    // A computer that has the app connects by a link with this address.
    expect(
      screen.getByRole("link", { name: "Connect this computer" }),
    ).toHaveAttribute(
      "href",
      `archestra://connect?url=${encodeURIComponent(window.location.origin)}`,
    );
    const download = screen.getByRole("link", {
      name: "Get the Archestra app",
    });
    expect(download).toHaveAttribute(
      "href",
      "/api/archestra-cli/darwin-arm64/app",
    );
    expect(download).toHaveAttribute("download", "Archestra.dmg");
    // Nothing is listed until an agent is connected.
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
  });

  it("offers no download where the deployment does not offer the app", () => {
    mockApp({ manifest: null });
    openConnectPage();

    expect(
      screen.queryByRole("link", { name: "Get the Archestra app" }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByText("The Archestra app is not available here yet"),
    ).toBeVisible();
    expect(
      screen.getByText("This deployment does not offer its download."),
    ).toBeVisible();
    expect(
      screen.queryByRole("link", { name: "Settings" }),
    ).not.toBeInTheDocument();
  });

  it("offers no download where the deployment serves no program", () => {
    mockApp({ manifest: appManifest({ programVersion: null }) });
    openConnectPage();

    expect(
      screen.queryByRole("link", { name: "Get the Archestra app" }),
    ).not.toBeInTheDocument();
  });

  it("downloads with one click, and opens no dialog", () => {
    mockApp({ manifest: appManifest() });
    openConnectPage();

    fireEvent.click(
      screen.getByRole("link", { name: "Get the Archestra app" }),
    );

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("switches the card to the CLI's one command, and back", async () => {
    mockApp({ manifest: appManifest() });
    openConnectPage();

    await userEvent.click(
      screen.getByRole("button", { name: "CLI installation" }),
    );

    // The command takes the download's place in the card: no dialog, and no
    // line of text beside it. It installs the app and signs it in to this
    // deployment, which is also how a computer that has the app connects.
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("link", { name: "Get the Archestra app" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText(/Already have the app/)).not.toBeInTheDocument();
    const prompt = screen.getByRole("region", { name: "CLI installation" });
    expect(prompt).toHaveTextContent("/api/archestra-cli/install.sh");
    expect(prompt).toHaveTextContent(
      `archestra login --url ${window.location.origin}`,
    );
    // The Windows command is a toggle away.
    await userEvent.click(screen.getByRole("tab", { name: "Windows" }));
    expect(prompt).toHaveTextContent("/api/archestra-cli/install.ps1");
    expect(prompt).toHaveTextContent(`login --url ${window.location.origin}`);

    await userEvent.click(screen.getByRole("button", { name: "Desktop app" }));
    expect(
      screen.getByRole("link", { name: "Get the Archestra app" }),
    ).toBeVisible();
    expect(screen.getByText(/Already have the app/)).toBeVisible();
  });

  it("shows the reader's agents, with what each has, once the app is signed in", () => {
    mockApp({ manifest: appManifest() });
    mockConnected({
      appSignedIn: true,
      clients: [
        {
          clientId: "claude-code",
          name: "Claude Code",
          lastConnectedAt: "2026-01-02T00:00:00.000Z",
          deviceNames: ["work-laptop"],
          parts: [
            { part: "tools", label: "MCP gateway", state: "done" },
            {
              part: "proxy",
              label: "LLM proxy",
              state: "needs_step",
              detail: "Sign in to Claude Code once.",
            },
          ],
        },
        // The app took this one off its computer: it is not connected.
        {
          clientId: "codex",
          name: "Codex",
          lastConnectedAt: "2026-01-01T00:00:00.000Z",
          deviceNames: ["work-laptop"],
          disconnectedAt: "2026-01-03T00:00:00.000Z",
        },
      ],
    });
    openConnectPage();

    // No card and no download: what the agents get, then the agents.
    expect(
      screen.queryByRole("region", { name: "The Archestra app" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("link", { name: "Get the Archestra app" }),
    ).not.toBeInTheDocument();
    const agents = screen.getByRole("region", {
      name: "Your local agents (work-laptop)",
    });
    // The header, then one row for each connected agent.
    const rows = within(agents).getAllByRole("row");
    expect(rows).toHaveLength(2);
    const cells = within(rows[1]).getAllByRole("cell");
    expect(cells[0]).toHaveTextContent("Claude Code");
    // What is the agent's own: a part of its setup still needs a step.
    expect(cells[1]).toHaveTextContent("Needs a step");
  });

  it("an agent whose computers are all offline has the dot of an offline device", () => {
    mockApp({ manifest: appManifest() });
    mockDevices(["work-laptop"], { online: false });
    mockConnected({
      appSignedIn: true,
      clients: [
        {
          clientId: "claude-code",
          name: "Claude Code",
          lastConnectedAt: "2026-01-02T00:00:00.000Z",
          deviceNames: ["work-laptop"],
        },
        // Signed in to the gateway by hand: on no computer of the app.
        {
          clientId: "codex",
          name: "Codex",
          lastConnectedAt: "2026-01-01T00:00:00.000Z",
          deviceNames: [],
        },
      ],
    });
    const page = openConnectPage();

    const dot = (label: string) =>
      within(screen.getByRole("region", { name: /Your local agents/ }))
        .getByText(label)
        .closest("tr")
        ?.querySelector("[data-state]")
        ?.getAttribute("data-state");
    expect(dot("Claude Code")).toBe("offline");
    expect(dot("Codex CLI")).toBe("online");

    // Back online: the agent is too.
    page.unmount();
    mockDevices(["work-laptop"], { online: true });
    openConnectPage();
    expect(dot("Claude Code")).toBe("online");
  });

  it("an agent on several computers is online while one of them is", () => {
    mockApp({ manifest: appManifest() });
    mockConnected({
      appSignedIn: true,
      clients: [
        {
          clientId: "claude-code",
          name: "Claude Code",
          lastConnectedAt: "2026-01-02T00:00:00.000Z",
          deviceNames: ["work-laptop", "home-desktop"],
        },
      ],
    });
    const dot = () =>
      within(screen.getByRole("region", { name: "Your local agents" }))
        .getByText("Claude Code")
        .closest("tr")
        ?.querySelector("[data-state]")
        ?.getAttribute("data-state");

    mockDevices(["work-laptop", "home-desktop"], { offline: ["home-desktop"] });
    const page = openConnectPage();
    expect(dot()).toBe("online");

    page.unmount();
    mockDevices(["work-laptop", "home-desktop"], { online: false });
    openConnectPage();
    expect(dot()).toBe("offline");
  });

  it("Codex's gateway sign-in follows the computer where the app connected ChatGPT", () => {
    mockApp({ manifest: appManifest() });
    vi.mocked(useConnectedDevices).mockReturnValue({
      data: [
        {
          id: "work-laptop",
          name: "work-laptop",
          platform: "macos",
          signedInAt: "2026-01-01T00:00:00.000Z",
          lastActiveAt: "2026-01-02T00:00:00.000Z",
          online: false,
          agents: [{ clientId: "chatgpt", name: "ChatGPT" }],
          programVersion: "0.4.0",
          programUpdate: null,
          programAutoUpdate: true,
          servers: [],
        },
      ],
      isLoadingError: false,
    } as unknown as ReturnType<typeof useConnectedDevices>);
    mockConnected({
      appSignedIn: true,
      clients: [
        {
          clientId: "codex",
          name: "Codex",
          lastConnectedAt: "2026-01-02T00:00:00.000Z",
          deviceNames: [],
        },
      ],
    });
    openConnectPage();

    expect(
      within(screen.getByRole("region", { name: /Your local agents/ }))
        .getByText("Codex CLI")
        .closest("tr")
        ?.querySelector("[data-state]")
        ?.getAttribute("data-state"),
    ).toBe("offline");
  });

  it("an agent shows no dot while the devices are not known", () => {
    mockApp({ manifest: appManifest() });
    vi.mocked(useConnectedDevices).mockReturnValue({
      data: undefined,
      isLoadingError: true,
    } as unknown as ReturnType<typeof useConnectedDevices>);
    mockConnected({
      appSignedIn: true,
      clients: [
        {
          clientId: "claude-code",
          name: "Claude Code",
          lastConnectedAt: "2026-01-02T00:00:00.000Z",
          deviceNames: ["work-laptop"],
        },
      ],
    });
    openConnectPage();

    expect(
      within(screen.getByRole("region", { name: /Your local agents/ }))
        .getByText("Claude Code")
        .closest("tr")
        ?.querySelector("[data-state]")
        ?.getAttribute("data-state"),
    ).toBe("unknown");
    expect(
      within(screen.getByRole("region", { name: /Your local agents/ }))
        .getByText("Claude Code")
        .closest("tr")
        ?.querySelector("[data-state]"),
    ).toHaveClass("invisible");
  });

  it("the local app does not read the organization's computers for the dots", () => {
    vi.mocked(useConnectedDevices).mockReturnValue({
      data: undefined,
    } as unknown as ReturnType<typeof useConnectedDevices>);
    mockConnected({
      appSignedIn: true,
      clients: [
        {
          clientId: "claude-code",
          name: "Claude Code",
          lastConnectedAt: "2026-01-02T00:00:00.000Z",
          deviceNames: ["work-laptop"],
        },
      ],
    });
    render(
      <LocalModeProvider>
        <ConnectionPage />
      </LocalModeProvider>,
    );

    expect(
      screen.getByRole("region", { name: /Your local agents/ }),
    ).toHaveTextContent("Claude Code");
    expect(useConnectedDevices).toHaveBeenCalledWith({ enabled: false });
  });

  it("ends the devices with a row for a new device: its button connects this computer, then the app as a download or with the CLI", async () => {
    mockApp({ manifest: appManifest() });
    mockConnected({ appSignedIn: true, clients: [] });
    mockDevices(["work-laptop"]);
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams() as ReturnType<typeof useSearchParams>,
    );
    mockOrganization({});
    render(<ConnectionPage />);

    const devices = screen.getByRole("region", { name: "Your devices" });
    // The last row of the table, after the reader's devices.
    const rows = within(devices).getAllByRole("row");
    const last = rows[rows.length - 1];
    expect(rows[rows.length - 2]).toHaveTextContent("work-laptop");
    expect(last).toHaveTextContent("Connect new device");
    // In this order, and nothing more: no headline, no card of the app.
    expect(
      [
        ...within(last).getAllByRole("button"),
        ...within(last).getAllByRole("link"),
      ]
        .sort((a, b) =>
          a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING
            ? -1
            : 1,
        )
        .map((control) => control.textContent),
    ).toEqual(["Connect new device", "Download app", "CLI install"]);
    // "Connect new device" connects this computer, which has the app.
    await userEvent.click(
      within(last).getByRole("button", { name: "Connect new device" }),
    );
    expect(
      document.querySelector('iframe[src^="archestra://connect?url="]'),
    ).not.toBeNull();
    expect(
      within(last).queryByRole("button", { name: "Connect this computer" }),
    ).not.toBeInTheDocument();
    expect(
      within(last).getByRole("link", { name: "Download app" }),
    ).toHaveAttribute("href", "/api/archestra-cli/darwin-arm64/app");
    expect(
      screen.queryByRole("region", { name: "The Archestra app" }),
    ).not.toBeInTheDocument();

    // The CLI's command shows only when the reader asks for it.
    expect(within(last).queryByText(/install\.sh/)).not.toBeInTheDocument();
    await userEvent.click(
      within(last).getByRole("button", { name: "CLI install" }),
    );
    expect(within(last).getByText(/install\.sh/)).toBeVisible();
    expect(within(last).getByText(/archestra login --url/)).toBeVisible();
  });

  it("has the row for a new device also with no device to list, and none where the app is not offered", () => {
    mockApp({ manifest: appManifest() });
    mockConnected({ appSignedIn: true, clients: [] });
    mockDevices([]);
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams() as ReturnType<typeof useSearchParams>,
    );
    mockOrganization({});
    const { unmount } = render(<ConnectionPage />);

    expect(
      within(screen.getByRole("region", { name: "Your devices" })).getByText(
        "Connect new device",
      ),
    ).toBeVisible();
    unmount();

    mockApp({ manifest: null });
    render(<ConnectionPage />);
    expect(screen.queryByText("Connect new device")).not.toBeInTheDocument();
  });

  it("says on each tile how its part is connected, once the app is signed in", () => {
    vi.mocked(useHasPermissions).mockReturnValue({
      data: true,
    } as ReturnType<typeof useHasPermissions>);
    mockApp({ manifest: appManifest() });
    mockConnected({
      appSignedIn: true,
      clients: [
        {
          clientId: "claude-code",
          name: "Claude Code",
          lastConnectedAt: "2026-01-02T00:00:00.000Z",
          deviceNames: ["work-laptop"],
          parts: [{ part: "proxy", label: "LLM proxy", state: "done" }],
        },
      ],
    });
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams() as ReturnType<typeof useSearchParams>,
    );
    mockOrganization({
      data: {
        connectionSkillsEnabled: false,
        connectionLlmProxyEnabled: true,
        connectionPluginsEnabled: true,
      },
    });
    vi.mocked(usePlugins).mockReturnValue({
      data: [],
    } as unknown as ReturnType<typeof usePlugins>);
    vi.mocked(useScopedCapabilities).mockReturnValue({
      data: [{ resource: "plugin", action: "use", scope: "*" }],
    } as unknown as ReturnType<typeof useScopedCapabilities>);
    render(<ConnectionPage />);

    const tiles = within(
      screen.getByRole("region", { name: "What your agents get" }),
    )
      .getAllByRole("listitem")
      .map((tile) => tile.textContent);
    // The app connected the LLM proxy and left the rest out.
    expect(tiles).toContain("LLM proxyOnConnected");
    expect(tiles.some((tile) => tile?.endsWith("Not connected"))).toBe(true);
  });

  it("opens what a tile holds: a dialog for the servers, the page for the LLM proxy and the guardrails", async () => {
    vi.mocked(useHasPermissions).mockReturnValue({
      data: true,
    } as ReturnType<typeof useHasPermissions>);
    vi.mocked(useGuardrailsDeployment).mockReturnValue({
      data: { featureEnabled: true, active: false, mode: "enforce" },
    } as unknown as ReturnType<typeof useGuardrailsDeployment>);
    vi.mocked(useDefaultMcpGateway).mockReturnValue({
      data: { id: "gateway-1" },
    } as ReturnType<typeof useDefaultMcpGateway>);
    vi.mocked(useProfile).mockReturnValue({
      data: { id: "gateway-1", accessAllTools: false, tools: [] },
      isPending: false,
    } as unknown as ReturnType<typeof useProfile>);
    mockApp({ manifest: appManifest() });
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams() as ReturnType<typeof useSearchParams>,
    );
    mockOrganization({ data: { connectionLlmProxyEnabled: true } });
    render(<ConnectionPage />);

    // These two have pages of their own: no dialog in between.
    expect(screen.getByRole("link", { name: /LLM proxy/ })).toHaveAttribute(
      "href",
      "/llm/proxy",
    );
    expect(screen.getByRole("link", { name: /Guardrails/ })).toHaveAttribute(
      "href",
      "/openappa",
    );

    await userEvent.click(screen.getByRole("button", { name: /MCP tools/ }));

    // The dialog of that tile, and of no other.
    const dialog = await screen.findByRole("dialog", { name: "MCP servers" });
    expect(within(dialog).queryByRole("tab")).not.toBeInTheDocument();
    expect(
      within(dialog).getByRole("textbox", { name: "Search servers" }),
    ).toBeVisible();
  });

  it("shows what the organization has ready, and leaves out what it turned off", () => {
    vi.mocked(useHasPermissions).mockReturnValue({
      data: true,
    } as ReturnType<typeof useHasPermissions>);
    vi.mocked(useGuardrailsDeployment).mockReturnValue({
      data: { featureEnabled: true, active: true, mode: "observe" },
    } as unknown as ReturnType<typeof useGuardrailsDeployment>);
    mockApp({ manifest: appManifest() });
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams() as ReturnType<typeof useSearchParams>,
    );
    mockOrganization({
      data: {
        connectionSkillsEnabled: false,
        connectionLlmProxyEnabled: true,
        connectionPluginsEnabled: false,
      },
    });
    render(<ConnectionPage />);

    const ready = screen.getByRole("region", { name: "Ready for you now" });
    const tiles = within(ready)
      .getAllByRole("listitem")
      .map((tile) => tile.textContent);
    expect(tiles).toEqual(["LLM proxyOn", "GuardrailsObserve only"]);
  });

  it("reads the connected agents again when another tab approves the sign-in", async () => {
    mockApp({ manifest: appManifest() });
    openConnectPage();

    act(() => postConnected());

    await vi.waitFor(() => expect(refreshConnectedMock).toHaveBeenCalled());
  });
});

describe("ConnectPage (the app's sign-in request)", () => {
  const origin = "http://localhost:9000";
  const api = setupServer();
  beforeAll(() => api.listen({ onUnhandledRequest: "bypass" }));
  afterAll(() => {
    api.close();
    archestraApiClient.setConfig({ baseUrl: "" });
  });
  afterEach(() => api.resetHandlers());
  beforeEach(() => {
    archestraApiClient.setConfig({ baseUrl: origin });
    // The app's link names its request, and no agent.
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams(
        "platform=macos&connectRequest=request-1",
      ) as ReturnType<typeof useSearchParams>,
    );
    vi.mocked(useSession).mockReturnValue({
      data: { user: { email: "ada@example.com" } },
    } as ReturnType<typeof useSession>);
    mockOrganization({});
    mockApp({ manifest: appManifest() });
    // Another computer of the reader is signed in already.
    mockDevices(["home-desktop"]);
    api.use(
      http.get(`${origin}/api/client-connections/request-1`, () =>
        HttpResponse.json({
          id: "request-1",
          clientId: "claude-code",
          platform: "macos",
          exclude: [],
          gateway: null,
          plugins: null,
          deviceName: "work-laptop",
          expiresAt: "2099-01-01T00:00:00Z",
          kind: "batch",
          signIn: true,
          clients: [
            {
              clientId: "claude-code",
              mode: "new",
              previous: null,
              revokedInArchestra: false,
            },
          ],
        }),
      ),
      http.post(`${origin}/api/client-connections/request-1/decision`, () =>
        HttpResponse.json({
          status: "approved",
          clientId: "claude-code",
          platform: "macos",
        }),
      ),
    );
  });

  it("shows the approval before the reader's agents have loaded", async () => {
    // What the reader connected is slow to come; the approval needs none of it.
    vi.mocked(useConnectedClients).mockReturnValue({
      data: undefined,
      isPending: true,
    } as unknown as ReturnType<typeof useConnectedClients>);
    render(<ConnectionPage />);

    expect(screen.queryByRole("status", { name: "Loading" })).toBeNull();
    const approval = await screen.findByRole("region", {
      name: "Approve the sign-in",
    });
    expect(
      await within(approval).findByRole("button", {
        name: "Connect this computer",
      }),
    ).toBeEnabled();
  });

  it("asks to approve the sign-in in the main card, with no setup options, then shows the agents", async () => {
    const { rerender } = render(<ConnectionPage />);

    // The same page and card: the request takes the place of the headline
    // and the download.
    expect(
      screen.getByRole("region", { name: "The Archestra app" }),
    ).toBeVisible();
    expect(
      screen.queryByRole("heading", {
        name: "Bring the agents on your computer into Example Platform",
      }),
    ).not.toBeInTheDocument();
    const approval = screen.getByRole("region", {
      name: "Approve the sign-in",
    });
    expect(await within(approval).findByText("work-laptop")).toBeVisible();
    expect(
      screen.queryByRole("link", { name: "Get the Archestra app" }),
    ).not.toBeInTheDocument();
    // Nothing is chosen per agent here.
    expect(screen.queryByText(/Setup options/)).not.toBeInTheDocument();
    // Nothing is compared with the computer either.
    expect(screen.queryAllByRole("checkbox")).toHaveLength(0);

    await userEvent.click(
      within(approval).getByRole("button", { name: "Connect this computer" }),
    );

    // Approved: the address loses the request, and the page is the reader's
    // agents and devices from here on.
    await vi.waitFor(() =>
      expect(routerReplace).toHaveBeenCalledWith("/connection"),
    );
    expect(
      await screen.findByRole("region", { name: "Your local agents" }),
    ).toBeVisible();
    // The approved computer has its row at once, before its app signed in.
    const devices = screen.getByRole("region", { name: "Your devices" });
    expect(
      within(devices).getByRole("row", { name: /work-laptop/ }),
    ).toHaveTextContent("Connecting…");
    expect(
      screen.getByText("The app is connecting the agents on your computer…"),
    ).toBeVisible();
    expect(
      screen.queryByRole("region", { name: "Approve the sign-in" }),
    ).not.toBeInTheDocument();

    // The app signed in and its computer is listed: the row is the device.
    mockConnected({ appSignedIn: true, clients: [] });
    mockDevices(["work-laptop"]);
    rerender(<ConnectionPage />);
    await vi.waitFor(() =>
      expect(screen.queryByText("Connecting…")).not.toBeInTheDocument(),
    );
    expect(
      screen.queryByText("The app is connecting the agents on your computer…"),
    ).not.toBeInTheDocument();
    // Revoked later: the computer is gone, and no "Connecting…" comes back.
    mockDevices([]);
    rerender(<ConnectionPage />);
    expect(screen.queryByText("Connecting…")).not.toBeInTheDocument();
  });

  it("stops showing an approved computer as connecting after 30 s with no sign-in", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const user = userEvent.setup({
        advanceTimers: vi.advanceTimersByTime,
      });
      render(<ConnectionPage />);
      const approval = await screen.findByRole("region", {
        name: "Approve the sign-in",
      });
      await within(approval).findByText("work-laptop");
      await user.click(
        within(approval).getByRole("button", { name: "Connect this computer" }),
      );
      expect(await screen.findByText("Connecting…")).toBeVisible();

      await act(async () => {
        vi.advanceTimersByTime(30_000);
      });
      expect(screen.queryByText("Connecting…")).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("is the page from before the sign-in while it asks for the approval, whatever else is signed in", async () => {
    mockConnected({ appSignedIn: true, clients: [] });
    render(<ConnectionPage />);

    expect(
      await screen.findByRole("button", { name: "Connect this computer" }),
    ).toBeVisible();
    expectNoSignedInState();
  });

  it("goes on as the usual page, with no request in its address, when the request is gone", async () => {
    mockConnected({ appSignedIn: true, clients: [] });
    api.use(
      http.get(`${origin}/api/client-connections/request-1`, () =>
        HttpResponse.json({ error: { message: "gone" } }, { status: 410 }),
      ),
    );
    render(<ConnectionPage />);

    await vi.waitFor(() =>
      expect(routerReplace).toHaveBeenCalledWith("/connection"),
    );
    // Signed in on another computer: the page is the signed-in one, and
    // offers no download.
    expect(
      await screen.findByRole("region", { name: "Your local agents" }),
    ).toBeVisible();
    expect(screen.getByRole("region", { name: "Your devices" })).toBeVisible();
    expect(
      screen.queryByRole("heading", { name: "Connection request expired" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("link", { name: "Get the Archestra app" }),
    ).not.toBeInTheDocument();
  });
});

describe("ConnectPage (back from the app after a sign-in)", () => {
  beforeEach(() => {
    sessionStorage.clear();
    mockOrganization({});
    mockApp({ manifest: appManifest() });
    mockConnected({ appSignedIn: false, clients: [] });
  });

  function landOn(result: string) {
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams(`signIn=${result}`) as ReturnType<
        typeof useSearchParams
      >,
    );
    render(<ConnectionPage />);
  }

  it("says the computer this tab approved is connected, and its address loses the result", () => {
    sessionStorage.setItem(
      "connect:approved-computer",
      JSON.stringify({ name: "work-laptop", platform: "macos" }),
    );

    landOn("approved");

    expect(
      screen.getByRole("heading", {
        name: "work-laptop is connected to Example Platform",
      }),
    ).toBeVisible();
    expect(routerReplace).toHaveBeenCalledWith("/connection");
    expect(sessionStorage.getItem("connect:approved-computer")).toBeNull();
  });

  it("closes the notice", async () => {
    landOn("approved");

    await userEvent.click(screen.getByRole("button", { name: "Dismiss" }));

    expect(
      screen.queryByRole("heading", { name: /is connected to/ }),
    ).toBeNull();
  });

  it("names no computer when this tab approved none", () => {
    landOn("approved");

    expect(
      screen.getByRole("heading", {
        name: "Your computer is connected to Example Platform",
      }),
    ).toBeVisible();
  });

  it("says the sign-in was denied", () => {
    landOn("denied");

    expect(
      screen.getByRole("heading", { name: "Sign-in denied" }),
    ).toBeVisible();
    expectNoSignedInState();
  });

  it("ignores a result it does not know", () => {
    landOn("anything");

    expect(
      screen.queryByRole("heading", { name: /is connected to/ }),
    ).toBeNull();
    expect(routerReplace).not.toHaveBeenCalled();
  });
});

/** No agents, and tiles that say what is ready, not what is connected. */
function expectNoSignedInState() {
  expect(
    screen.queryByRole("region", { name: "Your local agents" }),
  ).not.toBeInTheDocument();
  expect(
    screen.queryByRole("region", { name: "What your agents get" }),
  ).not.toBeInTheDocument();
  expect(
    screen.queryByRole("region", { name: "Your devices" }),
  ).not.toBeInTheDocument();
  expect(screen.queryByText("Connected")).not.toBeInTheDocument();
  expect(screen.queryByText("Not connected")).not.toBeInTheDocument();
}
