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
} from "@/lib/auth/auth.query";
import {
  type ConnectManifest,
  useConnectManifest,
} from "@/lib/connect-program.query";
import { postConnected } from "@/lib/connect-signal";
import {
  type ConnectedClient,
  useConnectedClients,
} from "@/lib/connected-client.query";
import { useGuardrailsDeployment } from "@/lib/guardrails-deployment.query";
import { useAppName } from "@/lib/hooks/use-app-name";
import { useLlmProxy } from "@/lib/llm-proxy.query";
import { useInternalMcpCatalog } from "@/lib/mcp/internal-mcp-catalog.query";
import { useSearchParams } from "@/lib/navigation";
import { organizationKeys, useOrganization } from "@/lib/organization.query";
import { usePlugins } from "@/lib/plugins/plugin.query";
import { markShellSeeded } from "@/lib/shell-deferral";
import { useSkillsPaginated } from "@/lib/skills/skill.query";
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
const refreshConnectedMock = vi.fn();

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
  useRefreshConnectedClients: () => refreshConnectedMock,
}));
vi.mock("./connection-flow", () => ({
  ConnectionFlow: (props: unknown) => connectionFlowMock(props),
}));
vi.mock("./program-request-flow", () => ({
  ProgramRequestFlow: (props: unknown) => programRequestFlowMock(props),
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
function mockConnected(data: {
  appSignedIn: boolean;
  clients: ConnectedClient[];
}) {
  vi.mocked(useConnectedClients).mockReturnValue({
    data,
    isPending: false,
  } as unknown as ReturnType<typeof useConnectedClients>);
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

describe("ConnectPage (no connect request)", () => {
  it("offers the app's download for the reader's system, and shows where their agents will be", () => {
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
    expect(
      screen.getByRole("heading", { name: "After you connect" }),
    ).toBeVisible();
    expect(
      screen.getByText("Your agents and computers show up here"),
    ).toBeVisible();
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
    expect(screen.getByText("Ask an admin to turn it on.")).toBeVisible();
  });

  it("offers no download where the deployment serves no program", () => {
    mockApp({ manifest: appManifest({ programVersion: null }) });
    openConnectPage();

    expect(
      screen.queryByRole("link", { name: "Get the Archestra app" }),
    ).not.toBeInTheDocument();
  });

  it("opens the steps, with the link that connects this computer", async () => {
    mockApp({ manifest: appManifest() });
    openConnectPage();

    fireEvent.click(
      screen.getByRole("link", { name: "Get the Archestra app" }),
    );

    const dialog = await screen.findByRole("dialog", {
      name: "Get the Archestra app",
    });
    expect(
      within(dialog).getByRole("heading", { name: "Download and open it" }),
    ).toBeVisible();
    // The app learns this deployment from the link: its address and no more.
    expect(
      within(dialog).getByRole("link", { name: "Connect this computer" }),
    ).toHaveAttribute(
      "href",
      `archestra://connect?url=${encodeURIComponent(window.location.origin)}`,
    );
    // The page now asks whether the app signed in.
    expect(within(dialog).getByRole("status")).toHaveTextContent(
      "Waiting for the app to sign in…",
    );
  });

  it("lets the reader pick another system before the download", async () => {
    mockApp({ manifest: appManifest() });
    openConnectPage();

    await userEvent.click(screen.getByRole("combobox", { name: "Platform" }));
    await userEvent.click(
      await screen.findByRole("option", { name: "Linux, x86-64" }),
    );

    const download = screen.getByRole("link", {
      name: "Get the Archestra app",
    });
    expect(download).toHaveAttribute("href", "/api/archestra-cli/linux-x86_64");
    expect(download).toHaveAttribute("download", "archestra");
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

  it("says the app is connected, and lists the reader's agents with what each has", () => {
    mockApp({ manifest: appManifest() });
    mockConnected({
      appSignedIn: true,
      clients: [
        {
          clientId: "claude-code",
          name: "Claude Code",
          lastConnectedAt: "2026-01-02T00:00:00.000Z",
          deviceNames: ["work-laptop"],
          lastSeenAt: null,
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
          lastSeenAt: null,
          disconnectedAt: "2026-01-03T00:00:00.000Z",
        },
      ],
    });
    openConnectPage();

    expect(
      screen.getByRole("heading", { name: "The Archestra app is connected" }),
    ).toBeVisible();
    expect(
      screen.queryByRole("link", { name: "Get the Archestra app" }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Your agents" })).toBeVisible();
    const rows = screen.getAllByRole("row").slice(1);
    expect(rows).toHaveLength(1);
    const cells = within(rows[0]).getAllByRole("cell");
    expect(cells[0]).toHaveTextContent("Claude Code");
    expect(cells[0]).toHaveTextContent("On work-laptop");
    // MCPs, Skills, Guardrails, AI Gateway.
    expect(cells[1]).toHaveTextContent("On");
    expect(cells[2]).toHaveTextContent("Off");
    expect(cells[4]).toHaveTextContent("Needs a step");
    expect(
      screen.queryByText("Your agents and computers show up here"),
    ).not.toBeInTheDocument();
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
    expect(tiles).toEqual([
      "LLM proxyOnEvery model call goes through it",
      "GuardrailsObserve onlyLogged, not blocked",
    ]);
  });

  it("reads the connected agents again when another tab approves the sign-in", async () => {
    mockApp({ manifest: appManifest() });
    openConnectPage();

    act(() => postConnected());

    await vi.waitFor(() => expect(refreshConnectedMock).toHaveBeenCalled());
  });
});
