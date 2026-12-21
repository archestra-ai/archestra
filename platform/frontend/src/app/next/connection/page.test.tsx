import { archestraApiClient } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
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

const CLAUDE_CODE: ConnectedClient = {
  clientId: "claude-code",
  name: "Claude Code",
  lastConnectedAt: "2026-01-02T00:00:00.000Z",
  deviceNames: ["work-laptop"],
};

describe("Connect under /next (no sign-in request)", () => {
  beforeEach(() => window.sessionStorage.clear());

  it("lists the agents before it knows when they were last active", () => {
    mockApp({ manifest: appManifest() });
    mockConnected({ appSignedIn: true, clients: [CLAUDE_CODE] });
    mockLastSeen({ isFetching: true });
    const view = openConnectPage();

    expect(screen.getByText("Claude Code")).toBeInTheDocument();
    expect(
      screen.getByRole("status", { name: "Loading last active" }),
    ).toBeInTheDocument();
    expect(screen.queryByText("Not active yet")).not.toBeInTheDocument();

    mockLastSeen({ data: { "claude-code": null } });
    view.rerender(<ConnectionPage />);
    expect(screen.getByText("Not active yet")).toBeInTheDocument();

    // It could not be read: that is not "never active".
    mockLastSeen({});
    view.rerender(<ConnectionPage />);
    expect(screen.getByText("Claude Code")).toBeInTheDocument();
    expect(screen.queryByText("Not active yet")).not.toBeInTheDocument();
  });

  it("marks the download step done once the app is taken, and keeps it on reload", async () => {
    const user = userEvent.setup();
    mockApp({ manifest: appManifest() });
    const view = openConnectPage();
    const setup = screen.getByRole("region", {
      name: /^Bring the agents on your computer into/,
    });
    const download = within(setup).getByRole("link", {
      name: "Get the Archestra app",
    });
    download.addEventListener("click", (event) => event.preventDefault());
    await user.click(download);
    expect(
      within(setup).queryByRole("link", { name: "Get the Archestra app" }),
    ).not.toBeInTheDocument();
    expect(
      within(setup).getByRole("button", { name: "Show completed" }),
    ).toBeInTheDocument();
    view.unmount();
    openConnectPage();
    expect(
      screen.queryByRole("link", { name: "Get the Archestra app" }),
    ).not.toBeInTheDocument();
  });

  it("leads with the two steps: the app's download, then connecting this computer", () => {
    mockApp({ manifest: appManifest() });
    openConnectPage();

    const setup = screen.getByRole("region", {
      name: /^Bring the agents on your computer into/,
    });
    const download = within(setup).getByRole("link", {
      name: "Get the Archestra app",
    });
    expect(download).toHaveAttribute(
      "href",
      "/api/archestra-cli/darwin-arm64/app",
    );
    expect(download).toHaveAttribute("download", "Archestra.dmg");
    // The agents the app connects, by name.
    const marks = within(setup).getByRole("list", {
      name: "Agents the app connects",
    });
    expect(within(marks).getAllByRole("listitem")).toHaveLength(3);
    expect(setup).toHaveTextContent("Claude Code, Cursor, Codex CLI");
    expect(setup).toHaveTextContent("and any agent you install later");
    expect(
      within(setup).getByRole("link", { name: "Connect this computer" }),
    ).toHaveAttribute(
      "href",
      `archestra://connect?url=${encodeURIComponent(window.location.origin)}`,
    );
    // Nothing is listed until the app signs in.
    expect(
      screen.queryByRole("region", { name: "Your devices" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("connects this computer also where the deployment serves only the program, as a local stack does", () => {
    mockApp({ manifest: appManifest({ appTargets: [] }) });
    openConnectPage();

    const setup = screen.getByRole("region", {
      name: /^Bring the agents on your computer into/,
    });
    expect(
      within(setup).getByRole("link", { name: "Connect this computer" }),
    ).toHaveAttribute(
      "href",
      `archestra://connect?url=${encodeURIComponent(window.location.origin)}`,
    );
    expect(
      within(setup).queryByRole("link", { name: "Download the profile" }),
    ).not.toBeInTheDocument();
  });

  it("says when the deployment does not offer the app", () => {
    mockApp({ manifest: null });
    openConnectPage();

    expect(
      screen.queryByRole("link", { name: "Get the Archestra app" }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByText("The Archestra app is not available here yet"),
    ).toBeVisible();
    expect(
      screen.queryByRole("link", { name: "Settings" }),
    ).not.toBeInTheDocument();
  });

  it("gives the CLI's one command for either system", async () => {
    mockApp({ manifest: appManifest() });
    openConnectPage();

    await userEvent.click(screen.getByRole("button", { name: "Use the CLI" }));

    const dialog = screen.getByRole("dialog", { name: "Install with the CLI" });
    const prompt = within(dialog).getByRole("region", {
      name: "CLI installation",
    });
    expect(prompt).toHaveTextContent("/api/archestra-cli/install.sh");
    expect(prompt).toHaveTextContent(
      `archestra login --url ${window.location.origin}`,
    );
    await userEvent.click(
      within(dialog).getByRole("radio", { name: "Windows" }),
    );
    expect(prompt).toHaveTextContent("/api/archestra-cli/install.ps1");
  });

  it("opens what a row holds: a dialog for the servers, the page for the LLM proxy and the guardrails", async () => {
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

    expect(screen.getByRole("link", { name: "LLM proxy" })).toHaveAttribute(
      "href",
      "/llm/proxy",
    );
    expect(screen.getByRole("link", { name: "Guardrails" })).toHaveAttribute(
      "href",
      "/openappa",
    );
    // Same filters as the old page's Statistics.
    expect(screen.getByRole("link", { name: "Usage" })).toHaveAttribute(
      "href",
      expect.stringContaining("/usage?timeframe=30d&metric=sessions"),
    );
    expect(screen.getByRole("link", { name: "Settings" })).toHaveAttribute(
      "href",
      "/settings/connection",
    );

    await userEvent.click(screen.getByRole("button", { name: "MCP tools" }));

    const dialog = await screen.findByRole("dialog", { name: "MCP servers" });
    expect(
      within(dialog).getByRole("textbox", { name: "Search servers" }),
    ).toBeVisible();
  });

  it("leaves out what the organization turned off", () => {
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

    const ready = screen.getByRole("region", {
      name: "What your agents get once connected",
    });
    expect(ready).toHaveTextContent("LLM proxyOn");
    expect(ready).toHaveTextContent("GuardrailsObserve only");
    expect(ready).not.toHaveTextContent("Skills");
    expect(ready).not.toHaveTextContent("Plugins");
    expect(ready).not.toHaveTextContent("Connected");
  });

  it("shows the reader's devices and agents once the app is signed in", () => {
    vi.mocked(useHasPermissions).mockReturnValue({
      data: true,
    } as ReturnType<typeof useHasPermissions>);
    mockApp({ manifest: appManifest() });
    mockDevices(["work-laptop"]);
    mockConnected({
      appSignedIn: true,
      clients: [
        {
          ...CLAUDE_CODE,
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
          ...CLAUDE_CODE,
          clientId: "codex",
          name: "Codex",
          disconnectedAt: "2026-01-03T00:00:00.000Z",
        },
      ],
    });
    mockOrganization({ data: { connectionLlmProxyEnabled: true } });
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams() as ReturnType<typeof useSearchParams>,
    );
    render(<ConnectionPage />);

    expect(
      screen.queryByRole("link", { name: "Get the Archestra app" }),
    ).not.toBeInTheDocument();
    const agents = screen.getByRole("region", {
      name: "Agents on work-laptop",
    });
    expect(agents).toHaveTextContent("Claude Code");
    expect(agents).toHaveTextContent("Needs a step");
    expect(agents).not.toHaveTextContent("Codex");
    const devices = screen.getByRole("region", { name: "Your devices" });
    expect(devices).toHaveTextContent("work-laptop");
    expect(devices).toHaveTextContent("Online");
    expect(
      within(devices).getByRole("button", { name: "Revoke work-laptop" }),
    ).toBeVisible();
    // What the agents get, and how each part is on them.
    const parts = screen.getByRole("region", { name: "What your agents get" });
    expect(
      within(parts).getByRole("link", { name: /LLM proxy/ }),
    ).toHaveTextContent("Needs a step");
  });

  it("lists the agents in the order of the app's menu, not by when each connected", () => {
    mockApp({ manifest: appManifest() });
    mockDevices(["work-laptop"]);
    mockConnected({
      appSignedIn: true,
      // Newest connect first, as the server answers.
      clients: [
        {
          ...CLAUDE_CODE,
          clientId: "codex",
          name: "Codex",
          lastConnectedAt: "2026-01-02T00:00:01.000Z",
        },
        CLAUDE_CODE,
      ],
    });
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams() as ReturnType<typeof useSearchParams>,
    );
    render(<ConnectionPage />);

    const agents = screen.getByRole("region", {
      name: "Agents on work-laptop",
    });
    const text = agents.textContent ?? "";
    expect(text.indexOf("Claude Code")).toBeGreaterThan(-1);
    expect(text.indexOf("Claude Code")).toBeLessThan(text.indexOf("Codex"));
  });

  it("keeps reading the agents after the app sends the browser back, as they arrive one by one", async () => {
    mockApp({ manifest: appManifest() });
    mockDevices(["work-laptop"]);
    // The page loaded between the first agent and the next.
    const signedIn = { appSignedIn: true, clients: [CLAUDE_CODE] };
    mockConnected(signedIn);
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams("signIn=approved") as ReturnType<
        typeof useSearchParams
      >,
    );
    render(<ConnectionPage />);

    const polling = () =>
      vi
        .mocked(useConnectedClients)
        .mock.lastCall?.[0]?.refetchInterval?.(signedIn as never);
    await vi.waitFor(() => expect(polling()).toBe(1000));
    expect(routerReplace).toHaveBeenCalledWith("/next/connection");
  });

  it("connects a new device: this computer by its link, another with the app or the CLI", async () => {
    mockApp({ manifest: appManifest() });
    mockConnected({ appSignedIn: true, clients: [] });
    mockDevices(["work-laptop"]);
    openConnectPage();

    const devices = screen.getByRole("region", { name: "Your devices" });
    await userEvent.click(
      within(devices).getByRole("button", { name: "Connect new device" }),
    );
    const dialog = screen.getByRole("dialog", { name: "Connect new device" });
    expect(
      within(dialog).getByRole("link", { name: "Get the Archestra app" }),
    ).toHaveAttribute("href", "/api/archestra-cli/darwin-arm64/app");
    expect(within(dialog).getByText(/archestra login --url/)).toBeVisible();
    await userEvent.click(
      within(dialog).getByRole("link", { name: "Connect this computer" }),
    );
    expect(
      document.querySelector('iframe[src^="archestra://connect?url="]'),
    ).not.toBeNull();
  });

  it("has no way to a new device where the app is not offered", () => {
    mockApp({ manifest: null });
    mockConnected({ appSignedIn: true, clients: [] });
    mockDevices(["work-laptop"]);
    openConnectPage();

    expect(screen.getByRole("region", { name: "Your devices" })).toBeVisible();
    expect(screen.queryByText("Connect new device")).not.toBeInTheDocument();
  });

  it("shows only the agents in the local app", () => {
    vi.mocked(useConnectedDevices).mockReturnValue({
      data: undefined,
    } as unknown as ReturnType<typeof useConnectedDevices>);
    mockConnected({ appSignedIn: true, clients: [CLAUDE_CODE] });
    render(
      <LocalModeProvider>
        <ConnectionPage />
      </LocalModeProvider>,
    );

    expect(
      screen.getByRole("region", { name: "Agents on work-laptop" }),
    ).toHaveTextContent("Claude Code");
    expect(useConnectedDevices).toHaveBeenCalledWith({ enabled: false });
    expect(screen.queryByText("Online")).not.toBeInTheDocument();
  });

  it("lists the local app's agents in the order of the app's menu too", () => {
    vi.mocked(useConnectedDevices).mockReturnValue({
      data: undefined,
    } as unknown as ReturnType<typeof useConnectedDevices>);
    mockConnected({
      appSignedIn: true,
      // Newest connect first, as the server answers.
      clients: [
        {
          ...CLAUDE_CODE,
          clientId: "codex",
          name: "Codex",
          lastConnectedAt: "2026-01-02T00:00:01.000Z",
        },
        CLAUDE_CODE,
      ],
    });
    render(
      <LocalModeProvider>
        <ConnectionPage />
      </LocalModeProvider>,
    );

    const text =
      screen.getByRole("region", { name: "Agents on work-laptop" })
        .textContent ?? "";
    expect(text.indexOf("Claude Code")).toBeGreaterThan(-1);
    expect(text.indexOf("Claude Code")).toBeLessThan(text.indexOf("Codex"));
  });

  it("reads the connected agents again when another tab approves the sign-in", async () => {
    mockApp({ manifest: appManifest() });
    openConnectPage();

    act(() => postConnected());

    await vi.waitFor(() => expect(refreshConnectedMock).toHaveBeenCalled());
  });
});

describe("Connect under /next (the app's sign-in request)", () => {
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
          startedElsewhere: false,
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

  it("asks to approve the sign-in, then shows the computer connecting", async () => {
    render(<ConnectionPage />);

    const approval = screen.getByRole("region", { name: "Approve sign-in" });
    expect(
      await within(approval).findByText("Connect work-laptop"),
    ).toBeVisible();
    expect(
      within(approval).queryByText("Started from another network"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("link", { name: "Get the Archestra app" }),
    ).not.toBeInTheDocument();
    // Whatever else is signed in, nothing is listed while it asks.
    expect(
      screen.queryByRole("region", { name: "Your devices" }),
    ).not.toBeInTheDocument();

    const connect = within(approval).getByRole("button", {
      name: "Connect this computer",
    });
    await userEvent.click(connect);

    await vi.waitFor(() =>
      expect(routerReplace).toHaveBeenCalledWith("/next/connection"),
    );
    const devices = await screen.findByRole("region", { name: "Your devices" });
    expect(devices).toHaveTextContent("Connecting…");
    expect(
      screen.getByText("The app is connecting the agents on your computer…"),
    ).toBeVisible();
  });

  it("warns when the sign-in started from another network", async () => {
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
          startedElsewhere: true,
          expiresAt: "2099-01-01T00:00:00Z",
          kind: "batch",
          signIn: true,
          clients: [],
        }),
      ),
    );
    render(<ConnectionPage />);
    const approval = screen.getByRole("region", { name: "Approve sign-in" });
    expect(
      await within(approval).findByText("Started from another network"),
    ).toBeVisible();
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
      expect(routerReplace).toHaveBeenCalledWith("/next/connection"),
    );
    expect(
      await screen.findByRole("region", { name: "Your devices" }),
    ).toBeVisible();
  });
});
