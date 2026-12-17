import { archestraApiClient, type SupportedProvider } from "@archestra/shared";
import { CONNECTION_SETUP_TOKEN_TTL_MS } from "@archestra/shared/connection-setup";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { toast } from "sonner";
import { useSearchParams } from "@/lib/navigation";

vi.mock("@/lib/navigation");
vi.mock("sonner");
vi.mock("@/lib/clipboard");

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  useHasPermissions,
  useScopedCapabilities,
  useSession,
} from "@/lib/auth/auth.query";
import appConfig from "@/lib/config/config";
import { useConfig, useFeature } from "@/lib/config/config.query";
import {
  clientConnectionQueryKey,
  connectionSetupSeedQueryKey,
} from "@/lib/connection-approval-query-keys";
import { useAppName } from "@/lib/hooks/use-app-name";
import { useOrganization } from "@/lib/organization.query";
import { markShellSeeded } from "@/lib/shell-deferral";
import { CONNECT_CLIENTS } from "./clients";
import { ConnectCommandPanel } from "./connect-command-panel";
import {
  getConnectableProviders,
  resolveConnectionBaseUrl,
} from "./connection-flow.utils";
import {
  type ConnectionSetupInputs,
  connectionSetupBody,
  connectionSetupInputsKey,
  connectionSetupKeyDigest,
  firstConnectionSetupInputs,
} from "./connection-setup-payload";

const {
  createSetupMock,
  setupHookOptions,
  skillNamesMock,
  pluginsMock,
  everyUsablePluginMock,
  skillsMarketplaceVisibleMock,
} = vi.hoisted(() => ({
  createSetupMock: vi.fn(),
  setupHookOptions: {} as {
    onRefused?: (message: string, body: object) => void;
  },
  skillNamesMock: vi.fn(),
  pluginsMock: vi.fn(),
  // The same list asked without the default audience: every plugin the
  // viewer may use, where a plugin named in a request is looked up.
  everyUsablePluginMock: vi.fn(),
  skillsMarketplaceVisibleMock: vi.fn(() => true),
}));

vi.mock("@/lib/connection-setup.query", () => ({
  useCreateConnectionSetup: (options?: {
    onRefused?: (message: string, body: object) => void;
  }) => {
    setupHookOptions.onRefused = options?.onRefused;
    return { mutateAsync: createSetupMock, isPending: false };
  },
}));

vi.mock("@/lib/skills/skill.query", () => ({
  useSkillNames: (params: { enabled: boolean }) => skillNamesMock(params),
}));

/** What the names endpoint answers: at most the setup cap, plus the total. */
function skillNames(
  skills: { id: string; name: string }[],
  total = skills.length,
) {
  return { data: { data: skills, total }, isPending: false };
}

vi.mock("./skills-marketplace-step", () => ({
  // The marketplace step has its own test file; here it only matters whether
  // the panel renders it as a step.
  useSkillsMarketplaceVisible: () => skillsMarketplaceVisibleMock(),
  SkillsMarketplaceStep: () => <div data-testid="skills-marketplace-step" />,
}));

vi.mock("@/lib/plugins/plugin.query", async (importOriginal) => ({
  isDeliverablePlugin: (
    await importOriginal<typeof import("@/lib/plugins/plugin.query")>()
  ).isDeliverablePlugin,
  usePlugins: (enabled?: boolean, filters?: { access?: string[] }) =>
    filters?.access?.includes("others")
      ? everyUsablePluginMock(enabled)
      : pluginsMock(enabled),
}));

// The per-gateway server list fetches its own data; its behavior is pinned in
// gateway-servers-summary.test.tsx, so the panel test only needs a stand-in.
vi.mock("./gateway-servers-summary", () => ({
  GatewayServersSummary: ({ gatewayId }: { gatewayId: string }) => (
    <div data-testid="gateway-servers-summary" data-gateway-id={gatewayId} />
  ),
}));

vi.mock("@/lib/auth/auth.query");

vi.mock("@/lib/config/config.query");

vi.mock("@/lib/hooks/use-app-name");

const {
  availableKeysMock,
  createKeyMock,
  modelsByProviderMock,
  syncModelsMock,
  syncModelsStateMock,
} = vi.hoisted(() => ({
  availableKeysMock: vi.fn(),
  createKeyMock: vi.fn(),
  modelsByProviderMock: vi.fn(),
  syncModelsMock: vi.fn(),
  // The refresh mutation's state, as the panel reads it after a sync.
  syncModelsStateMock: vi.fn(),
}));

vi.mock("@/lib/llm-models.query", () => ({
  useLlmModels: () => ({ data: [] }),
  useLlmModelsByProvider: (params: unknown) => ({
    modelsByProvider: modelsByProviderMock(params),
  }),
  useSyncLlmModels: () => ({
    mutate: syncModelsMock,
    isPending: false,
    isError: false,
    isSuccess: false,
    data: undefined,
    ...(syncModelsStateMock() ?? {}),
  }),
}));

// The enterprise plan wizard has its own tests; the panel only opens it.
vi.mock(
  "@/app/llm/model-providers/_parts/copilot-organization-connect-dialog",
  () => ({
    CopilotOrganizationConnectDialog: ({ open }: { open: boolean }) =>
      open ? <div data-testid="copilot-plan-dialog" /> : null,
  }),
);

vi.mock("@/lib/llm-provider-api-keys.query", () => ({
  useAvailableLlmProviderApiKeys: () => availableKeysMock(),
  useCreateLlmProviderApiKey: () => ({
    mutateAsync: createKeyMock,
    isPending: false,
  }),
}));

vi.mock("@/components/github-copilot-sign-in", () => ({
  GithubCopilotSignIn: ({ onToken }: { onToken: (token: string) => void }) => (
    <button type="button" onClick={() => onToken("gho_test")}>
      Sign in with GitHub
    </button>
  ),
}));

vi.mock("@/components/create-llm-provider-api-key-dialog", () => ({
  CreateLlmProviderApiKeyDialog: ({ open }: { open: boolean }) =>
    open ? <div data-testid="add-provider-key-dialog" /> : null,
}));

// Stubbed so the gate's provider logo stays out of jsdom; the
// branded-CTA test asserts on the provider it's told to render.
vi.mock("@/components/provider-icon", () => ({
  ProviderIcon: ({ provider }: { provider: string }) => (
    <span data-testid="provider-icon" data-provider={provider} />
  ),
}));

function findClient(id: string) {
  const client = CONNECT_CLIENTS.find((c) => c.id === id);
  if (!client) throw new Error(`Missing fixture client: ${id}`);
  return client;
}

/** An admin's per-client key mapping (Settings → Connection). */
function mapClientProviderKeys(mapping: Record<string, SupportedProvider[]>) {
  vi.mocked(useOrganization).mockReturnValue({
    data: {
      connectionClientProviderKeys: Object.fromEntries(
        Object.entries(mapping).map(([clientId, providers]) => [
          clientId,
          providers.map((provider) => ({
            provider,
            providerApiKeyId: `${provider}-org-key`,
          })),
        ]),
      ),
    },
  } as unknown as ReturnType<typeof useOrganization>);
}

const claudeClient = findClient("claude-code");

const COMMAND =
  "curl -fsSL 'http://localhost:9000/api/connection-setups/tok' | bash";

let restoreTimer: () => void;

beforeEach(() => {
  // These tests cover command generation, not the 350 ms debounce interval.
  // Keep scheduling asynchronous while avoiding that real wait in every case.
  const nativeSetTimeout = globalThis.setTimeout;
  const timerSpy = vi
    .spyOn(globalThis, "setTimeout")
    .mockImplementation((handler, timeout, ...args) =>
      nativeSetTimeout(handler, timeout === 350 ? 0 : timeout, ...args),
    );
  restoreTimer = () => timerSpy.mockRestore();
});

afterEach(() => restoreTimer());

function renderPanelProps(
  overrides: Partial<Parameters<typeof ConnectCommandPanel>[0]> = {},
): Parameters<typeof ConnectCommandPanel>[0] {
  return {
    client: claudeClient,
    mcpGateways: [{ id: "g1", name: "My Gateway", agentType: "mcp_gateway" }],
    mcpGatewayId: "g1",
    onMcpGatewaySelect: vi.fn(),
    llmProxyId: "p1",
    urlProvider: null,
    onProviderSelect: vi.fn(),
    baseUrl: "http://localhost:9000/v1",
    ...overrides,
  };
}

function renderPanel(
  overrides: Partial<Parameters<typeof ConnectCommandPanel>[0]> = {},
) {
  return render(<ConnectCommandPanel {...renderPanelProps(overrides)} />, {
    wrapper: queryWrapper(),
  });
}

/** The Desktop band's visible command box, not the hidden one that sizes it. */
function shownCommandBox() {
  return (
    Array.from(document.querySelectorAll("pre")).find(
      (pre) => !pre.closest("[data-sizer]"),
    ) ?? null
  );
}

/** The Desktop band shows a setup command on two lines after a "$" prompt. */
async function expectShownCommand(command: string) {
  const quote = command.indexOf(" '");
  const shown = `$ ${command.slice(0, quote)} \\\n  ${command.slice(quote + 1)}`;
  await waitFor(() => expect(shownCommandBox()?.textContent).toBe(shown));
}

/** The panel reads the approval request through React Query; rerenders keep the wrapper. */
function queryWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
}

// Radix Select scrolls the focused option; jsdom has no layout engine.
Element.prototype.scrollIntoView = vi.fn();

beforeEach(() => {
  vi.mocked(useSearchParams).mockReturnValue(
    new URLSearchParams() as ReturnType<typeof useSearchParams>,
  );
  vi.clearAllMocks();
  vi.mocked(useFeature).mockReturnValue(true);
  vi.mocked(useConfig).mockReturnValue({
    data: { features: { plugins: true } },
    isPending: false,
    isError: false,
  } as ReturnType<typeof useConfig>);
  vi.mocked(useAppName).mockReturnValue("Archestra");
  vi.mocked(useHasPermissions).mockReturnValue({
    data: true,
  } as ReturnType<typeof useHasPermissions>);
  vi.mocked(useSession).mockReturnValue({
    data: { user: { id: "user-1" } },
  } as ReturnType<typeof useSession>);
  pluginGrants(["*"]);
  availableKeysMock.mockReturnValue({
    data: [{ provider: "anthropic" }, { provider: "bedrock" }],
  });
  createKeyMock.mockResolvedValue({ id: "key-1" });
  modelsByProviderMock.mockReturnValue({
    openai: [{ id: "gpt-5.5" }],
    "github-copilot": [{ id: "gpt-4o" }],
  });
  skillNamesMock.mockReturnValue(
    skillNames([
      { id: "s1", name: "warehouse-postgres" },
      { id: "s2", name: "billing-pipeline" },
    ]),
  );
  pluginsMock.mockImplementation((enabled: boolean | undefined) => ({
    data: enabled
      ? [
          {
            id: "b1",
            displayName: "OpenAPPA",
            clientType: "claude-code",
            enabled: true,
            contentHash: "hash-1",
            approvedContentHash: "hash-1",
            supportedPlatforms: ["posix"],
          },
        ]
      : undefined,
    isPending: false,
  }));
  everyUsablePluginMock.mockReturnValue({ data: [], isPending: false });
  createSetupMock.mockResolvedValue({
    id: "setup-1",
    command: COMMAND,
    expiresAt: new Date().toISOString(),
    tokenStart: "tok",
    plugins: [],
  });
});

vi.mock("@/lib/organization.query");

// The components under test resolve provider labels through
// useModelProviderCatalog() -> useOrganization(); no organization data means
// "no admin overrides", i.e. every provider visible under its built-in name.
beforeEach(() => {
  vi.mocked(useOrganization).mockReturnValue({
    data: undefined,
  } as unknown as ReturnType<typeof useOrganization>);
});

describe("ConnectCommandPanel", () => {
  it("prepares the first setup at once when the approval reads came with the document", async () => {
    // This test is about the debounce itself: use the real interval.
    restoreTimer();
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams("connectRequest=demo&platform=macos") as ReturnType<
        typeof useSearchParams
      >,
    );
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    // The server seeded the request with the document (prefetchShellSeed).
    markShellSeeded(queryClient);
    queryClient.setQueryData(clientConnectionQueryKey("demo"), {
      clientId: "claude-code",
      platform: "macos",
      userCode: "ABCD-1234",
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });
    render(<ConnectCommandPanel {...renderPanelProps()} />, {
      wrapper: ({ children }) => (
        <QueryClientProvider client={queryClient}>
          {children}
        </QueryClientProvider>
      ),
    });

    // No debounce on the first preparation: every input is already here.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(createSetupMock).toHaveBeenCalledTimes(1);
  });

  it("waits for the lists to settle before the first setup of an unseeded load, and after a changed selection", async () => {
    // This test is about the debounce itself: use the real interval.
    restoreTimer();
    const gateways = [
      { id: "g1", name: "My Gateway", agentType: "mcp_gateway" as const },
      { id: "g2", name: "Team Gateway", agentType: "mcp_gateway" as const },
    ];
    const view = renderPanel({ mcpGateways: gateways });

    // Without the document's seed the lists land one by one: the first
    // preparation waits for them to settle.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(createSetupMock).not.toHaveBeenCalled();
    await waitFor(() => expect(createSetupMock).toHaveBeenCalledTimes(1));

    view.rerender(
      <ConnectCommandPanel
        {...renderPanelProps({ mcpGateways: gateways, mcpGatewayId: "g2" })}
      />,
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(createSetupMock).toHaveBeenCalledTimes(1);
    await waitFor(() =>
      expect(createSetupMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ mcpGatewayId: "g2" }),
      ),
    );
    expect(createSetupMock).toHaveBeenCalledTimes(2);
  });

  it("does not report nothing to connect while the gateway list is still loading", async () => {
    // Nothing else to include: only a gateway could make the setup.
    skillNamesMock.mockReturnValue(skillNames([]));
    pluginsMock.mockReturnValue({ data: [], isPending: false });
    const props = { mcpGateways: [], mcpGatewayId: null, llmProxyId: null };
    const view = renderPanel({ ...props, mcpGatewaysLoading: true });

    expect(screen.queryByText(/Nothing to connect yet/)).toBeNull();

    view.rerender(
      <ConnectCommandPanel
        {...renderPanelProps({ ...props, mcpGatewaysLoading: false })}
      />,
    );
    expect(await screen.findByText(/Nothing to connect yet/)).toBeVisible();
  });

  it("keeps a prepared approval when the page re-renders with the same setup", async () => {
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams("connectRequest=demo&platform=macos") as ReturnType<
        typeof useSearchParams
      >,
    );
    const view = renderPanel();
    await waitFor(() => expect(createSetupMock).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(screen.queryByTestId("approve-connection-progress")).toBeNull(),
    );

    // A permission read that lands later re-runs the preparation, but the
    // payload it would send is the same one.
    vi.mocked(useHasPermissions).mockImplementation(
      (permissions) =>
        ({
          data: !("llmVirtualKey" in permissions),
        }) as ReturnType<typeof useHasPermissions>,
    );
    view.rerender(<ConnectCommandPanel {...renderPanelProps()} />);
    await new Promise((resolve) => setTimeout(resolve, 400));

    expect(createSetupMock).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("approve-connection-progress")).toBeNull();
  });

  it("waits for shared skills before generating an approvable setup", async () => {
    skillNamesMock.mockReturnValue({ data: undefined, isPending: true });
    const view = renderPanel({ client: findClient("cursor") });

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(createSetupMock).not.toHaveBeenCalled();

    skillNamesMock.mockReturnValue(
      skillNames([{ id: "shared-skill", name: "Shared skill" }]),
    );
    view.rerender(
      <ConnectCommandPanel
        {...renderPanelProps({ client: findClient("cursor") })}
      />,
    );
    await waitFor(() =>
      expect(createSetupMock).toHaveBeenCalledWith(
        expect.objectContaining({
          skills: { skillIds: ["shared-skill"], ttlDays: null },
        }),
      ),
    );
  });

  it("offers Desktop subscription installation without a configured API key", async () => {
    availableKeysMock.mockReturnValue({ data: [] });
    createSetupMock.mockResolvedValue({
      id: "desktop-setup",
      command: COMMAND,
      installerUrl: "https://proxy.example/desktop-installer",
      expiresAt: new Date().toISOString(),
      tokenStart: "tok",
      plugins: [],
    });
    renderPanel({ client: findClient("claude-desktop") });
    await waitFor(() => {
      expect(createSetupMock).toHaveBeenCalledWith(
        expect.objectContaining({
          clientId: "claude-desktop",
          platform: "macos",
          provider: "anthropic",
          proxyAuth: "provider-key",
          model: "claude-haiku-4-5-20251001",
        }),
      );
    });
    expect(
      await screen.findByRole("link", { name: "Download installer" }),
    ).toHaveAttribute("href", "https://proxy.example/desktop-installer");
    expect(
      screen.queryByRole("link", { name: "the LLM Proxy" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("heading", { name: "Review the setup" }),
    ).toBeNull();
    expect(screen.queryByText("your Claude subscription")).toBeNull();
    expect(screen.getByText(COMMAND)).not.toBeVisible();
    await userEvent.click(
      screen.getByText(/Terminal setup, for Claude Desktop already/),
    );
    expect(screen.getByText(COMMAND)).toBeVisible();
    // The Desktop panel sits on a card, so the command must bring its own
    // terminal surface; without one it inherited the card and was unreadable.
    expect(screen.getByText(COMMAND).closest(".bg-terminal")).not.toBeNull();
    expect(createKeyMock).not.toHaveBeenCalled();
  });

  it("prepares Desktop's terminal command without downloading the installer", async () => {
    const download = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => {});
    const onStarted = vi.fn();
    availableKeysMock.mockReturnValue({ data: [] });
    createSetupMock.mockResolvedValue({
      id: "desktop-setup",
      command: COMMAND,
      installerUrl: "https://proxy.example/desktop-installer",
      expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
      tokenStart: "tok",
      plugins: [],
    });
    renderPanel({
      client: findClient("claude-desktop"),
      variant: "download",
      terminal: true,
      onStarted,
    });
    await expectShownCommand(COMMAND);
    expect(
      screen.queryByRole("button", { name: "Download installer" }),
    ).toBeNull();
    expect(download).not.toHaveBeenCalled();
    expect(onStarted).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Copy" }));
    expect(onStarted).toHaveBeenCalledTimes(1);
    download.mockRestore();
  });

  it("makes a new Desktop setup for every download, and keeps it for the terminal command until it expires", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const download = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => {});
    availableKeysMock.mockReturnValue({ data: [] });
    let n = 0;
    createSetupMock.mockImplementation(async () => {
      n += 1;
      return {
        id: `desktop-setup-${n}`,
        command: `${COMMAND} # ${n}`,
        installerUrl: `https://proxy.example/desktop-installer-${n}`,
        expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
        tokenStart: "tok",
        plugins: [],
      };
    });
    const props = {
      client: findClient("claude-desktop"),
      variant: "download" as const,
    };
    const view = renderPanel(props);
    const toTerminal = () =>
      view.rerender(
        <ConnectCommandPanel
          {...renderPanelProps({ ...props, terminal: true })}
        />,
      );
    const toInstaller = () =>
      view.rerender(<ConnectCommandPanel {...renderPanelProps(props)} />);
    // Nothing is prepared until the user asks for it.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(createSetupMock).not.toHaveBeenCalled();
    const downloadButton = () =>
      screen.getByRole("button", { name: "Download installer" });
    await user.click(downloadButton());
    await waitFor(() => expect(download).toHaveBeenCalledTimes(1));
    await user.click(downloadButton());
    await waitFor(() => expect(download).toHaveBeenCalledTimes(2));
    expect(
      download.mock.instances.map((link) =>
        (link as HTMLAnchorElement).getAttribute("href"),
      ),
    ).toEqual([
      "https://proxy.example/desktop-installer-1",
      "https://proxy.example/desktop-installer-2",
    ]);
    download.mockRestore();
    // A valid setup is kept across switches.
    toTerminal();
    await expectShownCommand(`${COMMAND} # 2`);
    toInstaller();
    toTerminal();
    await expectShownCommand(`${COMMAND} # 2`);
    expect(createSetupMock).toHaveBeenCalledTimes(2);
    // Once it expires, switching to the command makes a new one.
    act(() => vi.advanceTimersByTime(CONNECTION_SETUP_TOKEN_TTL_MS));
    expect(
      await screen.findByText(
        "This command expired. Each command works for 15 minutes.",
      ),
    ).toBeVisible();
    toInstaller();
    toTerminal();
    await expectShownCommand(`${COMMAND} # 3`);
    vi.useRealTimers();
  });

  it("marks a Desktop terminal command expired when the page comes back after the computer slept", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    availableKeysMock.mockReturnValue({ data: [] });
    createSetupMock.mockResolvedValue({
      id: "desktop-setup",
      command: COMMAND,
      installerUrl: "https://proxy.example/desktop-installer",
      expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
      tokenStart: "tok",
      plugins: [],
    });
    renderPanel({
      client: findClient("claude-desktop"),
      variant: "download",
      terminal: true,
    });
    await expectShownCommand(COMMAND);
    // The wall clock moves on while the page's timers stay paused.
    vi.setSystemTime(Date.now() + CONNECTION_SETUP_TOKEN_TTL_MS + 60_000);
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(
      await screen.findByText(
        "This command expired. Each command works for 15 minutes.",
      ),
    ).toBeVisible();
    vi.useRealTimers();
  });

  it("times a Desktop terminal command from the request, so a slow response expires with the server", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    availableKeysMock.mockReturnValue({ data: [] });
    const delay = 30_000;
    createSetupMock.mockImplementation(
      () =>
        new Promise((resolve) =>
          setTimeout(
            () =>
              resolve({
                id: "desktop-setup",
                command: COMMAND,
                installerUrl: "https://proxy.example/desktop-installer",
                expiresAt: new Date(
                  Date.now() + 15 * 60_000 - delay,
                ).toISOString(),
                tokenStart: "tok",
                plugins: [],
              }),
            delay,
          ),
        ),
    );
    renderPanel({
      client: findClient("claude-desktop"),
      variant: "download",
      terminal: true,
    });
    await waitFor(() => expect(createSetupMock).toHaveBeenCalledTimes(1));
    act(() => vi.advanceTimersByTime(delay));
    await expectShownCommand(COMMAND);
    // The server made the setup when the request reached it, 30 seconds
    // before the response arrived.
    act(() => vi.advanceTimersByTime(CONNECTION_SETUP_TOKEN_TTL_MS - delay));
    expect(
      await screen.findByText(
        "This command expired. Each command works for 15 minutes.",
      ),
    ).toBeVisible();
    vi.useRealTimers();
  });

  it("keeps each OS's Desktop terminal command when switching the OS back and forth", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    availableKeysMock.mockReturnValue({ data: [] });
    let n = 0;
    createSetupMock.mockImplementation(async () => {
      n += 1;
      return {
        id: `desktop-setup-${n}`,
        command: `${COMMAND} # ${n}`,
        installerUrl: `https://proxy.example/desktop-installer-${n}`,
        expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
        tokenStart: "tok",
        plugins: [],
      };
    });
    const props = {
      client: findClient("claude-desktop"),
      variant: "download" as const,
      terminal: true,
    };
    const view = renderPanel({ ...props, platform: "windows" });
    const toOs = (platform: "windows" | "macos") =>
      view.rerender(
        <ConnectCommandPanel {...renderPanelProps({ ...props, platform })} />,
      );
    await expectShownCommand(`${COMMAND} # 1`);
    toOs("macos");
    await expectShownCommand(`${COMMAND} # 2`);
    toOs("windows");
    await expectShownCommand(`${COMMAND} # 1`);
    toOs("macos");
    await expectShownCommand(`${COMMAND} # 2`);
    expect(createSetupMock).toHaveBeenCalledTimes(2);
    // Once its setup expires, an OS gets a new one.
    act(() => vi.advanceTimersByTime(CONNECTION_SETUP_TOKEN_TTL_MS));
    toOs("windows");
    await expectShownCommand(`${COMMAND} # 3`);
    vi.useRealTimers();
  });

  it("keeps the Desktop terminal command across switches when nothing was downloaded", async () => {
    availableKeysMock.mockReturnValue({ data: [] });
    let n = 0;
    createSetupMock.mockImplementation(async () => {
      n += 1;
      return {
        id: `desktop-setup-${n}`,
        command: `${COMMAND} # ${n}`,
        installerUrl: `https://proxy.example/desktop-installer-${n}`,
        expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
        tokenStart: "tok",
        plugins: [],
      };
    });
    const props = {
      client: findClient("claude-desktop"),
      variant: "download" as const,
    };
    const view = renderPanel({ ...props, terminal: true });
    await expectShownCommand(`${COMMAND} # 1`);
    view.rerender(<ConnectCommandPanel {...renderPanelProps(props)} />);
    await new Promise((resolve) => setTimeout(resolve, 400));
    view.rerender(
      <ConnectCommandPanel
        {...renderPanelProps({ ...props, terminal: true })}
      />,
    );
    await expectShownCommand(`${COMMAND} # 1`);
    expect(createSetupMock).toHaveBeenCalledTimes(1);
  });

  it("makes no Desktop setup on switching back to the installer for another OS", async () => {
    availableKeysMock.mockReturnValue({ data: [] });
    let n = 0;
    createSetupMock.mockImplementation(async () => {
      n += 1;
      return {
        id: `desktop-setup-${n}`,
        command: `${COMMAND} # ${n}`,
        installerUrl: `https://proxy.example/desktop-installer-${n}`,
        expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
        tokenStart: "tok",
        plugins: [],
      };
    });
    const props = {
      client: findClient("claude-desktop"),
      variant: "download" as const,
    };
    // A Windows command from a computer that is not on Windows.
    const view = renderPanel({ ...props, terminal: true, platform: "windows" });
    await expectShownCommand(`${COMMAND} # 1`);
    view.rerender(<ConnectCommandPanel {...renderPanelProps(props)} />);
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(createSetupMock).toHaveBeenCalledTimes(1);
    expect(
      screen.getByRole("button", { name: "Download installer" }),
    ).toBeEnabled();
  });

  it("keeps the Desktop terminal command when the page remounts the panel", async () => {
    availableKeysMock.mockReturnValue({ data: [] });
    let n = 0;
    createSetupMock.mockImplementation(async () => {
      n += 1;
      return {
        id: `desktop-setup-${n}`,
        command: `${COMMAND} # ${n}`,
        installerUrl: `https://proxy.example/desktop-installer-${n}`,
        expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
        tokenStart: "tok",
        plugins: [],
      };
    });
    // The page keeps the cache; another OS's plugins remount the panel.
    const props = {
      client: findClient("claude-desktop"),
      variant: "download" as const,
      terminal: true,
      setupCache: {
        byKey: new Map(),
        requestedAt: new Map(),
        pending: new Map(),
      },
    };
    const first = renderPanel(props);
    await expectShownCommand(`${COMMAND} # 1`);
    first.unmount();
    renderPanel(props);
    await expectShownCommand(`${COMMAND} # 1`);
    expect(createSetupMock).toHaveBeenCalledTimes(1);
  });

  it("waits for a Desktop setup still on its way when the page remounts the panel", async () => {
    availableKeysMock.mockReturnValue({ data: [] });
    let arrive = () => {};
    createSetupMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          arrive = () =>
            resolve({
              id: "desktop-setup",
              command: COMMAND,
              installerUrl: "https://proxy.example/desktop-installer",
              expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
              tokenStart: "tok",
              plugins: [],
            });
        }),
    );
    const props = {
      client: findClient("claude-desktop"),
      variant: "download" as const,
      terminal: true,
      setupCache: {
        byKey: new Map(),
        requestedAt: new Map(),
        pending: new Map(),
      },
    };
    const first = renderPanel(props);
    await waitFor(() => expect(createSetupMock).toHaveBeenCalledTimes(1));
    first.unmount();
    renderPanel(props);
    // Past the 350 ms pause before a request.
    await act(() => new Promise((resolve) => setTimeout(resolve, 600)));
    expect(createSetupMock).toHaveBeenCalledTimes(1);
    act(() => arrive());
    await expectShownCommand(COMMAND);
    expect(createSetupMock).toHaveBeenCalledTimes(1);
  });

  it("cancels a Desktop download still preparing when switching to the terminal", async () => {
    const download = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => {});
    availableKeysMock.mockReturnValue({ data: [] });
    let arrive = () => {};
    createSetupMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          arrive = () =>
            resolve({
              id: "desktop-setup",
              command: COMMAND,
              installerUrl: "https://proxy.example/desktop-installer",
              expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
              tokenStart: "tok",
              plugins: [],
            });
        }),
    );
    const props = {
      client: findClient("claude-desktop"),
      variant: "download" as const,
    };
    const view = renderPanel(props);
    await userEvent.click(
      screen.getByRole("button", { name: "Download installer" }),
    );
    await waitFor(() => expect(createSetupMock).toHaveBeenCalledTimes(1));
    view.rerender(
      <ConnectCommandPanel
        {...renderPanelProps({ ...props, terminal: true })}
      />,
    );
    // Past the 350 ms pause before a request: the terminal waits for the
    // setup already on its way instead of asking for another.
    await act(() => new Promise((resolve) => setTimeout(resolve, 600)));
    expect(createSetupMock).toHaveBeenCalledTimes(1);
    act(() => arrive());
    await expectShownCommand(COMMAND);
    expect(createSetupMock).toHaveBeenCalledTimes(1);
    view.rerender(<ConnectCommandPanel {...renderPanelProps(props)} />);
    expect(
      await screen.findByText("Download an installer for this setup"),
    ).toBeVisible();
    expect(download).not.toHaveBeenCalled();
    download.mockRestore();
  });

  it("shows an expired Desktop terminal command as expired, with Regenerate", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    availableKeysMock.mockReturnValue({ data: [] });
    let n = 0;
    createSetupMock.mockImplementation(async () => {
      n += 1;
      return {
        id: `desktop-setup-${n}`,
        command: `${COMMAND} # ${n}`,
        installerUrl: "https://proxy.example/desktop-installer",
        // The server's clock may be far off; the band times expiry itself.
        expiresAt: new Date(Date.now() - 60 * 60_000).toISOString(),
        tokenStart: "tok",
        plugins: [],
      };
    });
    renderPanel({
      client: findClient("claude-desktop"),
      variant: "download",
      terminal: true,
    });
    await expectShownCommand(`${COMMAND} # 1`);
    act(() => vi.advanceTimersByTime(CONNECTION_SETUP_TOKEN_TTL_MS));
    expect(
      await screen.findByText(
        "This command expired. Each command works for 15 minutes.",
      ),
    ).toBeVisible();
    expect(shownCommandBox()).toBeNull();
    await user.click(screen.getByRole("button", { name: "Regenerate" }));
    await expectShownCommand(`${COMMAND} # 2`);
    vi.useRealTimers();
  });

  it("prepares a command after switching from download mode without remounting", async () => {
    const view = renderPanel({ variant: "download" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(createSetupMock).not.toHaveBeenCalled();
    view.rerender(
      <ConnectCommandPanel {...renderPanelProps({ variant: "full" })} />,
    );
    await waitFor(() => expect(createSetupMock).toHaveBeenCalled());
    expect(await screen.findByText(COMMAND)).toBeVisible();
  });

  it.each([false, true])(
    "leaves the Desktop download step to its setup action (terminal=%s): the agent card states what the LLM proxy costs",
    async (terminal) => {
      renderPanel({
        client: findClient("claude-desktop"),
        variant: "download",
        terminal,
      });
      if (terminal) await expectShownCommand(COMMAND);
      else
        expect(
          await screen.findByRole("button", { name: "Download installer" }),
        ).toBeVisible();
      expect(screen.queryByRole("note")).not.toBeInTheDocument();
    },
  );

  it("keeps the gateway in Desktop downloads while honoring optional exclusions", async () => {
    const download = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => {});
    availableKeysMock.mockReturnValue({ data: [] });
    createSetupMock.mockResolvedValue({
      id: "desktop-setup",
      command: COMMAND,
      installerUrl: "https://proxy.example/desktop-installer",
      expiresAt: new Date().toISOString(),
      tokenStart: "tok",
      plugins: [],
    });
    renderPanel({
      client: findClient("claude-desktop"),
      variant: "download",
      exclude: ["tools", "skills", "proxy", "plugins"],
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(createSetupMock).not.toHaveBeenCalled();
    expect(skillNamesMock.mock.calls.every(([params]) => !params.enabled)).toBe(
      true,
    );
    await userEvent.click(
      screen.getByRole("button", { name: "Download installer" }),
    );
    await waitFor(() => expect(download).toHaveBeenCalledTimes(1));
    expect(download.mock.instances[0]).toHaveAttribute(
      "href",
      "https://proxy.example/desktop-installer",
    );
    download.mockRestore();
    expect(createSetupMock).toHaveBeenCalledWith(
      expect.objectContaining({ clientId: "claude-desktop" }),
    );
    expect(createSetupMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        mcpGatewayId: "g1",
        llmProxyId: undefined,
        skills: undefined,
        pluginIds: [],
      }),
    );
    expect(
      screen.queryByRole("button", { name: "Customize setup" }),
    ).toBeNull();
  });

  it("can re-enable an omitted proxy and skills from Desktop customization", async () => {
    const user = userEvent.setup();
    renderPanel({
      client: findClient("claude-desktop"),
      exclude: ["proxy", "skills"],
    });
    await waitFor(() =>
      expect(createSetupMock).toHaveBeenLastCalledWith(
        expect.objectContaining({
          mcpGatewayId: "g1",
          llmProxyId: undefined,
          skills: undefined,
        }),
      ),
    );
    await user.click(
      screen.getByRole("checkbox", {
        name: "Route model requests through the LLM Proxy",
      }),
    );
    await user.click(
      screen.getByRole("checkbox", {
        name: "Install shared skills",
      }),
    );
    await waitFor(() =>
      expect(createSetupMock).toHaveBeenLastCalledWith(
        expect.objectContaining({
          mcpGatewayId: "g1",
          llmProxyId: "p1",
          skills: { skillIds: ["s1", "s2"], ttlDays: null },
        }),
      ),
    );
  });

  it("regenerates Desktop setup when the platform changes", async () => {
    const user = userEvent.setup();
    renderPanel({ client: findClient("claude-desktop") });
    await screen.findByText(COMMAND);
    // The section's own trigger; the Desktop note names it too.
    await user.click(
      screen.getByRole("button", { name: "Customize setup", expanded: false }),
    );
    await user.click(screen.getByRole("tab", { name: "Windows" }));
    await waitFor(() =>
      expect(createSetupMock).toHaveBeenLastCalledWith(
        expect.objectContaining({
          clientId: "claude-desktop",
          platform: "windows",
          proxyAuth: "provider-key",
        }),
      ),
    );
  });

  // Users don't choose how models authenticate: the client and the admin's
  // per-client key mapping decide it.
  it.each([
    {
      case: "an unmapped client keeps the user's own key",
      clientId: "claude-code",
      mapped: [],
      canAttribute: true,
      expected: { proxyAuth: "provider-key", provider: "anthropic" },
    },
    {
      case: "an admin-mapped client gets a virtual key",
      clientId: "claude-code",
      mapped: ["anthropic"],
      canAttribute: true,
      expected: { proxyAuth: "virtual-key", provider: "anthropic" },
    },
    {
      case: "an admin-mapped Desktop gets an API key instead of the subscription",
      clientId: "claude-desktop",
      mapped: ["anthropic"],
      canAttribute: true,
      expected: { proxyAuth: "virtual-key", provider: "anthropic" },
    },
    {
      case: "a user who cannot mint virtual keys keeps their own key",
      clientId: "claude-code",
      mapped: ["anthropic"],
      canAttribute: false,
      expected: { proxyAuth: "provider-key", provider: "anthropic" },
    },
    {
      case: "a mapping for another client does not apply",
      clientId: "claude-code",
      mapped: [],
      otherClientMapped: true,
      canAttribute: true,
      expected: { proxyAuth: "provider-key", provider: "anthropic" },
    },
  ] satisfies {
    case: string;
    clientId: string;
    mapped: SupportedProvider[];
    otherClientMapped?: boolean;
    canAttribute: boolean;
    expected: { proxyAuth: string; provider: string };
  }[])(
    "derives proxy auth: $case",
    async ({ clientId, mapped, otherClientMapped, canAttribute, expected }) => {
      mapClientProviderKeys({
        [clientId]: mapped,
        ...(otherClientMapped ? { codex: ["openai"] } : {}),
      });
      vi.mocked(useHasPermissions).mockImplementation(
        (permissions) =>
          ({
            data: "llmVirtualKey" in permissions ? canAttribute : true,
          }) as ReturnType<typeof useHasPermissions>,
      );
      renderPanel({ client: findClient(clientId) });

      await waitFor(() =>
        expect(createSetupMock).toHaveBeenLastCalledWith(
          expect.objectContaining({ clientId, llmProxyId: "p1", ...expected }),
        ),
      );
    },
  );

  it.each([false, true])(
    "keeps Desktop return guidance available with white-labeling=%s",
    async (whiteLabeling) => {
      const branding = vi
        .spyOn(appConfig.enterpriseFeatures, "fullWhiteLabeling", "get")
        .mockReturnValue(whiteLabeling);
      try {
        renderPanel({ client: findClient("claude-desktop") });
        await screen.findByText(COMMAND);
        // The way back is the note's last line.
        const docsLink = screen.queryByRole("link", {
          name: /How to return to standard Claude Desktop/,
        });
        const inlineInstructions = screen.queryByText(
          /choose Anthropic sign-in on Desktop/,
        );
        if (whiteLabeling) {
          expect(docsLink).not.toBeInTheDocument();
          expect(inlineInstructions).toBeVisible();
          expect(
            screen.getByRole("link", { name: /Claude's setup instructions/ }),
          ).toHaveAttribute(
            "href",
            "https://claude.com/docs/third-party/claude-desktop/installation#single-machine-setup",
          );
        } else {
          expect(docsLink).toBeVisible();
          expect(inlineInstructions).not.toBeInTheDocument();
        }
      } finally {
        branding.mockRestore();
      }
    },
  );

  it.each([
    { clientId: "claude-desktop", proxy: true, gateway: true },
    { clientId: "claude-desktop", proxy: false, gateway: true },
    { clientId: "claude-desktop", proxy: true, gateway: false },
    { clientId: "claude-desktop", proxy: false, gateway: false },
    { clientId: "claude-code", proxy: true, gateway: true },
  ])(
    "shows only applicable Desktop guidance for $clientId (proxy=$proxy, gateway=$gateway)",
    async ({ clientId, proxy, gateway }) => {
      renderPanel({
        client: findClient(clientId),
        llmProxyId: proxy ? "p1" : null,
        mcpGatewayId: gateway ? "g1" : null,
        mcpGateways: gateway
          ? [{ id: "g1", name: "My Gateway", agentType: "mcp_gateway" }]
          : [],
      });
      await screen.findByText(COMMAND);

      const notice = screen.queryByRole("note");
      if (clientId === "claude-desktop" && proxy) {
        // One run of text: the fact, how to keep sync, then Learn more, with
        // the way back under it.
        expect(notice).toHaveTextContent(
          /^New conversations stay on this computer\. They do not sync with Claude\.ai or your other devices\. To keep sync, clear Route model requests through the LLM Proxy in Customize setup\. Learn more\(opens in new tab\)How to return to standard Claude Desktop\(opens in new tab\)$/,
        );
        if (!notice) throw new Error("the history note is missing");
        expect(
          within(notice).getByRole("link", { name: /Learn more/ }),
        ).toHaveAttribute(
          "href",
          "https://claude.com/docs/third-party/claude-desktop/feature-matrix#key-differences-from-claude-enterprise",
        );
        expect(
          within(notice).getByRole("link", {
            name: /How to return to standard Claude Desktop/,
          }),
        ).toHaveAttribute(
          "href",
          expect.stringContaining(
            "integrations/ai-clients/claude-desktop#revert",
          ),
        );
        // The control's name opens Customize setup on the proxy's checkbox.
        await userEvent.click(
          within(notice).getByRole("button", { name: "Customize setup" }),
        );
        await waitFor(() =>
          expect(
            screen.getByRole("checkbox", {
              name: /Route model requests through the LLM Proxy/,
            }),
          ).toHaveFocus(),
        );
      } else {
        expect(notice).not.toBeInTheDocument();
      }

      const gatewayStep = screen.queryByRole("heading", {
        name: "Enable your gateway in Claude Desktop",
      });
      if (clientId === "claude-desktop" && gateway) {
        expect(gatewayStep).toBeVisible();
        expect(screen.getByText("+ → Connectors")).toBeVisible();
      } else {
        expect(gatewayStep).not.toBeInTheDocument();
      }
    },
  );

  it("keeps approval compact while customized choices reach the approved setup", async () => {
    const decisions: unknown[] = [];
    const server = setupServer(
      http.get("http://localhost:9000/api/client-connections/demo", () =>
        HttpResponse.json({
          clientId: "claude-code",
          platform: "macos",
          userCode: "ABCD-1234",
          expiresAt: "2099-01-01T00:00:00Z",
        }),
      ),
      http.post(
        "http://localhost:9000/api/client-connections/demo/decision",
        async ({ request }) => {
          decisions.push(await request.json());
          return HttpResponse.json({
            status: "approved",
            clientId: "claude-code",
            platform: "macos",
          });
        },
      ),
    );
    server.listen({ onUnhandledRequest: "error" });
    archestraApiClient.setConfig({ baseUrl: "http://localhost:9000" });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams("connectRequest=demo&platform=macos") as ReturnType<
        typeof useSearchParams
      >,
    );
    const user = userEvent.setup();
    // The setup hook reports an API failure as null after surfacing its error.
    createSetupMock.mockResolvedValueOnce(null);
    const view = render(
      <QueryClientProvider client={queryClient}>
        <ConnectCommandPanel {...renderPanelProps()} />
      </QueryClientProvider>,
    );
    try {
      await screen.findByText("ABCD-1234");
      await user.click(
        await screen.findByRole("button", { name: "Retry setup" }),
      );
      await waitFor(() =>
        expect(
          screen.queryByRole("button", { name: "Retry setup" }),
        ).toBeNull(),
      );
      expect(
        screen.queryByRole("heading", { name: "Connect Claude Code" }),
      ).toBeNull();
      expect(screen.queryByText("for tools")).toBeNull();
      expect(screen.queryByText(COMMAND)).toBeNull();
      expect(screen.queryByTestId("connect-regenerate-command")).toBeNull();
      expect(screen.queryByTestId("connect-change-skills")).toBeNull();
      expect(
        screen.queryByRole("heading", { name: "Finish the OAuth flow" }),
      ).toBeNull();
      // Setup options start collapsed: the defaults need no review.
      expect(screen.queryByRole("switch", { name: "Skills" })).toBeNull();
      await user.click(screen.getByRole("button", { name: /Setup options/ }));
      // The gateway is required, so Tools has no off switch.
      expect(screen.getByText("My Gateway")).toBeVisible();
      expect(screen.queryByRole("switch", { name: "Tools" })).toBeNull();
      await user.click(screen.getByRole("switch", { name: "Skills" }));
      await waitFor(() =>
        expect(createSetupMock).toHaveBeenLastCalledWith(
          expect.objectContaining({ mcpGatewayId: "g1", skills: undefined }),
        ),
      );
      await user.click(screen.getByRole("button", { name: /Setup options/ }));
      expect(screen.queryByRole("switch", { name: "Skills" })).toBeNull();
      await user.click(
        screen.getByRole("checkbox", {
          name: "This code matches the code in my terminal.",
        }),
      );
      await user.click(
        screen.getByRole("button", { name: "Approve connection" }),
      );
      await screen.findByRole("heading", {
        name: "Switch back to your terminal",
      });
      expect(decisions).toEqual([{ decision: "approve", setupId: "setup-1" }]);
      // A decided request has nothing left to customize.
      expect(
        screen.queryByRole("button", { name: /Setup options/ }),
      ).toBeNull();
    } finally {
      view.unmount();
      queryClient.clear();
      server.close();
      archestraApiClient.setConfig({ baseUrl: "" });
    }
  });

  it("lets approval re-enable omitted optional parts while keeping the gateway required", async () => {
    const server = setupServer(
      http.get("http://localhost:9000/api/client-connections/demo", () =>
        HttpResponse.json({
          clientId: "claude-code",
          platform: "macos",
          exclude: ["tools", "proxy", "skills", "plugins"],
          userCode: "ABCD-1234",
          expiresAt: "2099-01-01T00:00:00Z",
        }),
      ),
    );
    server.listen({ onUnhandledRequest: "error" });
    archestraApiClient.setConfig({ baseUrl: "http://localhost:9000" });
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams("connectRequest=demo&platform=macos") as ReturnType<
        typeof useSearchParams
      >,
    );
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const user = userEvent.setup();
    const view = render(
      <QueryClientProvider client={queryClient}>
        <ConnectCommandPanel {...renderPanelProps()} />
      </QueryClientProvider>,
    );
    try {
      // Exclusions open the setup options so the user sees what was left out.
      // A legacy tools exclusion cannot drop the required gateway.
      expect(await screen.findByText("My Gateway")).toBeVisible();
      expect(screen.queryByRole("switch", { name: "Tools" })).toBeNull();
      const optionalLabels = ["Model routing", "Skills", "Plugins"];
      await waitFor(() =>
        expect(createSetupMock).toHaveBeenLastCalledWith(
          expect.objectContaining({
            mcpGatewayId: "g1",
            llmProxyId: undefined,
            skills: undefined,
            pluginIds: [],
          }),
        ),
      );
      for (const name of optionalLabels) {
        const toggle = screen.getByRole("switch", { name });
        expect(toggle).not.toBeChecked();
        expect(toggle).toBeEnabled();
        await user.click(toggle);
      }
      await waitFor(() =>
        expect(createSetupMock).toHaveBeenLastCalledWith(
          expect.objectContaining({
            mcpGatewayId: "g1",
            llmProxyId: "p1",
            skills: { skillIds: ["s1", "s2"], ttlDays: null },
            pluginIds: ["b1"],
          }),
        ),
      );
      // A refetch must not reapply the initial opt-outs over the user's edits.
      await queryClient.invalidateQueries();
      for (const name of optionalLabels) {
        expect(screen.getByRole("switch", { name })).toBeChecked();
      }
      for (const name of optionalLabels) {
        await user.click(screen.getByRole("switch", { name }));
      }
      await waitFor(() =>
        expect(createSetupMock).toHaveBeenLastCalledWith(
          expect.objectContaining({
            mcpGatewayId: "g1",
            llmProxyId: undefined,
            skills: undefined,
            pluginIds: [],
          }),
        ),
      );
    } finally {
      view.unmount();
      queryClient.clear();
      server.close();
      archestraApiClient.setConfig({ baseUrl: "" });
    }
  });

  it("regenerates the setup as proxy and skills availability changes without losing the gateway", async () => {
    const props = renderPanelProps();
    const { rerender } = render(<ConnectCommandPanel {...props} />, {
      wrapper: queryWrapper(),
    });
    await screen.findByText(COMMAND);

    for (const [proxyEnabled, skillsEnabled] of [
      [false, true],
      [true, false],
      [false, false],
      [true, true],
    ]) {
      createSetupMock.mockClear();
      rerender(
        <ConnectCommandPanel
          {...props}
          llmProxyId={proxyEnabled ? "p1" : null}
          skillsEnabled={skillsEnabled}
        />,
      );

      await waitFor(() =>
        expect(createSetupMock).toHaveBeenLastCalledWith(
          expect.objectContaining({
            mcpGatewayId: "g1",
            llmProxyId: proxyEnabled ? "p1" : undefined,
            provider: proxyEnabled ? "anthropic" : undefined,
            skills: skillsEnabled
              ? { skillIds: ["s1", "s2"], ttlDays: null }
              : undefined,
          }),
        ),
      );
      expect(await screen.findByText(COMMAND)).toBeInTheDocument();
    }
  });

  it("generates MCP-only setup when a bookmarked provider needs credentials but the proxy is disabled", async () => {
    availableKeysMock.mockReturnValue({ data: [] });
    renderPanel({
      client: findClient("copilot-cli"),
      llmProxyId: null,
      urlProvider: "github-copilot",
      skillsEnabled: false,
    });

    expect(await screen.findByText(COMMAND)).toBeInTheDocument();
    expect(createSetupMock).toHaveBeenCalledWith(
      expect.objectContaining({
        mcpGatewayId: "g1",
        llmProxyId: undefined,
        provider: undefined,
        skills: undefined,
      }),
    );
    expect(screen.queryByText("Sign in with GitHub")).not.toBeInTheDocument();
  });

  it("generates the command automatically with everything included by default", async () => {
    renderPanel();

    await waitFor(() =>
      expect(createSetupMock).toHaveBeenCalledWith({
        clientId: "claude-code",
        platform: "macos", // jsdom has no Windows UA → bash default
        baseUrl: "http://localhost:9000/v1",
        mcpGatewayId: "g1",
        llmProxyId: "p1",
        provider: "anthropic", // first supported provider auto-selected
        proxyAuth: "provider-key",
        skills: { skillIds: ["s1", "s2"], ttlDays: null }, // skills ride along by default
        pluginIds: ["b1"],
      }),
    );
    expect(await screen.findByText(COMMAND)).toBeInTheDocument();

    // the summary reflects the defaults without any clicks
    expect(screen.getByText(/My Gateway/)).toBeInTheDocument();
    expect(screen.getByText(/LLM Proxy/)).toBeInTheDocument();
    expect(
      screen.getByText(
        (_, el) =>
          el?.tagName === "SPAN" && el.textContent === "2 shared skills",
      ),
    ).toBeInTheDocument();
    expect(screen.getByText("1 plugin")).toBeInTheDocument();
    expect(screen.getByText("OpenAPPA")).toBeInTheDocument();
    // single endpoint: not worth naming
    expect(
      screen.queryByText("http://localhost:9000/v1"),
    ).not.toBeInTheDocument();
  });

  it("prepares a row's setup for the computer that asked, keeping the default lists open", async () => {
    const onSetupState = vi.fn();
    const view = renderPanel({
      variant: "row",
      requestPlatform: "linux",
      onSetupState,
    });

    await waitFor(() =>
      expect(onSetupState).toHaveBeenLastCalledWith({
        setupId: "setup-1",
        problem: null,
        // What the approved page then lists for the app.
        gives: {
          gateway: { id: "g1", name: "My Gateway" },
          mcpServerName: "my_gateway",
          proxySelected: true,
          skillsSelected: true,
        },
      }),
    );
    expect(createSetupMock).toHaveBeenCalledTimes(1);
    expect(createSetupMock).toHaveBeenCalledWith(
      expect.objectContaining({
        clientId: "claude-code",
        platform: "linux",
        // Skills and plugins added later reach this app on its next update.
        skillsDefault: true,
        pluginsDefault: true,
      }),
    );
    // The approval around the row shows the decision; the row has no
    // command of its own.
    expect(screen.queryByText(COMMAND)).toBeNull();

    // A refused approval asks for the setup again.
    view.rerender(
      <ConnectCommandPanel
        {...renderPanelProps({
          variant: "row",
          requestPlatform: "linux",
          onSetupState,
          refreshToken: 1,
        })}
      />,
    );
    await waitFor(() => expect(createSetupMock).toHaveBeenCalledTimes(2));
  });

  it("omits skills from the setup when connecting skills is disabled", async () => {
    renderPanel({ skillsEnabled: false });

    await waitFor(() =>
      expect(createSetupMock).toHaveBeenCalledWith(
        expect.objectContaining({
          mcpGatewayId: "g1",
          provider: "anthropic",
        }),
      ),
    );
    expect(createSetupMock.mock.calls.at(-1)?.[0].skills).toBeUndefined();
    expect(
      screen.queryByTestId("connect-change-skills"),
    ).not.toBeInTheDocument();
  });

  it("keeps non-plugin setup functional without querying, reviewing, or sending plugins", async () => {
    renderPanel({ pluginsEnabled: false });

    await waitFor(() =>
      expect(createSetupMock).toHaveBeenCalledWith(
        expect.objectContaining({
          mcpGatewayId: "g1",
          provider: "anthropic",
        }),
      ),
    );
    expect(pluginsMock).toHaveBeenCalledWith(false);
    expect(createSetupMock.mock.calls.at(-1)?.[0].pluginIds).toBeUndefined();
    expect(
      screen.queryByTestId("connect-change-plugins"),
    ).not.toBeInTheDocument();
    expect(await screen.findByText(COMMAND)).toBeInTheDocument();
  });

  it("generates a plugin-only setup when no gateway, proxy, or skill exists", async () => {
    skillNamesMock.mockReturnValue(skillNames([]));
    renderPanel({
      mcpGateways: [],
      mcpGatewayId: null,
      llmProxyId: null,
    });

    await waitFor(() =>
      expect(createSetupMock).toHaveBeenCalledWith({
        clientId: "claude-code",
        platform: "macos",
        baseUrl: "http://localhost:9000/v1",
        mcpGatewayId: undefined,
        llmProxyId: undefined,
        provider: undefined,
        proxyAuth: undefined,
        model: undefined,
        skills: undefined,
        pluginIds: ["b1"],
      }),
    );
    expect(await screen.findByText(COMMAND)).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "1 plugin" }).closest("li"),
    ).toHaveTextContent("Install 1 plugin");
    expect(screen.getByTestId("connect-change-plugins")).toBeVisible();
  });

  it("installs a plugin the request names even when the default list leaves it out, and bundles none unasked", async () => {
    const plugin = (id: string) => ({
      id,
      pluginSlug: id,
      displayName: id,
      clientType: "claude-code",
      enabled: true,
      contentHash: `hash-${id}`,
      approvedContentHash: `hash-${id}`,
      supportedPlatforms: ["posix"],
    });
    skillNamesMock.mockReturnValue(skillNames([]));
    // The viewer's own and shared plugins, and one reached only through
    // admin access.
    pluginsMock.mockImplementation((enabled: boolean | undefined) => ({
      data: enabled ? [plugin("shared-plugin")] : undefined,
      isPending: false,
    }));
    everyUsablePluginMock.mockImplementation(
      (enabled: boolean | undefined) => ({
        data: enabled
          ? [plugin("shared-plugin"), plugin("unshared-plugin")]
          : undefined,
        isPending: false,
      }),
    );
    const noGateway = { mcpGateways: [], mcpGatewayId: null, llmProxyId: null };

    const unasked = renderPanel(noGateway);
    await waitFor(() =>
      expect(createSetupMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ pluginIds: ["shared-plugin"] }),
      ),
    );
    // Nothing was named, so every usable plugin was not asked for.
    expect(everyUsablePluginMock).not.toHaveBeenCalledWith(true);
    unasked.unmount();

    renderPanel({ ...noGateway, pluginSlugs: ["unshared-plugin"] });
    await waitFor(() =>
      expect(createSetupMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ pluginIds: ["unshared-plugin"] }),
      ),
    );
  });

  it("changes the exact plugin snapshot from the review row", async () => {
    const user = userEvent.setup();
    skillNamesMock.mockReturnValue(skillNames([]));
    pluginsMock.mockImplementation((enabled: boolean | undefined) => ({
      data: enabled
        ? [
            {
              id: "plugin-a",
              displayName: "Plugin A",
              clientType: "claude-code",
              enabled: true,
              contentHash: "hash-a",
              approvedContentHash: "hash-a",
              supportedPlatforms: ["posix"],
            },
            {
              id: "plugin-b",
              displayName: "Plugin B",
              clientType: "claude-code",
              enabled: true,
              contentHash: "hash-b",
              approvedContentHash: "hash-b",
              supportedPlatforms: ["posix"],
            },
          ]
        : undefined,
      isPending: false,
    }));
    renderPanel({
      mcpGateways: [],
      mcpGatewayId: null,
      llmProxyId: null,
    });

    await waitFor(() =>
      expect(createSetupMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ pluginIds: ["plugin-a", "plugin-b"] }),
      ),
    );
    await user.click(screen.getByTestId("connect-change-plugins"));
    await user.click(screen.getByRole("checkbox", { name: "Plugin B" }));

    await waitFor(() =>
      expect(createSetupMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ pluginIds: ["plugin-a"] }),
      ),
    );
    expect(screen.getByText("1 of 2 plugins")).toBeVisible();

    await user.click(
      screen.getByRole("checkbox", { name: "Install compatible plugins" }),
    );
    await waitFor(() =>
      expect(createSetupMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ pluginIds: ["plugin-a", "plugin-b"] }),
      ),
    );
    expect(screen.getByTestId("connect-command-status")).toHaveTextContent(
      "Setup command ready",
    );
  });

  it("preserves an explicit plugin selection when switching clients", async () => {
    const user = userEvent.setup();
    skillNamesMock.mockReturnValue(skillNames([]));
    pluginsMock.mockImplementation((enabled: boolean | undefined) => ({
      data: enabled
        ? [
            {
              id: "claude-a",
              displayName: "Claude A",
              clientType: "claude-code",
              enabled: true,
              contentHash: "hash-ca",
              approvedContentHash: "hash-ca",
              supportedPlatforms: ["posix", "windows"],
            },
            {
              id: "claude-b",
              displayName: "Claude B",
              clientType: "claude-code",
              enabled: true,
              contentHash: "hash-cb",
              approvedContentHash: "hash-cb",
              supportedPlatforms: ["posix", "windows"],
            },
            {
              id: "codex-a",
              displayName: "Codex A",
              clientType: "codex",
              enabled: true,
              contentHash: "hash-xa",
              approvedContentHash: "hash-xa",
              supportedPlatforms: ["posix", "windows"],
            },
          ]
        : undefined,
      isPending: false,
    }));
    const noOtherResources = {
      mcpGateways: [],
      mcpGatewayId: null,
      llmProxyId: null,
    };
    const { rerender } = renderPanel(noOtherResources);
    await screen.findByText(COMMAND);
    await user.click(screen.getByTestId("connect-change-plugins"));
    await user.click(screen.getByRole("checkbox", { name: "Claude A" }));
    await waitFor(() =>
      expect(createSetupMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ pluginIds: ["claude-b"] }),
      ),
    );

    rerender(
      <ConnectCommandPanel
        {...renderPanelProps({
          ...noOtherResources,
          client: findClient("codex"),
        })}
      />,
    );
    await waitFor(() =>
      expect(createSetupMock).toHaveBeenLastCalledWith(
        expect.objectContaining({
          clientId: "codex",
          pluginIds: ["codex-a"],
        }),
      ),
    );

    rerender(
      <ConnectCommandPanel
        {...renderPanelProps({ ...noOtherResources, client: claudeClient })}
      />,
    );
    await waitFor(() =>
      expect(createSetupMock).toHaveBeenLastCalledWith(
        expect.objectContaining({
          clientId: "claude-code",
          pluginIds: ["claude-b"],
        }),
      ),
    );
    expect(
      screen.getByRole("checkbox", { name: "Claude A" }),
    ).not.toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Claude B" })).toBeChecked();
  });

  it("retains plugins hidden by the current platform when editing a selection", async () => {
    const user = userEvent.setup();
    skillNamesMock.mockReturnValue(skillNames([]));
    pluginsMock.mockImplementation((enabled: boolean | undefined) => ({
      data: enabled
        ? [
            {
              id: "posix-only",
              displayName: "POSIX Plugin",
              clientType: "claude-code",
              enabled: true,
              contentHash: "hash-posix",
              approvedContentHash: "hash-posix",
              supportedPlatforms: ["posix"],
            },
            {
              id: "windows-only",
              displayName: "Windows Plugin",
              clientType: "claude-code",
              enabled: true,
              contentHash: "hash-windows",
              approvedContentHash: "hash-windows",
              supportedPlatforms: ["windows"],
            },
            {
              id: "cross-platform",
              displayName: "Cross-platform Plugin",
              clientType: "claude-code",
              enabled: true,
              contentHash: "hash-cross",
              approvedContentHash: "hash-cross",
              supportedPlatforms: ["posix", "windows"],
            },
          ]
        : undefined,
      isPending: false,
    }));
    const platformSpy = vi
      .spyOn(window.navigator, "platform", "get")
      .mockReturnValue("Win32");
    const originalScrollIntoView = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = vi.fn();
    try {
      renderPanel({
        mcpGateways: [],
        mcpGatewayId: null,
        llmProxyId: null,
      });
      await waitFor(() =>
        expect(createSetupMock).toHaveBeenLastCalledWith(
          expect.objectContaining({
            platform: "windows",
            pluginIds: ["cross-platform", "windows-only"],
          }),
        ),
      );
      await user.click(screen.getByTestId("connect-change-plugins"));
      await user.click(
        screen.getByRole("checkbox", { name: "Windows Plugin" }),
      );
      await waitFor(() =>
        expect(createSetupMock).toHaveBeenLastCalledWith(
          expect.objectContaining({ pluginIds: ["cross-platform"] }),
        ),
      );

      await user.click(screen.getByTestId("connect-change-platform"));
      expect(screen.getByTestId("connect-platform-select")).toBeInTheDocument();
      await user.click(screen.getByRole("tab", { name: /macOS \/ Linux/ }));

      await waitFor(() =>
        expect(createSetupMock).toHaveBeenLastCalledWith(
          expect.objectContaining({
            platform: "macos",
            pluginIds: ["cross-platform", "posix-only"],
          }),
        ),
      );
    } finally {
      platformSpy.mockRestore();
      if (originalScrollIntoView) {
        Element.prototype.scrollIntoView = originalScrollIntoView;
      } else {
        // jsdom does not define it; remove the local Radix compatibility shim.
        Reflect.deleteProperty(Element.prototype, "scrollIntoView");
      }
    }
  });

  it("waits for plugin permissions before generating the command", async () => {
    vi.mocked(useScopedCapabilities).mockReturnValue({
      data: undefined,
      isPending: true,
    } as unknown as ReturnType<typeof useScopedCapabilities>);
    const { rerender } = renderPanel();

    // The debounce runs at 0 ms here (see beforeEach), so a short wait is
    // already past the point where a premature generation would have fired.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(createSetupMock).not.toHaveBeenCalled();

    pluginGrants(["*"]);
    rerender(<ConnectCommandPanel {...renderPanelProps()} />);

    await waitFor(() =>
      expect(createSetupMock).toHaveBeenCalledWith(
        expect.objectContaining({ pluginIds: ["b1"] }),
      ),
    );
  });

  it("offers only the plugins the user may use", async () => {
    pluginsMock.mockImplementation((enabled: boolean | undefined) => ({
      data: enabled
        ? ["b1", "b2"].map((id) => ({
            id,
            displayName: `Plugin ${id}`,
            clientType: "claude-code",
            enabled: true,
            contentHash: "hash-1",
            approvedContentHash: "hash-1",
            supportedPlatforms: ["posix"],
          }))
        : undefined,
      isPending: false,
    }));
    // A read grant on b1 alone does not let the user install it.
    pluginGrants(["b2"], { readOnly: ["b1"] });
    renderPanel();

    await waitFor(() =>
      expect(createSetupMock).toHaveBeenCalledWith(
        expect.objectContaining({ pluginIds: ["b2"] }),
      ),
    );
  });

  it("leaves plugins out without a use grant on any of them", async () => {
    pluginGrants([], { readOnly: ["b1"] });
    renderPanel();

    await waitFor(() => expect(createSetupMock).toHaveBeenCalled());
    expect(pluginsMock).not.toHaveBeenCalledWith(true);
    expect(createSetupMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ pluginIds: [] }),
    );
  });

  it("generates plugin setup when config loading fails", async () => {
    vi.mocked(useConfig).mockReturnValue({
      data: undefined,
      isPending: false,
      isError: true,
    } as ReturnType<typeof useConfig>);
    renderPanel();

    await waitFor(() =>
      expect(createSetupMock).toHaveBeenCalledWith(
        expect.objectContaining({ pluginIds: ["b1"] }),
      ),
    );
    expect(await screen.findByText(COMMAND)).toBeInTheDocument();
  });

  it.each([
    ["codex", "Install 1 plugin", "After setup, open /hooks"],
    ["copilot-cli", "Install 1 plugin", null],
    ["cursor", "Install 1 plugin manually", null],
  ] as const)(
    "reviews %s plugin installation",
    async (clientId, summaryCopy, detailCopy) => {
      pluginsMock.mockImplementation((enabled: boolean | undefined) => ({
        data: enabled
          ? [
              {
                id: "plugin-for-client",
                displayName: `${clientId} plugin`,
                clientType: clientId,
                enabled: true,
                contentHash: "hash-client",
                approvedContentHash: "hash-client",
                supportedPlatforms: ["posix", "windows"],
              },
            ]
          : undefined,
        isPending: false,
      }));
      // Copilot CLI starts on GitHub Copilot, which needs an account first.
      renderPanel({ client: findClient(clientId), urlProvider: "openai" });

      await waitFor(() =>
        expect(createSetupMock).toHaveBeenLastCalledWith(
          expect.objectContaining({
            clientId,
            pluginIds: ["plugin-for-client"],
          }),
        ),
      );
      expect(
        screen.getByRole("link", { name: "1 plugin" }).closest("li"),
      ).toHaveTextContent(summaryCopy);
      if (detailCopy) {
        expect(
          screen.getByText(new RegExp(detailCopy, "i")),
        ).toBeInTheDocument();
      }
    },
  );

  it("shows the auto-detected platform in the review step", async () => {
    renderPanel();
    await screen.findByText(COMMAND);
    // jsdom reports no Windows UA, so detection falls back to the bash option.
    expect(screen.getByText(/Run on/)).toBeInTheDocument();
    expect(screen.getByText("macOS / Linux")).toBeInTheDocument();
    expect(screen.getByTestId("connect-change-platform")).toBeInTheDocument();
  });

  it("shows that Windows setup excludes plugins", async () => {
    const platformSpy = vi
      .spyOn(window.navigator, "platform", "get")
      .mockReturnValue("Win32");
    try {
      renderPanel();
      await waitFor(() =>
        expect(createSetupMock).toHaveBeenLastCalledWith(
          expect.objectContaining({
            platform: "windows",
            pluginIds: [],
          }),
        ),
      );
      expect(
        screen.getByText(/No compatible plugins for Windows/),
      ).toBeVisible();
      expect(
        screen.getByText(/Not compatible with Windows: OpenAPPA/),
      ).toBeVisible();
    } finally {
      platformSpy.mockRestore();
    }
  });

  it("installs plugins explicitly marked Windows-compatible", async () => {
    pluginsMock.mockImplementation((enabled: boolean | undefined) => ({
      data: enabled
        ? [
            {
              id: "windows-hook",
              displayName: "Superpowers",
              clientType: "claude-code",
              enabled: true,
              contentHash: "windows-hash",
              approvedContentHash: "windows-hash",
              supportedPlatforms: ["posix", "windows"],
            },
          ]
        : undefined,
      isPending: false,
    }));
    skillNamesMock.mockReturnValue(skillNames([]));
    const platformSpy = vi
      .spyOn(window.navigator, "platform", "get")
      .mockReturnValue("Win32");
    try {
      renderPanel({
        mcpGateways: [],
        mcpGatewayId: null,
        llmProxyId: null,
      });
      await waitFor(() =>
        expect(createSetupMock).toHaveBeenLastCalledWith(
          expect.objectContaining({
            platform: "windows",
            pluginIds: ["windows-hook"],
          }),
        ),
      );
      expect(screen.getByText("Superpowers")).toBeVisible();
      expect(
        screen.getByRole("link", { name: "1 plugin" }).closest("li"),
      ).toHaveTextContent("Install 1 plugin");
    } finally {
      platformSpy.mockRestore();
    }
  });

  it("shows a Finish the OAuth flow step for Claude Code when a gateway is connected", async () => {
    renderPanel();
    await screen.findByText(COMMAND);

    expect(
      screen.getByRole("heading", { name: "Finish the OAuth flow" }),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/Claude Code opens your browser/),
    ).toBeInTheDocument();
    // why: the gateway authorizes per user, so the script alone isn't enough
    expect(screen.getByText(/grants tool access per user/)).toBeInTheDocument();
    // copy-pasteable command plus the exact server name to pick from the list
    expect(screen.getByText("claude /mcp")).toBeInTheDocument();
    expect(screen.getByText("my_gateway")).toBeInTheDocument();
  });

  it("names the seeded personal gateway after the deployment, not 'my_gateway'", async () => {
    // "My Gateway" is the name every member's gateway is seeded with, so
    // my_gateway in the client's server list tells the user nothing about
    // which platform serves it.
    renderPanel({
      mcpGateways: [
        {
          id: "g1",
          name: "My Gateway",
          agentType: "mcp_gateway",
          isPersonalGateway: true,
        },
      ],
    });
    await screen.findByText(COMMAND);

    expect(screen.getByText("archestra")).toBeInTheDocument();
    expect(screen.queryByText("my_gateway")).not.toBeInTheDocument();
  });

  it("names the seeded personal gateway after a white-label app name", async () => {
    vi.mocked(useAppName).mockReturnValue("Acme AI");
    renderPanel({
      mcpGateways: [
        {
          id: "g1",
          name: "My Gateway",
          agentType: "mcp_gateway",
          isPersonalGateway: true,
        },
      ],
    });
    await screen.findByText(COMMAND);

    expect(screen.getByText("acme_ai")).toBeInTheDocument();
  });

  it("omits the OAuth step when only a proxy (no gateway) is connected", async () => {
    renderPanel({ mcpGateways: [], mcpGatewayId: null });
    await screen.findByText(COMMAND);

    expect(
      screen.queryByRole("heading", { name: "Finish the OAuth flow" }),
    ).not.toBeInTheDocument();
  });

  it("regenerates without skills after opting out in Options", async () => {
    const user = userEvent.setup();
    renderPanel();
    await screen.findByText(COMMAND);

    await user.click(screen.getByTestId("connect-change-skills"));
    expect(
      screen.getByText(/Everything shared with you is installed/),
    ).toBeVisible();
    expect(
      screen.queryByText(/Only skills in the LLM Proxy's environment/),
    ).not.toBeInTheDocument();
    await user.click(screen.getByLabelText("Install shared skills"));

    await waitFor(() =>
      expect(createSetupMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ skills: undefined }),
      ),
    );
    expect(screen.getByText("Shared skills not installed")).toBeInTheDocument();
  });

  it("keeps the skills opt-out sticky when the skill list later grows", async () => {
    // The skills query refetches (refocus / cache invalidation). A new skill
    // appearing must not silently re-enable the plugin after an explicit
    // opt-out — the command stays skills-free.
    const user = userEvent.setup();
    const { rerender } = renderPanel();
    await screen.findByText(COMMAND);

    await user.click(screen.getByTestId("connect-change-skills"));
    await user.click(screen.getByLabelText("Install shared skills"));
    await waitFor(() =>
      expect(createSetupMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ skills: undefined }),
      ),
    );

    // a refetch surfaces a brand-new skill the admin never saw
    skillNamesMock.mockReturnValue(
      skillNames([
        { id: "s1", name: "warehouse-postgres" },
        { id: "s2", name: "billing-pipeline" },
        { id: "s3", name: "freshly-added" },
      ]),
    );
    rerender(<ConnectCommandPanel {...renderPanelProps()} />);

    // still opted out — no skills ride along
    await waitFor(() => expect(createSetupMock).toHaveBeenCalled());
    expect(createSetupMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ skills: undefined }),
    );
    expect(screen.getByText("Shared skills not installed")).toBeInTheDocument();
  });

  it("names the skills it installs, and turning them off regenerates without them", async () => {
    const user = userEvent.setup();
    renderPanel();
    await screen.findByText(COMMAND);

    // the review line lists exactly what rides along
    expect(
      screen.getByText(/warehouse-postgres, billing-pipeline/),
    ).toBeInTheDocument();

    // Skills are all-or-nothing here: the command registers the shared
    // marketplace URL, which always serves everything the caller may read, so
    // there is deliberately no per-skill choice to offer.
    await user.click(screen.getByTestId("connect-change-skills"));
    await user.click(
      screen.getByRole("checkbox", { name: /install shared skills/i }),
    );

    await waitFor(() =>
      expect(createSetupMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ skills: undefined }),
      ),
    );
    expect(screen.getByText(/Shared skills not installed/)).toBeInTheDocument();
  });

  it("truncates the skill names line past six skills", async () => {
    skillNamesMock.mockReturnValue(
      skillNames(
        Array.from({ length: 8 }, (_, i) => ({
          id: `s${i}`,
          name: `skill-${i}`,
        })),
      ),
    );
    renderPanel();
    await screen.findByText(COMMAND);

    // first six named, remainder summarized
    expect(
      screen.getByText(
        /skill-0, skill-1, skill-2, skill-3, skill-4, skill-5 and 2 more/,
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        (_, el) =>
          el?.tagName === "SPAN" && el.textContent === "8 shared skills",
      ),
    ).toBeInTheDocument();
  });

  it("lists the MCP servers behind the selected gateway", async () => {
    renderPanel();
    await screen.findByText(COMMAND);

    expect(screen.getByTestId("gateway-servers-summary")).toHaveAttribute(
      "data-gateway-id",
      "g1",
    );
  });

  it("offers provider selection inside the proxy editor", async () => {
    const onProviderSelect = vi.fn();
    renderPanel({ onProviderSelect });
    await screen.findByText(COMMAND);

    const user = userEvent.setup();
    expect(screen.queryByRole("combobox", { name: "Provider" })).toBeNull();
    await user.click(screen.getByTestId("connect-change-proxy"));
    fireEvent.keyDown(screen.getByRole("combobox", { name: "Provider" }), {
      key: "ArrowDown",
    });
    expect(screen.getByRole("option", { name: "Anthropic" })).toBeVisible();
    await user.click(screen.getByRole("option", { name: "AWS Bedrock" }));
    expect(onProviderSelect).toHaveBeenCalledWith("bedrock");
  });

  it("opens an inline add-provider-key dialog from the proxy editor when no provider can mint a virtual key", async () => {
    // An admin mapped a key for Claude Code, but the user can resolve none, and
    // may create one (hasPermissionsMock defaults to true for
    // llmProviderApiKey:create).
    mapClientProviderKeys({ "claude-code": ["anthropic"] });
    availableKeysMock.mockReturnValue({ data: [] });
    const user = userEvent.setup();
    renderPanel();

    await user.click(screen.getByTestId("connect-change-proxy"));
    await user.click(screen.getByTestId("connect-auth-add-provider-key"));

    expect(screen.getByTestId("add-provider-key-dialog")).toBeInTheDocument();
  });

  it("routes Cursor's models through the Unified Model API with one virtual key", async () => {
    availableKeysMock.mockReturnValue({
      data: [
        { provider: "anthropic", isPrimary: true },
        { provider: "openai", isPrimary: true },
      ],
    });
    renderPanel({ client: findClient("cursor") });
    await screen.findByText(COMMAND);

    expect(createSetupMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        clientId: "cursor",
        proxyAuth: "primary-providers",
        provider: undefined,
      }),
    );
    expect(
      screen.getByTestId("connect-change-proxy").closest("li"),
    ).toHaveTextContent(
      "Route Cursor's models (2 providers) through the Unified Model API using a virtual key",
    );
  });

  it("still connects Cursor's tools when no key can route its models", async () => {
    // The default keys are not primary, and no admin mapped any for Cursor.
    renderPanel({ client: findClient("cursor") });
    await screen.findByText(COMMAND);

    expect(createSetupMock).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ proxyAuth: expect.anything() }),
    );
    expect(
      screen.getByTestId("connect-change-proxy").closest("li"),
    ).toHaveTextContent("Cursor keeps its own models");
  });

  it("connects without model routing when an admin-mapped provider has no usable key", async () => {
    // An admin maps keys for Claude Code, so it needs a virtual key, but the
    // user can resolve no key to mint one from.
    mapClientProviderKeys({ "claude-code": ["anthropic", "bedrock"] });
    availableKeysMock.mockReturnValue({ data: [] });
    renderPanel();

    // Tools still connect: the setup goes ahead without the proxy...
    await screen.findByText(COMMAND);
    expect(createSetupMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        mcpGatewayId: "g1",
        llmProxyId: undefined,
        provider: undefined,
        proxyAuth: undefined,
      }),
    );
    expect(
      screen.getByRole("heading", { name: "Finish the OAuth flow" }),
    ).toBeInTheDocument();
    // ...and a notice explains why, with a way to add a key. Two supported
    // providers (Anthropic, Bedrock) → the CTA stays generic.
    expect(
      screen.getByText(/Setup connects without model routing until you add/),
    ).toBeVisible();
    expect(
      screen.getByTestId("connect-gate-add-provider-key"),
    ).toHaveTextContent("Add a provider key");
  });

  it.each([
    {
      case: "no usable primary key",
      keys: [
        { provider: "openai", isPrimary: true, requiresReauthentication: true },
        { provider: "anthropic", isPrimary: false },
      ],
      canAttribute: true,
    },
    {
      case: "no permission to mint virtual keys",
      keys: [{ provider: "anthropic", isPrimary: true }],
      canAttribute: false,
    },
  ])(
    "still connects OpenCode's tools without model routing with $case",
    async ({ keys, canAttribute }) => {
      availableKeysMock.mockReturnValue({ data: keys });
      vi.mocked(useHasPermissions).mockImplementation(
        (permissions) =>
          ({
            data: "llmVirtualKey" in permissions ? canAttribute : true,
          }) as ReturnType<typeof useHasPermissions>,
      );
      renderPanel({ client: findClient("opencode") });

      await screen.findByText(COMMAND);
      expect(createSetupMock).toHaveBeenLastCalledWith(
        expect.objectContaining({
          clientId: "opencode",
          mcpGatewayId: "g1",
          llmProxyId: undefined,
          proxyAuth: undefined,
        }),
      );
      expect(
        screen.getByText(/OpenCode.* connects without model routing/),
      ).toBeVisible();
    },
  );

  it("opens the add-provider-key dialog from the step-3 gate", async () => {
    mapClientProviderKeys({ "claude-code": ["anthropic"] });
    availableKeysMock.mockReturnValue({ data: [] });
    const user = userEvent.setup();
    renderPanel();

    await user.click(
      await screen.findByTestId("connect-gate-add-provider-key"),
    );

    expect(screen.getByTestId("add-provider-key-dialog")).toBeInTheDocument();
  });

  it("brands the step-3 gate CTA to the sole provider (Codex → OpenAI)", async () => {
    mapClientProviderKeys({ codex: ["openai"] });
    availableKeysMock.mockReturnValue({ data: [] });
    renderPanel({ client: findClient("codex") });

    const gateButton = await screen.findByTestId(
      "connect-gate-add-provider-key",
    );
    // OpenAI-branded, not a generic "provider key".
    expect(gateButton).toHaveTextContent("Add an OpenAI key");
    expect(within(gateButton).getByTestId("provider-icon")).toHaveAttribute(
      "data-provider",
      "openai",
    );
  });

  it("skips skills entirely for callers who cannot read them", async () => {
    vi.mocked(useHasPermissions).mockReturnValue({
      data: false,
    } as ReturnType<typeof useHasPermissions>);
    renderPanel();

    await waitFor(() =>
      expect(createSetupMock).toHaveBeenCalledWith(
        expect.objectContaining({ skills: undefined }),
      ),
    );
    // the skill list isn't even fetched for callers who can't install skills,
    // and the wizard grows no extra step: the script is the whole flow
    expect(skillNamesMock).toHaveBeenLastCalledWith({ enabled: false });
    expect(
      screen.queryByTestId("skills-marketplace-step"),
    ).not.toBeInTheDocument();
  });

  it("still offers the marketplace step when there is nothing to put in a command", async () => {
    vi.mocked(useHasPermissions).mockReturnValue({
      data: false,
    } as ReturnType<typeof useHasPermissions>);
    pluginGrants([]);
    renderPanel({
      mcpGateways: null,
      mcpGatewayId: null,
      llmProxyId: null,
    });

    expect(
      await screen.findByTestId("skills-marketplace-step"),
    ).toBeInTheDocument();
    expect(createSetupMock).not.toHaveBeenCalled();
  });

  it("drops the marketplace step when the script already installs the skills", async () => {
    renderPanel();

    await waitFor(() =>
      expect(createSetupMock).toHaveBeenCalledWith(
        expect.objectContaining({ skills: expect.anything() }),
      ),
    );
    expect(
      screen.queryByTestId("skills-marketplace-step"),
    ).not.toBeInTheDocument();
  });

  describe("script client model choice", () => {
    it("Grok starts with native subscription without an org key/catalog, preserves overrides, and rejects an explicitly cleared model", async () => {
      availableKeysMock.mockReturnValue({ data: [] });
      modelsByProviderMock.mockReturnValue({});
      const user = userEvent.setup();
      renderPanel({ client: findClient("grok-build") });
      await waitFor(() =>
        expect(createSetupMock).toHaveBeenLastCalledWith(
          expect.objectContaining({
            provider: "xai",
            proxyAuth: "native-session",
            model: undefined,
          }),
        ),
      );
      await user.click(screen.getByTestId("connect-change-model"));
      expect(
        screen.queryByRole("textbox", { name: "Custom model ID" }),
      ).not.toBeInTheDocument();
      expect(screen.getByRole("combobox", { name: "Model" })).toHaveTextContent(
        "Automatic — current subscription default",
      );
      fireEvent.keyDown(screen.getByRole("combobox", { name: "Model" }), {
        key: "ArrowDown",
      });
      await user.click(screen.getByRole("option", { name: "Custom model…" }));
      fireEvent.change(screen.getByPlaceholderText("Model id"), {
        target: { value: "caller-served-model" },
      });
      await waitFor(() =>
        expect(createSetupMock).toHaveBeenLastCalledWith(
          expect.objectContaining({
            provider: "xai",
            proxyAuth: "native-session",
            model: "caller-served-model",
          }),
        ),
      );
      createSetupMock.mockClear();
      fireEvent.change(screen.getByPlaceholderText("Model id"), {
        target: { value: "   " },
      });
      expect(screen.getByPlaceholderText("Model id")).toHaveValue("   ");
      expect(screen.getByRole("alert")).toHaveTextContent(
        "Enter a model ID served by the selected provider",
      );
      expect(createSetupMock).not.toHaveBeenCalled();
      fireEvent.change(screen.getByPlaceholderText("Model id"), {
        target: { value: "" },
      });
      expect(screen.getByPlaceholderText("Model id")).toHaveValue("");
      expect(createSetupMock).not.toHaveBeenCalled();
      fireEvent.change(screen.getByPlaceholderText("Model id"), {
        target: { value: "caller-served-model" },
      });
      await waitFor(() =>
        expect(createSetupMock).toHaveBeenLastCalledWith(
          expect.objectContaining({ model: "caller-served-model" }),
        ),
      );
      fireEvent.keyDown(screen.getByRole("combobox", { name: "Model" }), {
        key: "ArrowDown",
      });
      await user.click(
        screen.getByRole("option", {
          name: "Automatic — current subscription default",
        }),
      );
      expect(
        screen.queryByRole("textbox", { name: "Custom model ID" }),
      ).not.toBeInTheDocument();
      await waitFor(() =>
        expect(createSetupMock).toHaveBeenLastCalledWith(
          expect.objectContaining({ model: undefined }),
        ),
      );
    });

    it("Grok offers actual catalog options and retains a deliberate custom value across same-provider credential modes", async () => {
      availableKeysMock.mockReturnValue({
        data: [{ id: "xai-key", provider: "xai" }],
      });
      modelsByProviderMock.mockReturnValue({
        xai: [{ id: "grok-4.3" }, { id: "catalog-deployment-model" }],
      });
      const user = userEvent.setup();
      renderPanel({ client: findClient("grok-build") });
      await waitFor(() =>
        expect(createSetupMock).toHaveBeenLastCalledWith(
          expect.objectContaining({ model: undefined }),
        ),
      );
      await user.click(screen.getByTestId("connect-change-model"));
      fireEvent.keyDown(screen.getByRole("combobox", { name: "Model" }), {
        key: "ArrowDown",
      });
      await user.click(
        screen.getByRole("option", {
          name: "catalog-deployment-model",
        }),
      );
      await waitFor(() =>
        expect(createSetupMock).toHaveBeenLastCalledWith(
          expect.objectContaining({ model: "catalog-deployment-model" }),
        ),
      );
      expect(
        screen.queryByRole("textbox", { name: "Custom model ID" }),
      ).not.toBeInTheDocument();
      fireEvent.keyDown(screen.getByRole("combobox", { name: "Model" }), {
        key: "ArrowDown",
      });
      await user.click(screen.getByRole("option", { name: "Custom model…" }));
      fireEvent.change(
        screen.getByRole("textbox", { name: "Custom model ID" }),
        { target: { value: "private-deployment-model" } },
      );
      await waitFor(() =>
        expect(createSetupMock).toHaveBeenLastCalledWith(
          expect.objectContaining({ model: "private-deployment-model" }),
        ),
      );
      await user.click(screen.getByTestId("connect-change-proxy"));
      fireEvent.keyDown(
        screen.getByRole("combobox", { name: "Grok credentials" }),
        { key: "ArrowDown" },
      );
      await user.click(
        screen.getByRole("option", { name: "A personal virtual key" }),
      );
      await waitFor(() =>
        expect(createSetupMock).toHaveBeenLastCalledWith(
          expect.objectContaining({
            proxyAuth: "virtual-key",
            model: "private-deployment-model",
          }),
        ),
      );
    });

    it("Grok resets the model only when switching providers and uses MCP-only setup with proxy off", async () => {
      availableKeysMock.mockReturnValue({ data: [] });
      modelsByProviderMock.mockReturnValue({});
      const user = userEvent.setup();
      const client = findClient("grok-build");
      const { rerender } = renderPanel({ client });
      await waitFor(() =>
        expect(createSetupMock).toHaveBeenLastCalledWith(
          expect.objectContaining({ provider: "xai", model: undefined }),
        ),
      );
      await user.click(screen.getByTestId("connect-change-proxy"));
      fireEvent.keyDown(
        screen.getByRole("combobox", { name: "Grok credentials" }),
        { key: "ArrowDown" },
      );
      await user.click(
        screen.getByRole("option", { name: "Your own API key (passthrough)" }),
      );
      rerender(
        <ConnectCommandPanel
          {...renderPanelProps({ client, urlProvider: "openai" })}
        />,
      );
      await waitFor(() =>
        expect(createSetupMock).toHaveBeenLastCalledWith(
          expect.objectContaining({
            provider: "openai",
            proxyAuth: "provider-key",
            model: expect.any(String),
          }),
        ),
      );
      expect(createSetupMock.mock.lastCall?.[0].model).not.toBe("grok-4.3");
      fireEvent.keyDown(
        screen.getByRole("combobox", { name: "Grok credentials" }),
        { key: "ArrowDown" },
      );
      expect(
        screen.getByRole("option", { name: "A personal virtual key" }),
      ).toHaveAttribute("aria-disabled", "true");
      await user.keyboard("{Escape}");
      rerender(
        <ConnectCommandPanel
          {...renderPanelProps({
            client,
            urlProvider: "openai",
            llmProxyId: null,
          })}
        />,
      );
      await waitFor(() =>
        expect(createSetupMock).toHaveBeenLastCalledWith(
          expect.objectContaining({
            mcpGatewayId: "g1",
            llmProxyId: undefined,
            model: undefined,
          }),
        ),
      );
    });

    it("Grok exposes API passthrough and native skills without plugins, then switches to an available virtual-key provider", async () => {
      availableKeysMock.mockReturnValue({
        data: [{ id: "xai-key", provider: "xai" }],
      });
      modelsByProviderMock.mockReturnValue({
        xai: [{ id: "grok-test-model" }],
      });
      const user = userEvent.setup();
      renderPanel({ client: findClient("grok-build") });
      await waitFor(() =>
        expect(createSetupMock).toHaveBeenLastCalledWith(
          expect.objectContaining({
            provider: "xai",
            proxyAuth: "native-session",
            model: undefined,
            skills: expect.anything(),
            pluginIds: [],
          }),
        ),
      );
      await user.click(screen.getByTestId("connect-change-proxy"));
      fireEvent.keyDown(
        screen.getByRole("combobox", { name: "Grok credentials" }),
        { key: "ArrowDown" },
      );
      await user.click(
        screen.getByRole("option", { name: "Your own API key (passthrough)" }),
      );
      await waitFor(() =>
        expect(createSetupMock).toHaveBeenLastCalledWith(
          expect.objectContaining({
            proxyAuth: "provider-key",
            provider: "xai",
          }),
        ),
      );
      expect(screen.getByText(/XAI_API_KEY/)).toBeVisible();
      fireEvent.keyDown(
        screen.getByRole("combobox", { name: "Grok credentials" }),
        { key: "ArrowDown" },
      );
      await user.click(
        screen.getByRole("option", { name: "A personal virtual key" }),
      );
      await waitFor(() =>
        expect(createSetupMock).toHaveBeenLastCalledWith(
          expect.objectContaining({
            provider: "xai",
            proxyAuth: "virtual-key",
          }),
        ),
      );
    });

    it("Grok omits native SuperGrok login and defaults to API-key passthrough when SuperGrok is turned off", async () => {
      vi.mocked(useOrganization).mockReturnValue({
        data: {
          modelProviderOverrides: {
            xai: { plans: { personal: { hidden: true } } },
          },
        },
      } as unknown as ReturnType<typeof useOrganization>);
      availableKeysMock.mockReturnValue({
        data: [{ id: "xai-key", provider: "xai" }],
      });
      modelsByProviderMock.mockReturnValue({
        xai: [{ id: "grok-test-model" }],
      });
      const user = userEvent.setup();
      renderPanel({ client: findClient("grok-build") });
      await waitFor(() =>
        expect(createSetupMock).toHaveBeenLastCalledWith(
          expect.objectContaining({
            provider: "xai",
            proxyAuth: "provider-key",
          }),
        ),
      );
      await user.click(screen.getByTestId("connect-change-proxy"));
      expect(screen.getByText(/XAI_API_KEY/)).toBeVisible();
      expect(screen.queryByText(/Choose native login instead/)).toBeNull();
      fireEvent.keyDown(
        screen.getByRole("combobox", { name: "Grok credentials" }),
        { key: "ArrowDown" },
      );
      expect(
        screen.queryByRole("option", { name: /native login/i }),
      ).not.toBeInTheDocument();
      expect(
        screen.getByRole("option", { name: "Your own API key (passthrough)" }),
      ).toBeInTheDocument();
    });

    it("Grok uses the admin-renamed SuperGrok label in native-session copy", async () => {
      vi.mocked(useOrganization).mockReturnValue({
        data: {
          modelProviderOverrides: {
            xai: { plans: { personal: { displayName: "Company Grok" } } },
          },
        },
      } as unknown as ReturnType<typeof useOrganization>);
      availableKeysMock.mockReturnValue({ data: [] });
      modelsByProviderMock.mockReturnValue({});
      const user = userEvent.setup();
      renderPanel({ client: findClient("grok-build") });
      await waitFor(() =>
        expect(createSetupMock).toHaveBeenLastCalledWith(
          expect.objectContaining({
            provider: "xai",
            proxyAuth: "native-session",
          }),
        ),
      );
      await user.click(screen.getByTestId("connect-change-proxy"));
      expect(
        screen.getByText(/Reuses your native Company Grok login/),
      ).toBeVisible();
    });

    it("Claude Desktop omits Claude subscription passthrough when Claude Code is turned off, while keeping admin-mapped virtual keys", async () => {
      vi.mocked(useOrganization).mockReturnValue({
        data: {
          modelProviderOverrides: {
            anthropic: { plans: { personal: { hidden: true } } },
          },
        },
      } as unknown as ReturnType<typeof useOrganization>);
      availableKeysMock.mockReturnValue({ data: [] });
      renderPanel({ client: findClient("claude-desktop") });
      await waitFor(() => expect(createSetupMock).toHaveBeenCalled());
      expect(createSetupMock).toHaveBeenLastCalledWith(
        expect.not.objectContaining({ provider: "anthropic" }),
      );
      expect(
        screen.getByText(/Claude Code is turned off for this organization/),
      ).toBeVisible();

      createSetupMock.mockClear();
      vi.mocked(useOrganization).mockReturnValue({
        data: {
          modelProviderOverrides: {
            anthropic: { plans: { personal: { hidden: true } } },
          },
          connectionClientProviderKeys: {
            "claude-desktop": [
              { provider: "anthropic", providerApiKeyId: "anthropic-org-key" },
            ],
          },
        },
      } as unknown as ReturnType<typeof useOrganization>);
      availableKeysMock.mockReturnValue({
        data: [
          { id: "anthropic-org-key", provider: "anthropic", plan: "apiKey" },
        ],
      });
      renderPanel({ client: findClient("claude-desktop") });
      await waitFor(() =>
        expect(createSetupMock).toHaveBeenLastCalledWith(
          expect.objectContaining({
            provider: "anthropic",
            proxyAuth: "virtual-key",
          }),
        ),
      );
    });

    it.each(["pi", "copilot-cli"])(
      "defaults %s to available GPT-6.1 and preserves an explicit older choice",
      async (clientId) => {
        modelsByProviderMock.mockReturnValue({
          openai: [
            { id: "gpt-5.5" },
            { id: "openai:gpt-6-sol" },
            { id: "openai:gpt-6.1-sol" },
          ],
        });
        if (clientId === "pi")
          availableKeysMock.mockReturnValue({
            data: [
              { id: "primary-openai", provider: "openai", isPrimary: true },
            ],
          });
        const user = userEvent.setup();
        renderPanel({ client: findClient(clientId), urlProvider: "openai" });
        await waitFor(() =>
          expect(createSetupMock).toHaveBeenLastCalledWith(
            expect.objectContaining({ model: "openai:gpt-6.1-sol" }),
          ),
        );
        await user.click(screen.getByTestId("connect-change-model"));
        await user.click(screen.getByRole("combobox", { name: "Model" }));
        await user.click(screen.getByRole("option", { name: "gpt-5.5" }));
        await waitFor(() =>
          expect(createSetupMock).toHaveBeenLastCalledWith(
            expect.objectContaining({ model: "gpt-5.5" }),
          ),
        );
      },
    );

    it("waits for the bound catalog and rejects an unavailable explicit model", async () => {
      modelsByProviderMock.mockReturnValue({});
      availableKeysMock.mockReturnValue({
        data: [{ id: "primary-openai", provider: "openai", isPrimary: true }],
      });
      const user = userEvent.setup();
      renderPanel({ client: findClient("pi") });
      expect(screen.getByTestId("connect-command-status")).toBeInTheDocument();
      expect(createSetupMock).not.toHaveBeenCalled();
      await user.click(screen.getByTestId("connect-change-model"));
      fireEvent.change(screen.getByPlaceholderText("Model id"), {
        target: { value: "explicit-model" },
      });
      expect(createSetupMock).not.toHaveBeenCalled();
      expect(
        screen.getAllByText(/Choose a model served by your provider/)[0],
      ).toBeVisible();
    });

    it("selects only models of Pi's mapped key rather than another visible key", async () => {
      mapClientProviderKeys({ pi: ["openai"] });
      availableKeysMock.mockReturnValue({
        data: [
          { id: "other-key", provider: "openai", isPrimary: true },
          { id: "openai-org-key", provider: "openai", isPrimary: false },
        ],
      });
      modelsByProviderMock.mockImplementation(
        (params: { apiKeyId?: string }) => ({
          openai:
            params.apiKeyId === "openai-org-key"
              ? [{ id: "gpt-4o" }]
              : [{ id: "gpt-6.1-sol" }],
        }),
      );
      renderPanel({ client: findClient("pi") });
      await waitFor(() =>
        expect(createSetupMock).toHaveBeenLastCalledWith(
          expect.objectContaining({ provider: "openai", model: "gpt-4o" }),
        ),
      );
      expect(screen.queryByText("gpt-6.1-sol")).not.toBeInTheDocument();
    });

    it("surfaces the model in the review step and sends it with the setup", async () => {
      modelsByProviderMock.mockReturnValue({
        openai: [{ id: "gpt-5.5" }, { id: "gpt-6.1-sol" }],
      });
      renderPanel({ client: findClient("copilot-cli"), urlProvider: "openai" });

      // the chosen provider's default model is preselected
      expect(await screen.findByText("gpt-6.1-sol")).toBeInTheDocument();
      expect(screen.getByTestId("connect-change-model")).toBeInTheDocument();
      await waitFor(() =>
        expect(createSetupMock).toHaveBeenCalledWith(
          expect.objectContaining({
            clientId: "copilot-cli",
            model: "gpt-6.1-sol",
          }),
        ),
      );
    });

    it("regenerates the command with an edited model", async () => {
      const user = userEvent.setup();
      renderPanel({ client: findClient("copilot-cli"), urlProvider: "openai" });
      await screen.findByText(COMMAND);

      await user.click(screen.getByTestId("connect-change-model"));
      const input = screen.getByPlaceholderText("Model id");
      fireEvent.change(input, { target: { value: "o4-mini" } });

      await waitFor(() =>
        expect(createSetupMock).toHaveBeenLastCalledWith(
          expect.objectContaining({ model: "o4-mini" }),
        ),
      );
    });

    it("routes OpenCode through one virtual key for its primary providers, ignoring a bookmarked provider", async () => {
      availableKeysMock.mockReturnValue({
        data: [
          { provider: "anthropic", isPrimary: true },
          { provider: "bedrock", isPrimary: false },
        ],
      });
      renderPanel({ client: findClient("opencode"), urlProvider: "bedrock" });

      await waitFor(() =>
        expect(createSetupMock).toHaveBeenLastCalledWith(
          expect.objectContaining({
            clientId: "opencode",
            llmProxyId: "p1",
            proxyAuth: "primary-providers",
            provider: undefined,
          }),
        ),
      );
      expect(
        screen.queryByRole("combobox", { name: "Provider" }),
      ).not.toBeInTheDocument();
    });

    it("backs OpenCode's virtual key only with usable primary credentials", async () => {
      availableKeysMock.mockReturnValue({
        data: [
          { provider: "anthropic", isPrimary: true },
          {
            provider: "openai",
            isPrimary: true,
            requiresReauthentication: true,
          },
          { provider: "vllm", isPrimary: true, baseUrl: "  " },
          // Its proxy adapter rejects tool calls, which OpenCode always sends.
          { provider: "microsoft-365-copilot", isPrimary: true },
        ],
      });
      renderPanel({ client: findClient("opencode") });
      await screen.findByText(COMMAND);

      expect(
        screen.getByTestId("connect-change-proxy").closest("li"),
      ).toHaveTextContent(
        "Route all primary model providers (1) through the LLM Proxy using a virtual key",
      );
    });

    it("filters synced models and regenerates setup with the keyboard selection", async () => {
      modelsByProviderMock.mockReturnValue({
        openai: [
          ...Array.from({ length: 100 }, (_, index) => ({
            id: `synced-model-${index}`,
          })),
          { id: "o4-mini" },
        ],
      });
      const user = userEvent.setup();
      renderPanel({ client: findClient("copilot-cli"), urlProvider: "openai" });
      await screen.findByText(COMMAND);

      await user.click(screen.getByTestId("connect-change-model"));
      const picker = screen.getByRole("combobox", { name: "Model" });
      await user.click(picker);
      // Never inject an unavailable default into the synced catalog.
      expect(
        screen.queryByRole("option", { name: "gpt-5.5" }),
      ).not.toBeInTheDocument();
      expect(
        screen.getByRole("option", { name: "synced-model-0" }),
      ).toBeVisible();
      const search = screen.getByPlaceholderText("Search models...");
      await user.type(search, "missing-model");
      expect(screen.getByText("No models found.")).toBeVisible();
      expect(screen.queryAllByRole("option")).toHaveLength(0);

      await user.clear(search);
      await user.type(search, "O4-MINI");
      expect(screen.getAllByRole("option")).toHaveLength(1);
      expect(screen.getByRole("option", { name: "o4-mini" })).toBeVisible();
      await user.keyboard("{ArrowDown}{Enter}");

      expect(picker).toHaveTextContent("o4-mini");
      expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
      await waitFor(() =>
        expect(createSetupMock).toHaveBeenLastCalledWith(
          expect.objectContaining({ model: "o4-mini" }),
        ),
      );
    });

    it("shows no model row for clients without provider env wiring", async () => {
      renderPanel(); // claude-code
      await screen.findByText(COMMAND);
      expect(
        screen.queryByTestId("connect-change-model"),
      ).not.toBeInTheDocument();
    });
  });

  describe("per-user provider (GitHub Copilot)", () => {
    it("opens the account cards in the proxy editor instead of the command when the user has no Copilot key", async () => {
      availableKeysMock.mockReturnValue({ data: [] });
      renderPanel({
        client: findClient("copilot-cli"),
        urlProvider: "github-copilot",
      });

      // The cards sit under the provider, in the editor that opened itself.
      expect(
        await screen.findByRole("button", { name: /Sign in with GitHub/i }),
      ).toBeInTheDocument();
      expect(screen.getByText("Accounts")).toBeInTheDocument();
      expect(
        screen.getByRole("combobox", { name: "Provider" }),
      ).toHaveTextContent("GitHub Copilot");
      expect(
        screen.getByText(
          /Connect a GitHub Copilot account in the setup review above/,
        ),
      ).toBeInTheDocument();
      // No command is generated until the user connects their own account.
      expect(createSetupMock).not.toHaveBeenCalled();
      expect(screen.getByTestId("connect-command-status")).toHaveTextContent(
        "Connect GitHub Copilot to generate the setup command",
      );
    });

    it("creates a personal key when the user connects", async () => {
      availableKeysMock.mockReturnValue({ data: [] });
      const user = userEvent.setup();
      renderPanel({
        client: findClient("copilot-cli"),
        urlProvider: "github-copilot",
      });

      await user.click(
        await screen.findByRole("button", { name: /Sign in with GitHub/i }),
      );

      await waitFor(() =>
        expect(createKeyMock).toHaveBeenCalledWith(
          expect.objectContaining({
            provider: "github-copilot",
            apiKey: "gho_test",
          }),
        ),
      );
      // A key is the caller's own unless they ask to share it.
      expect(createKeyMock.mock.calls[0][0]).not.toHaveProperty("shared");
    });

    it("starts Copilot CLI on GitHub Copilot and keeps the other providers on offer", async () => {
      // The client's own provider comes first without a URL choice. Picking
      // it must not overwrite the stored auth mode — that would filter every
      // keyless provider out of the tabs until the next page load.
      availableKeysMock.mockReturnValue({ data: [] });
      const copilotCli = findClient("copilot-cli");
      const onProviderSelect = vi.fn();
      const { rerender } = renderPanel({
        client: copilotCli,
        onProviderSelect,
      });

      // No account yet: the sign-in gate, and no command.
      await screen.findByRole("button", { name: /Sign in with GitHub/i });
      expect(createSetupMock).not.toHaveBeenCalled();
      const user = userEvent.setup();
      // The proxy editor opened by itself, with the account cards.
      const picker = screen.getByRole("combobox", { name: "Provider" });
      expect(picker).toHaveTextContent("GitHub Copilot");
      // The other providers stay offered so the user can switch.
      fireEvent.keyDown(picker, { key: "ArrowDown" });
      expect(screen.getByRole("option", { name: "OpenAI" })).toBeVisible();
      await user.click(screen.getByRole("option", { name: "OpenAI" }));
      expect(onProviderSelect).toHaveBeenCalledWith("openai");

      // The pick lands in the URL provider prop; switching generates a
      // passthrough command.
      rerender(
        <ConnectCommandPanel
          {...renderPanelProps({
            client: copilotCli,
            urlProvider: "openai",
            onProviderSelect,
          })}
        />,
      );
      await waitFor(() =>
        expect(createSetupMock).toHaveBeenLastCalledWith(
          expect.objectContaining({
            provider: "openai",
            proxyAuth: "provider-key",
          }),
        ),
      );
    });

    it("keeps a key an admin mapped for Copilot CLI ahead of GitHub Copilot", async () => {
      mapClientProviderKeys({ "copilot-cli": ["openai"] });
      availableKeysMock.mockReturnValue({
        data: [{ id: "openai-org-key", provider: "openai" }],
      });
      renderPanel({ client: findClient("copilot-cli") });
      await waitFor(() =>
        expect(createSetupMock).toHaveBeenLastCalledWith(
          expect.objectContaining({
            provider: "openai",
            proxyAuth: "virtual-key",
          }),
        ),
      );
    });

    it("generates the command normally once a Copilot key exists", async () => {
      availableKeysMock.mockReturnValue({
        data: [{ provider: "github-copilot" }],
      });
      renderPanel({
        client: findClient("copilot-cli"),
        urlProvider: "github-copilot",
      });

      await waitFor(() =>
        expect(createSetupMock).toHaveBeenCalledWith(
          expect.objectContaining({
            provider: "github-copilot",
            proxyAuth: "virtual-key",
          }),
        ),
      );
      expect(
        screen.queryByRole("button", { name: /Sign in with GitHub/i }),
      ).not.toBeInTheDocument();
    });
  });
});

describe("setup choices on the approval page", () => {
  const PLUGIN_LIMIT_MESSAGE =
    "556 plugins are selected, but one setup can install at most 555. Choose 555 or fewer in Setup options, or turn plugins off.";

  it("explains too many plugins instead of sending a setup the backend refuses", async () => {
    pluginsMock.mockImplementation((enabled: boolean | undefined) => ({
      data: enabled ? manyPlugins(556) : undefined,
      isPending: false,
    }));
    const user = userEvent.setup();
    const { finish } = renderApproval();
    try {
      await screen.findByText("ABCD-1234");
      expect(await screen.findByRole("alert")).toHaveTextContent(
        PLUGIN_LIMIT_MESSAGE,
      );
      expect(toast.error).toHaveBeenCalledWith(PLUGIN_LIMIT_MESSAGE, {
        id: "connect-setup-limit",
      });
      await confirmCode(user);
      expect(
        screen.getByRole("button", { name: "Approve connection" }),
      ).toBeDisabled();
      expect(await approveTooltip(user)).toHaveTextContent(
        PLUGIN_LIMIT_MESSAGE,
      );
      expect(createSetupMock).not.toHaveBeenCalled();

      await user.click(screen.getByRole("button", { name: /Setup options/ }));
      await user.click(screen.getByRole("switch", { name: "Plugins" }));
      await waitFor(() =>
        expect(createSetupMock).toHaveBeenLastCalledWith(
          expect.objectContaining({ pluginIds: [] }),
        ),
      );
      await waitFor(() =>
        expect(
          screen.getByRole("button", { name: "Approve connection" }),
        ).toBeEnabled(),
      );
      expect(screen.queryByText(PLUGIN_LIMIT_MESSAGE)).toBeNull();
    } finally {
      finish();
    }
  });

  it("explains too many shared skills and connects once skills are off", async () => {
    // The endpoint stops at the cap; the total says how many there are.
    skillNamesMock.mockReturnValue(
      skillNames(
        Array.from({ length: 1111 }, (_, index) => ({
          id: `skill-${index}`,
          name: `skill-${index}`,
        })),
        1112,
      ),
    );
    const message =
      "1,112 skills are shared with you, but one setup can include at most 1,111. Turn skills off in Setup options to connect without them.";
    const user = userEvent.setup();
    const { finish } = renderApproval();
    try {
      expect(await screen.findByRole("alert")).toHaveTextContent(message);
      expect(toast.error).toHaveBeenCalledWith(message, {
        id: "connect-setup-limit",
      });
      expect(createSetupMock).not.toHaveBeenCalled();

      await user.click(screen.getByRole("button", { name: /Setup options/ }));
      await user.click(screen.getByRole("switch", { name: "Skills" }));
      await waitFor(() =>
        expect(createSetupMock).toHaveBeenLastCalledWith(
          expect.objectContaining({ skills: undefined, pluginIds: ["b1"] }),
        ),
      );
    } finally {
      finish();
    }
  });

  it("opens Setup options as required while a model is missing, and keeps them open once one is chosen", async () => {
    // A key exists but its catalog has not synced: the model is typed.
    availableKeysMock.mockReturnValue({ data: [{ provider: "openai" }] });
    modelsByProviderMock.mockReturnValue({});
    const user = userEvent.setup();
    const { finish } = renderApproval({
      client: findClient("copilot-cli"),
      urlProvider: "openai",
    });
    try {
      await screen.findByText("ABCD-1234");
      expect(await screen.findByRole("alert")).toHaveTextContent(
        "Choose a model served by your provider",
      );
      // Open without a click, and not called optional.
      const trigger = screen.getByRole("button", { name: /Setup options/ });
      expect(trigger).toHaveTextContent("required — choose below to approve");
      expect(trigger).not.toHaveTextContent("optional");
      const model = screen.getByPlaceholderText("Model id");
      // A click on the header does not hide a required choice.
      await user.click(trigger);
      expect(model).toBeVisible();

      await user.type(model, "gpt-5.5");
      await waitFor(() =>
        expect(createSetupMock).toHaveBeenLastCalledWith(
          expect.objectContaining({ provider: "openai", model: "gpt-5.5" }),
        ),
      );
      expect(screen.queryByRole("alert")).toBeNull();
      expect(
        screen.getByRole("button", { name: /Setup options/ }),
      ).toHaveTextContent("optional");
      expect(screen.getByPlaceholderText("Model id")).toBeVisible();
    } finally {
      finish();
    }
  });

  it("keeps Setup options collapsed and optional when the defaults work", async () => {
    const { finish } = renderApproval({
      client: findClient("copilot-cli"),
      urlProvider: "openai",
    });
    try {
      await waitFor(() =>
        expect(createSetupMock).toHaveBeenCalledWith(
          expect.objectContaining({ provider: "openai", model: "gpt-5.5" }),
        ),
      );
      expect(
        screen.getByRole("button", { name: /Setup options/ }),
      ).toHaveTextContent("optional");
      expect(screen.queryByPlaceholderText("Model id")).toBeNull();
    } finally {
      finish();
    }
  });

  it("keeps the model list off until a GitHub Copilot account is connected", async () => {
    availableKeysMock.mockReturnValue({ data: [] });
    const { finish } = renderApproval({ client: findClient("copilot-cli") });
    try {
      // Copilot CLI starts on GitHub Copilot: Setup options open by themselves
      // with the account cards under the provider.
      await screen.findByTestId("copilot-account-card-personal");
      expect(createSetupMock).not.toHaveBeenCalled();
      expect(
        screen.getByRole("button", { name: /Setup options/ }),
      ).toHaveTextContent("required");
      expect(
        screen.getByRole("combobox", { name: "Provider" }),
      ).toHaveTextContent("GitHub Copilot");
      expect(screen.getByRole("combobox", { name: "Model" })).toBeDisabled();
      expect(
        screen.getByText(
          "Connect your GitHub Copilot account above to list the models it serves.",
        ),
      ).toBeVisible();
    } finally {
      finish();
    }
  });

  it("turns the model field off for a provider without a key or catalog, and offers to add one", async () => {
    availableKeysMock.mockReturnValue({ data: [] });
    modelsByProviderMock.mockReturnValue({});
    const user = userEvent.setup();
    const { finish } = renderApproval({
      client: findClient("copilot-cli"),
      urlProvider: "openai",
    });
    try {
      await screen.findByText("ABCD-1234");
      expect(await screen.findByRole("alert")).toHaveTextContent(
        "Add an OpenAI key to list the models Copilot CLI can run, or choose a provider with one in Setup options.",
      );
      expect(
        screen.getByRole("button", { name: /Setup options/ }),
      ).toHaveTextContent("required — choose below to approve");
      expect(screen.getByRole("combobox", { name: "Model" })).toBeDisabled();
      expect(screen.queryByPlaceholderText("Model id")).toBeNull();
      await user.click(screen.getByTestId("connect-model-add-provider-key"));
      expect(screen.getByTestId("add-provider-key-dialog")).toBeInTheDocument();
    } finally {
      finish();
    }
  });

  it("lets the user pick their own Copilot sign-in or an enterprise plan, and names which one is used", async () => {
    availableKeysMock.mockReturnValue({
      data: [
        {
          id: "copilot-own",
          provider: "github-copilot",
          name: "GitHub Copilot",
          isPrimary: true,
          isGithubAppKey: false,
          githubOrganization: null,
        },
        {
          id: "copilot-plan",
          provider: "github-copilot",
          name: "GitHub Copilot (acme)",
          isPrimary: false,
          isGithubAppKey: true,
          githubOrganization: "acme",
        },
      ],
    });
    const user = userEvent.setup();
    const { finish } = renderApproval({
      client: findClient("copilot-cli"),
      urlProvider: "github-copilot",
    });
    try {
      // Nothing picked binds the user's own sign-in, as the server does.
      await waitFor(() =>
        expect(createSetupMock).toHaveBeenCalledWith(
          expect.objectContaining({
            provider: "github-copilot",
            proxyAuth: "virtual-key",
            providerApiKeyId: undefined,
          }),
        ),
      );
      await user.click(screen.getByRole("button", { name: /Setup options/ }));
      expect(
        screen.getByText("GitHub Copilot · Personal subscription"),
      ).toBeInTheDocument();

      fireEvent.keyDown(
        screen.getByRole("combobox", { name: "GitHub Copilot account" }),
        { key: "ArrowDown" },
      );
      expect(
        screen.getByRole("option", { name: /Personal subscription/ }),
      ).toHaveTextContent("Your own GitHub Copilot sign-in");
      const plan = screen.getByRole("option", {
        name: /GitHub Copilot acme/,
      });
      expect(plan).toHaveTextContent("Billed to acme on GitHub");
      await user.click(plan);

      await waitFor(() =>
        expect(createSetupMock).toHaveBeenLastCalledWith(
          expect.objectContaining({
            provider: "github-copilot",
            providerApiKeyId: "copilot-plan",
          }),
        ),
      );
      // The plan's name already says GitHub Copilot, so the summary is just it.
      expect(
        screen.getByRole("switch", { name: "Model routing" }).parentElement,
      ).toHaveTextContent(/^Model routingGitHub Copilot acme$/);
    } finally {
      finish();
    }
  });

  it("offers each GitHub Copilot account only while its own plan is on", async () => {
    const own = {
      id: "copilot-own",
      provider: "github-copilot",
      name: "GitHub Copilot",
      isPrimary: true,
      isGithubAppKey: false,
      githubOrganization: null,
    };
    const plan = {
      id: "copilot-plan",
      provider: "github-copilot",
      name: "GitHub Copilot (acme)",
      isPrimary: false,
      isGithubAppKey: true,
      githubOrganization: "acme",
      githubOrganizationName: "Acme Inc",
    };
    const user = userEvent.setup();
    for (const [turnedOff, bound, shown, hidden] of [
      [
        "enterprise",
        undefined,
        "GitHub Copilot · Personal subscription",
        /Acme Inc/,
      ],
      [
        "personal",
        "copilot-plan",
        "GitHub Copilot Acme Inc",
        /Personal subscription/,
      ],
    ] as const) {
      vi.mocked(useOrganization).mockReturnValue({
        data: {
          modelProviderOverrides: {
            "github-copilot": { plans: { [turnedOff]: { hidden: true } } },
          },
        },
      } as unknown as ReturnType<typeof useOrganization>);
      availableKeysMock.mockReturnValue({ data: [own, plan] });
      const { finish } = renderApproval({
        client: findClient("copilot-cli"),
        urlProvider: "github-copilot",
      });
      try {
        await waitFor(() =>
          expect(createSetupMock).toHaveBeenCalledWith(
            expect.objectContaining({
              provider: "github-copilot",
              providerApiKeyId: bound,
            }),
          ),
        );
        await user.click(screen.getByRole("button", { name: /Setup options/ }));
        expect(screen.getByText(shown)).toBeInTheDocument();
        expect(screen.queryByText(hidden)).toBeNull();
        // The one account left is no choice.
        expect(
          screen.queryByRole("combobox", { name: "GitHub Copilot account" }),
        ).toBeNull();
      } finally {
        finish();
        cleanup();
        createSetupMock.mockClear();
      }
    }
  });

  it("binds an enterprise plan when the user has no Copilot sign-in of their own", async () => {
    availableKeysMock.mockReturnValue({
      data: [
        {
          id: "copilot-plan",
          provider: "github-copilot",
          name: "GitHub Copilot (acme)",
          isPrimary: false,
          isGithubAppKey: true,
          githubOrganization: "acme",
        },
      ],
    });
    const user = userEvent.setup();
    const { finish } = renderApproval({
      client: findClient("copilot-cli"),
      urlProvider: "github-copilot",
    });
    try {
      await waitFor(() =>
        expect(createSetupMock).toHaveBeenCalledWith(
          expect.objectContaining({
            provider: "github-copilot",
            providerApiKeyId: "copilot-plan",
          }),
        ),
      );
      await user.click(screen.getByRole("button", { name: /Setup options/ }));
      expect(screen.getByText("GitHub Copilot acme")).toBeInTheDocument();
      // One account is no choice.
      expect(
        screen.queryByRole("combobox", { name: "GitHub Copilot account" }),
      ).toBeNull();
    } finally {
      finish();
    }
  });

  it("waits for the user to pick one of several organizations' plans before preparing a setup", async () => {
    const plan = (organization: string, organizationName: string) => ({
      id: `copilot-plan-${organization}`,
      provider: "github-copilot",
      name: `GitHub Copilot (${organization})`,
      isPrimary: false,
      isGithubAppKey: true,
      githubOrganization: organization,
      githubOrganizationName: organizationName,
    });
    availableKeysMock.mockReturnValue({
      data: [plan("acme", "Acme"), plan("acme-labs", "Acme Labs")],
    });
    const user = userEvent.setup();
    const { finish } = renderApproval({
      client: findClient("copilot-cli"),
      urlProvider: "github-copilot",
    });
    try {
      // No plan is taken for the user: Setup options open as required.
      expect(
        await screen.findByRole("button", { name: /Setup options/ }),
      ).toHaveTextContent("required");
      expect(await screen.findByRole("alert")).toHaveTextContent(
        "Choose the GitHub Copilot account this setup uses in Setup options. Each organization's plan is billed for its own requests.",
      );
      expect(
        screen.getByRole("button", { name: /Approve connection/ }),
      ).toBeDisabled();
      expect(createSetupMock).not.toHaveBeenCalled();

      fireEvent.keyDown(
        screen.getByRole("combobox", { name: "GitHub Copilot account" }),
        { key: "ArrowDown" },
      );
      await user.click(
        screen.getByRole("option", { name: /GitHub Copilot Acme Labs/ }),
      );

      await waitFor(() =>
        expect(createSetupMock).toHaveBeenLastCalledWith(
          expect.objectContaining({
            provider: "github-copilot",
            providerApiKeyId: "copilot-plan-acme-labs",
          }),
        ),
      );
      expect(createSetupMock).toHaveBeenCalledTimes(1);
      expect(
        screen.getByRole("combobox", { name: "GitHub Copilot account" }),
      ).toHaveTextContent("GitHub Copilot Acme Labs");
      expect(screen.queryByRole("alert")).toBeNull();
    } finally {
      finish();
    }
  });

  it("asks for a pick between organizations' plans when personal subscriptions are off, even with a sign-in", async () => {
    vi.mocked(useOrganization).mockReturnValue({
      data: {
        modelProviderOverrides: {
          "github-copilot": { plans: { personal: { hidden: true } } },
        },
      },
    } as unknown as ReturnType<typeof useOrganization>);
    const plan = (organization: string, organizationName: string) => ({
      id: `copilot-plan-${organization}`,
      provider: "github-copilot",
      name: `GitHub Copilot (${organization})`,
      isPrimary: false,
      isGithubAppKey: true,
      githubOrganization: organization,
      githubOrganizationName: organizationName,
    });
    availableKeysMock.mockReturnValue({
      data: [
        {
          id: "copilot-own",
          provider: "github-copilot",
          name: "GitHub Copilot",
          isPrimary: true,
          isGithubAppKey: false,
          githubOrganization: null,
        },
        plan("acme", "Acme"),
        plan("acme-labs", "Acme Labs"),
      ],
    });
    const { finish } = renderApproval({
      client: findClient("copilot-cli"),
      urlProvider: "github-copilot",
    });
    try {
      // The sign-in's plan is off, so it is not bound in place of a pick.
      expect(await screen.findByRole("alert")).toHaveTextContent(
        "Choose the GitHub Copilot account this setup uses in Setup options.",
      );
      expect(
        screen.getByRole("combobox", { name: "GitHub Copilot account" }),
      ).toHaveTextContent("Choose an account");
      expect(createSetupMock).not.toHaveBeenCalled();
    } finally {
      finish();
    }
  });

  it("offers Copilot CLI only GitHub Copilot models served through the Responses API", async () => {
    availableKeysMock.mockReturnValue({
      data: [
        {
          id: "copilot-own",
          provider: "github-copilot",
          name: "GitHub Copilot",
          isPrimary: true,
          isGithubAppKey: false,
        },
      ],
    });
    modelsByProviderMock.mockReturnValue({
      "github-copilot": [
        {
          id: "claude-sonnet-5.5",
          capabilities: { supportedEndpoints: ["/chat/completions"] },
        },
        {
          id: "gpt-5.6-sol",
          capabilities: { supportedEndpoints: ["/responses"] },
        },
        {
          id: "gpt-5.3-codex",
          capabilities: { supportedEndpoints: ["/responses"] },
        },
      ],
    });
    const user = userEvent.setup();
    const { finish } = renderApproval({
      client: findClient("copilot-cli"),
      urlProvider: "github-copilot",
    });
    try {
      // The default comes from the models the setup can reach.
      await waitFor(() =>
        expect(createSetupMock).toHaveBeenCalledWith(
          expect.objectContaining({
            provider: "github-copilot",
            model: "gpt-5.6-sol",
          }),
        ),
      );
      await user.click(screen.getByRole("button", { name: /Setup options/ }));
      expect(
        screen.getByText(
          /Models served only through Chat Completions are not listed: Copilot CLI connects through the Responses API\./,
        ),
      ).toBeInTheDocument();
      await user.click(screen.getByRole("combobox", { name: "Model" }));
      expect(
        screen.getByRole("option", { name: "gpt-5.3-codex" }),
      ).toBeInTheDocument();
      expect(
        screen.queryByRole("option", { name: "claude-sonnet-5.5" }),
      ).toBeNull();
    } finally {
      finish();
    }
  });

  it("explains an account whose Copilot models all serve only Chat Completions, with no model to type", async () => {
    availableKeysMock.mockReturnValue({
      data: [
        {
          id: "copilot-own",
          provider: "github-copilot",
          name: "GitHub Copilot",
          isPrimary: true,
          isGithubAppKey: false,
        },
      ],
    });
    // The account's catalog is synced, but nothing in it answers the
    // Responses API, so there is nothing to select and nothing to type.
    modelsByProviderMock.mockReturnValue({
      "github-copilot": [
        {
          id: "claude-sonnet-5.5",
          capabilities: { supportedEndpoints: ["/chat/completions"] },
        },
      ],
    });
    const { finish } = renderApproval({
      client: findClient("copilot-cli"),
      urlProvider: "github-copilot",
    });
    try {
      expect(await screen.findByRole("alert")).toHaveTextContent(
        "None of the models your Personal subscription serves is available through the Responses API, which Copilot CLI connects through. Choose another account.",
      );
      expect(screen.queryByPlaceholderText("Model id")).toBeNull();
      expect(syncModelsMock).not.toHaveBeenCalled();
      expect(createSetupMock).not.toHaveBeenCalled();
    } finally {
      finish();
    }
  });

  it("offers both GitHub Copilot accounts before any is connected, and opens the enterprise plan wizard", async () => {
    availableKeysMock.mockReturnValue({ data: [] });
    const user = userEvent.setup();
    const { finish } = renderApproval({
      client: findClient("copilot-cli"),
      urlProvider: "github-copilot",
    });
    try {
      const personal = await screen.findByTestId(
        "copilot-account-card-personal",
      );
      expect(personal).toHaveTextContent("Personal subscription");
      expect(
        within(personal).getByRole("button", { name: /Sign in with GitHub/i }),
      ).toBeInTheDocument();
      const enterprise = screen.getByTestId("copilot-account-card-enterprise");
      expect(enterprise).toHaveTextContent("Enterprise plan");
      // Setup options opened as required, and approval waits for the account.
      expect(
        screen.getByRole("button", { name: /Setup options/ }),
      ).toHaveTextContent("required");
      expect(await screen.findByRole("alert")).toHaveTextContent(
        "Connect a GitHub Copilot account in Setup options to approve.",
      );
      expect(
        screen.getByRole("button", { name: /Approve connection/ }),
      ).toBeDisabled();
      expect(screen.queryByTestId("copilot-plan-dialog")).toBeNull();
      await user.click(
        within(enterprise).getByRole("button", { name: "Connect" }),
      );
      expect(screen.getByTestId("copilot-plan-dialog")).toBeInTheDocument();
      expect(createSetupMock).not.toHaveBeenCalled();
    } finally {
      finish();
    }
  });

  it("keeps the account not connected yet on offer next to the one in use, and none once both are", async () => {
    const own = {
      id: "copilot-own",
      provider: "github-copilot",
      name: "GitHub Copilot",
      isPrimary: true,
      isGithubAppKey: false,
      githubOrganization: null,
    };
    const plan = {
      id: "copilot-plan",
      provider: "github-copilot",
      name: "GitHub Copilot (acme)",
      isPrimary: false,
      isGithubAppKey: true,
      githubOrganization: "acme",
    };
    const user = userEvent.setup();
    for (const [keys, personalCard, enterpriseCard] of [
      [[own], false, true],
      [[plan], true, false],
      [[own, plan], false, false],
    ] as const) {
      availableKeysMock.mockReturnValue({ data: [...keys] });
      const { finish } = renderApproval({
        client: findClient("copilot-cli"),
        urlProvider: "github-copilot",
      });
      try {
        await waitFor(() =>
          expect(createSetupMock).toHaveBeenCalledWith(
            expect.objectContaining({ provider: "github-copilot" }),
          ),
        );
        await user.click(screen.getByRole("button", { name: /Setup options/ }));
        expect(!!screen.queryByTestId("copilot-account-card-personal")).toBe(
          personalCard,
        );
        expect(!!screen.queryByTestId("copilot-account-card-enterprise")).toBe(
          enterpriseCard,
        );
      } finally {
        finish();
        cleanup();
        createSetupMock.mockClear();
      }
    }
  });

  it("names the other account to connect in the Model routing editor of the command page", async () => {
    availableKeysMock.mockReturnValue({
      data: [
        {
          id: "copilot-plan",
          provider: "github-copilot",
          name: "GitHub Copilot (acme)",
          isPrimary: false,
          isGithubAppKey: true,
          githubOrganization: "acme",
        },
      ],
    });
    const user = userEvent.setup();
    renderPanel({
      client: findClient("copilot-cli"),
      urlProvider: "github-copilot",
    });
    await screen.findByText(COMMAND);
    await user.click(screen.getByTestId("connect-change-proxy"));
    expect(screen.getByText("Other accounts")).toBeInTheDocument();
    expect(
      screen.getByTestId("copilot-account-card-personal"),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("copilot-account-card-enterprise")).toBeNull();
  });

  it("lists the models of the account the setup binds, and defaults from that list", async () => {
    availableKeysMock.mockReturnValue({
      data: [
        {
          id: "copilot-own",
          provider: "github-copilot",
          name: "GitHub Copilot",
          isPrimary: true,
          isGithubAppKey: false,
          githubOrganization: null,
        },
        {
          id: "copilot-plan",
          provider: "github-copilot",
          name: "GitHub Copilot (acme)",
          isPrimary: false,
          isGithubAppKey: true,
          githubOrganization: "acme",
        },
      ],
    });
    modelsByProviderMock.mockImplementation(
      (params: { apiKeyId?: string }) => ({
        "github-copilot":
          params.apiKeyId === "copilot-plan"
            ? [
                {
                  id: "gpt-5.3-codex",
                  capabilities: { supportedEndpoints: ["/responses"] },
                },
                {
                  id: "gpt-6.1-terra",
                  capabilities: { supportedEndpoints: ["/responses"] },
                },
              ]
            : [
                {
                  id: "gpt-5.3-codex",
                  capabilities: { supportedEndpoints: ["/responses"] },
                },
              ],
      }),
    );
    const user = userEvent.setup();
    const { finish } = renderApproval({
      client: findClient("copilot-cli"),
      urlProvider: "github-copilot",
    });
    try {
      await waitFor(() =>
        expect(createSetupMock).toHaveBeenCalledWith(
          expect.objectContaining({
            provider: "github-copilot",
            model: "gpt-5.3-codex",
          }),
        ),
      );
      expect(modelsByProviderMock).toHaveBeenCalledWith(
        expect.objectContaining({ apiKeyId: "copilot-own" }),
      );
      await user.click(screen.getByRole("button", { name: /Setup options/ }));
      fireEvent.keyDown(
        screen.getByRole("combobox", { name: "GitHub Copilot account" }),
        { key: "ArrowDown" },
      );
      await user.click(
        screen.getByRole("option", { name: /GitHub Copilot acme/ }),
      );
      // The plan's own list, and the newest GPT line as its default.
      await waitFor(() =>
        expect(createSetupMock).toHaveBeenLastCalledWith(
          expect.objectContaining({
            providerApiKeyId: "copilot-plan",
            model: "gpt-6.1-terra",
          }),
        ),
      );
      expect(
        screen.getByText(/Saved as Copilot CLI's model by the setup script/),
      ).toHaveTextContent("the models your GitHub Copilot acme serves.");
      expect(screen.queryByPlaceholderText("Model id")).toBeNull();
    } finally {
      finish();
    }
  });

  it("waits for an account whose catalog is empty and refreshes it once, with nothing to type", async () => {
    availableKeysMock.mockReturnValue({
      data: [
        {
          id: "copilot-own",
          provider: "github-copilot",
          name: "GitHub Copilot",
          isPrimary: true,
          isGithubAppKey: false,
        },
      ],
    });
    modelsByProviderMock.mockReturnValue({});
    const user = userEvent.setup();
    const { finish } = renderApproval({
      client: findClient("copilot-cli"),
      urlProvider: "github-copilot",
    });
    try {
      await waitFor(() => expect(syncModelsMock).toHaveBeenCalledTimes(1));
      expect(screen.getByTestId("connect-command-status")).toHaveTextContent(
        "Loading the models your account serves",
      );
      expect(screen.queryByRole("alert")).toBeNull();
      const trigger = screen.getByRole("button", { name: /Setup options/ });
      expect(trigger).toHaveTextContent("optional");
      await user.click(trigger);
      expect(screen.getByTestId("connect-model-loading")).toHaveTextContent(
        "Loading the models your Personal subscription serves",
      );
      expect(screen.queryByPlaceholderText("Model id")).toBeNull();
      expect(createSetupMock).not.toHaveBeenCalled();
    } finally {
      finish();
    }
  });

  it("reports a refresh that left the account without models, and retries on request", async () => {
    availableKeysMock.mockReturnValue({
      data: [
        {
          id: "copilot-own",
          provider: "github-copilot",
          name: "GitHub Copilot",
          isPrimary: true,
          isGithubAppKey: false,
        },
      ],
    });
    modelsByProviderMock.mockReturnValue({});
    syncModelsStateMock.mockReturnValue({
      isSuccess: true,
      data: {
        success: false,
        failures: [
          {
            apiKeyId: "copilot-own",
            name: "GitHub Copilot",
            provider: "github-copilot",
            requiresReauthentication: false,
          },
        ],
      },
    });
    const user = userEvent.setup();
    const { finish } = renderApproval({
      client: findClient("copilot-cli"),
      urlProvider: "github-copilot",
    });
    try {
      expect(await screen.findByRole("alert")).toHaveTextContent(
        "GitHub Copilot did not answer the model request for your Personal subscription. Retry the refresh in Setup options.",
      );
      await waitFor(() => expect(syncModelsMock).toHaveBeenCalledTimes(1));
      await user.click(screen.getByTestId("connect-model-retry"));
      expect(syncModelsMock).toHaveBeenCalledTimes(2);
      expect(screen.queryByPlaceholderText("Model id")).toBeNull();
      expect(createSetupMock).not.toHaveBeenCalled();
    } finally {
      finish();
    }
  });

  it("shows the backend's reason when it refuses the setup", async () => {
    createSetupMock.mockImplementationOnce(async (body: object) => {
      setupHookOptions.onRefused?.(
        "Plugin delivery is limited to 1110 MiB of plugin files",
        body,
      );
      return null;
    });
    const user = userEvent.setup();
    const { finish } = renderApproval();
    try {
      await screen.findByText("ABCD-1234");
      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent(
        "Could not prepare the setup: Plugin delivery is limited to 1110 MiB of plugin files.",
      );
      await confirmCode(user);
      expect(await approveTooltip(user)).toHaveTextContent(
        "Could not prepare the setup: Plugin delivery is limited to 1110 MiB of plugin files. Adjust Setup options, then select Retry setup.",
      );

      await user.click(
        within(alert).getByRole("button", { name: "Retry setup" }),
      );
      await waitFor(() =>
        expect(
          screen.getByRole("button", { name: "Approve connection" }),
        ).toBeEnabled(),
      );
      expect(screen.queryByRole("alert")).toBeNull();
    } finally {
      finish();
    }
  });

  it("tells a Desktop approval that new conversations stay on this computer, until model routing is off", async () => {
    const user = userEvent.setup();
    const { finish } = renderApproval({ client: findClient("claude-desktop") });
    try {
      await screen.findByText("ABCD-1234");
      const notice = await screen.findByRole("note");
      expect(notice).toHaveTextContent(
        /^New conversations stay on this computer\. They do not sync with Claude\.ai or your other devices\. To keep sync, turn off Model routing in Setup options\. Learn more/,
      );
      // A fact about the setup is not an interruption.
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();

      // The control's name opens Setup options on the Model routing switch.
      await user.click(
        within(notice).getByRole("button", { name: "Setup options" }),
      );
      const routing = screen.getByRole("switch", { name: "Model routing" });
      await waitFor(() => expect(routing).toHaveFocus());
      await user.click(routing);
      await waitFor(() =>
        expect(screen.queryByRole("note")).not.toBeInTheDocument(),
      );
    } finally {
      finish();
    }
  });

  it("drops the Desktop note once the request is decided, with no options left to change", async () => {
    const user = userEvent.setup();
    const { finish } = renderApproval({ client: findClient("claude-desktop") });
    try {
      await screen.findByText("ABCD-1234");
      expect(await screen.findByRole("note")).toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "Deny" }));
      await screen.findByText(
        "Connection denied. The installer cannot apply this setup.",
      );
      expect(screen.queryByRole("note")).not.toBeInTheDocument();
    } finally {
      finish();
    }
  });

  function renderApproval(props?: Parameters<typeof renderPanelProps>[0]) {
    const clientId = props?.client?.id ?? "claude-code";
    const server = setupServer(
      http.get("http://localhost:9000/api/client-connections/demo", () =>
        HttpResponse.json({
          clientId,
          platform: "macos",
          userCode: "ABCD-1234",
          expiresAt: "2099-01-01T00:00:00Z",
        }),
      ),
      http.post(
        "http://localhost:9000/api/client-connections/demo/decision",
        async ({ request }) => {
          const { decision } = (await request.json()) as { decision: string };
          return HttpResponse.json({
            status: decision === "deny" ? "denied" : "approved",
            clientId,
            platform: "macos",
          });
        },
      ),
    );
    server.listen({ onUnhandledRequest: "error" });
    archestraApiClient.setConfig({ baseUrl: "http://localhost:9000" });
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams("connectRequest=demo&platform=macos") as ReturnType<
        typeof useSearchParams
      >,
    );
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const view = render(
      <QueryClientProvider client={queryClient}>
        <ConnectCommandPanel {...renderPanelProps(props)} />
      </QueryClientProvider>,
    );
    return {
      finish: () => {
        view.unmount();
        queryClient.clear();
        server.close();
        archestraApiClient.setConfig({ baseUrl: "" });
      },
    };
  }

  async function confirmCode(user: ReturnType<typeof userEvent.setup>) {
    await user.click(
      screen.getByRole("checkbox", {
        name: "This code matches the code in my terminal.",
      }),
    );
  }

  async function approveTooltip(user: ReturnType<typeof userEvent.setup>) {
    const approve = screen.getByRole("button", { name: "Approve connection" });
    // A disabled button gets no pointer events; its wrapper carries the tooltip.
    await user.hover(approve.parentElement as HTMLElement);
    return screen.findByRole("tooltip");
  }

  function manyPlugins(count: number) {
    return Array.from({ length: count }, (_, index) => ({
      id: `plugin-${index}`,
      displayName: `Plugin ${index}`,
      description: "",
      clientType: "claude-code",
      enabled: true,
      contentHash: `hash-${index}`,
      approvedContentHash: `hash-${index}`,
      supportedPlatforms: ["posix"],
    }));
  }
});

// The server seed prepares the approval page's first setup with the document
// (see `prepareFirstSetup`). It must send what the page itself would send
// first, or the page prepares a second one: one setup per load either way.
describe("first approval setup, as the server seed prepares it", () => {
  const REQUEST_ID = "c".repeat(48);
  const ADMIN_GATEWAY = "11111111-1111-4111-8111-111111111111";
  const DEFAULT_GATEWAY = "22222222-2222-4222-8222-222222222222";
  const roles = {
    admin: {
      permissions: {
        mcpGateway: ["read"],
        llmProxy: ["read"],
        skill: ["read"],
        llmVirtualKey: ["create"],
      },
      scoped: [
        { resource: "plugin", action: "read", scope: "*" },
        { resource: "plugin", action: "use", scope: "*" },
        { resource: "plugin", action: "update", scope: "*" },
      ],
    },
    // Reads both plugins, and may install only one of them.
    member: {
      permissions: {
        mcpGateway: ["read"],
        llmProxy: ["read"],
        skill: ["read"],
        llmVirtualKey: ["create"],
      },
      scoped: [
        { resource: "plugin", action: "read", scope: "pl-1" },
        { resource: "plugin", action: "read", scope: "pl-2" },
        { resource: "plugin", action: "use", scope: "pl-1" },
      ],
    },
  } as const;
  const organization = {
    connectionDefaultMcpGatewayId: ADMIN_GATEWAY,
    connectionSkillsEnabled: true,
    connectionLlmProxyEnabled: true,
    connectionPluginsEnabled: true,
    connectionClientProviderKeys: null,
    connectionDefaultClientId: "opencode",
    connectionShownClientIds: null,
    modelProviderOverrides: null,
  };
  const keys = [
    {
      id: "key-2",
      provider: "openai",
      isPrimary: true,
      baseUrl: "http://stub.example/v1",
      requiresReauthentication: false,
    },
    { id: "key-1", provider: "anthropic", isPrimary: false, baseUrl: null },
  ];
  const skills = [
    { id: "s2", name: "second" },
    { id: "s1", name: "first" },
  ];
  const plugins = [
    {
      id: "pl-2",
      displayName: "Two",
      pluginSlug: "two",
      clientType: "claude-code",
      enabled: true,
      contentHash: "h",
      approvedContentHash: "h",
      supportedPlatforms: ["posix", "windows"],
    },
    {
      id: "pl-1",
      displayName: "One",
      pluginSlug: "one",
      clientType: "claude-code",
      enabled: true,
      contentHash: "h",
      approvedContentHash: "h",
      supportedPlatforms: ["posix"],
    },
  ];
  const gateways = [
    { id: DEFAULT_GATEWAY, name: "My Gateway", agentType: "mcp_gateway" },
    { id: ADMIN_GATEWAY, name: "Shared Gateway", agentType: "mcp_gateway" },
  ] as const;

  it.each(
    (["opencode", "claude-code", "codex", "grok-build", "pi"] as const).flatMap(
      (clientId) =>
        (["admin", "member"] as const).flatMap((role) =>
          [false, true].map((configuredBaseUrls) => ({
            clientId,
            role,
            configuredBaseUrls,
          })),
        ),
    ),
  )(
    "prepares a valid first payload: $clientId, $role, configured base URLs $configuredBaseUrls",
    async ({ clientId, role, configuredBaseUrls }) => {
      const grants = roles[role];
      vi.mocked(useScopedCapabilities).mockReturnValue({
        data: grants.scoped,
        isPending: false,
      } as unknown as ReturnType<typeof useScopedCapabilities>);
      vi.mocked(useHasPermissions).mockImplementation(
        (wanted, scope) =>
          ({
            data: Object.entries(wanted).every(([resource, actions]) =>
              (actions ?? []).every((action) =>
                scope !== undefined && resource === "plugin"
                  ? grants.scoped.some(
                      (g) => g.resource === resource && g.action === action,
                    )
                  : (
                      (grants.permissions as Record<string, readonly string[]>)[
                        resource
                      ] ?? []
                    ).includes(action),
              ),
            ),
            isPending: false,
          }) as ReturnType<typeof useHasPermissions>,
      );
      vi.mocked(useOrganization).mockReturnValue({
        data: organization,
      } as unknown as ReturnType<typeof useOrganization>);
      availableKeysMock.mockReturnValue({ data: keys, isPending: false });
      skillNamesMock.mockReturnValue(skillNames(skills));
      pluginsMock.mockImplementation((enabled?: boolean) => ({
        data: enabled ? plugins : undefined,
        isPending: false,
      }));
      vi.mocked(useSearchParams).mockReturnValue(
        new URLSearchParams(
          `clientId=${clientId}&platform=linux&connectRequest=${REQUEST_ID}`,
        ) as ReturnType<typeof useSearchParams>,
      );
      // An admin-curated entry for the page's own URL, marked as the default.
      const metadata = configuredBaseUrls
        ? [
            {
              url: `${window.location.origin}/v1`,
              description: "This deployment",
              isDefault: true,
              visible: true,
            },
          ]
        : null;
      // The browser's base URL (useConnectionBaseUrl), and the one the server's
      // setup documents use: the origin the request arrived on.
      const browserBaseUrl = resolveConnectionBaseUrl({
        externalProxyUrls: appConfig.api.externalProxyUrls,
        internalProxyUrl: appConfig.api.internalProxyUrl,
        metadata,
      });
      const origin = window.location.origin;
      const serverBaseUrl = resolveConnectionBaseUrl({
        externalProxyUrls: [`${origin}/v1`],
        internalProxyUrl: appConfig.api.internalProxyUrl,
        metadata,
      });
      expect(serverBaseUrl).toBe(browserBaseUrl);

      const models = [
        { provider: "openai" as const, id: "openai:gpt-6.1-sol" },
      ];
      modelsByProviderMock.mockReturnValue({ openai: models });
      const client = findClient(clientId);
      const serverInputs = firstConnectionSetupInputs({
        client,
        requestedPlatform: "linux",
        baseUrl: serverBaseUrl,
        urlGatewayId: null,
        urlProviderId: null,
        organization,
        shownProviders: getConnectableProviders(organization),
        permissions: grants.permissions as never,
        scopedCapabilities: [...grants.scoped],
        request: { exclude: null, gateway: null, plugins: null },
        defaultGatewayId: DEFAULT_GATEWAY,
        gateways: [...gateways],
        llmProxyId: "p1",
        skillNames: { data: skills, total: skills.length },
        plugins: plugins as never,
        availableKeys: keys,
        models,
      });
      if (clientId === "pi") expect(serverInputs).toBeNull();
      else expect(serverInputs).not.toBeNull();

      renderPanel({
        client,
        mcpGateways: [...gateways],
        // ConnectionFlow's choice: the admin default before the member's own.
        mcpGatewayId: ADMIN_GATEWAY,
        llmProxyId: "p1",
        shownProviders: getConnectableProviders(organization),
        baseUrl: browserBaseUrl,
        skillsEnabled: true,
        pluginsEnabled: clientId !== "pi",
      });

      await waitFor(() => expect(createSetupMock).toHaveBeenCalledTimes(1));
      if (clientId === "pi") {
        expect(createSetupMock).toHaveBeenCalledWith(
          expect.objectContaining({
            provider: "openai",
            model: "openai:gpt-6.1-sol",
          }),
        );
        return;
      }
      const serverKey = connectionSetupInputsKey(
        serverInputs as ConnectionSetupInputs,
      );
      expect(createSetupMock.mock.calls[0][0]).toEqual(
        connectionSetupBody(serverKey),
      );
      // The page matches the seeded setup by the key's digest: the digest of
      // the payload it sent equals the server's.
      const browserKey = connectionSetupInputsKey({
        ...(serverInputs as ConnectionSetupInputs),
        ...keyFields(createSetupMock.mock.calls[0][0]),
      });
      expect(connectionSetupKeyDigest(browserKey)).toBe(
        connectionSetupKeyDigest(serverKey),
      );
    },
  );

  it("takes a setup the server prepared for its first payload, and prepares none", async () => {
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams(
        `clientId=claude-code&platform=macos&connectRequest=${REQUEST_ID}`,
      ) as ReturnType<typeof useSearchParams>,
    );
    // Learn the page's first payload key from one load.
    renderPanel();
    await waitFor(() => expect(createSetupMock).toHaveBeenCalledTimes(1));
    const body = createSetupMock.mock.calls[0][0];
    const inputsKey = connectionSetupInputsKey({
      clientId: body.clientId,
      platform: body.platform,
      baseUrl: body.baseUrl,
      gatewayId: body.mcpGatewayId ?? null,
      proxyId: body.llmProxyId ?? null,
      provider: body.provider ?? null,
      proxyAuth: body.proxyAuth ?? null,
      primaryKeyIds: null,
      providerKeyId: body.providerApiKeyId ?? null,
      model: body.model ?? null,
      skillIds: body.skills?.skillIds ?? null,
      pluginIds: body.pluginIds ?? null,
    });
    cleanup();
    createSetupMock.mockClear();

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    markShellSeeded(queryClient);
    queryClient.setQueryData(connectionSetupSeedQueryKey(REQUEST_ID), {
      keyDigest: connectionSetupKeyDigest(inputsKey),
      id: "server-setup",
      creditWarning: { kind: "insufficient_balance", keyName: "Anthropic" },
    });
    render(<ConnectCommandPanel {...renderPanelProps()} />, {
      wrapper: ({ children }) => (
        <QueryClientProvider client={queryClient}>
          {children}
        </QueryClientProvider>
      ),
    });
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(createSetupMock).not.toHaveBeenCalled();
    // The seeded setup stands in for the page's own: its warning shows and
    // the status reads ready. It is taken once, so it leaves the cache.
    expect(screen.getByTestId("connection-credit-warning")).toBeVisible();
    expect(screen.getByTestId("connect-command-status")).toHaveTextContent(
      "Setup command ready",
    );
    expect(
      queryClient.getQueryData(connectionSetupSeedQueryKey(REQUEST_ID)),
    ).toBeUndefined();
  });

  it("prepares its own setup when the seeded one is not from this document's render", async () => {
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams(
        `clientId=claude-code&platform=macos&connectRequest=${REQUEST_ID}`,
      ) as ReturnType<typeof useSearchParams>,
    );
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    // A seed left from an earlier document of this URL: not this render's.
    queryClient.setQueryData(connectionSetupSeedQueryKey(REQUEST_ID), {
      keyDigest: "0123456789abcdef",
      id: "old-setup",
    });
    render(<ConnectCommandPanel {...renderPanelProps()} />, {
      wrapper: ({ children }) => (
        <QueryClientProvider client={queryClient}>
          {children}
        </QueryClientProvider>
      ),
    });

    await waitFor(() => expect(createSetupMock).toHaveBeenCalledTimes(1));
  });
});

/** The payload fields a setup body carries, as the page's key names them. */
function keyFields(body: {
  clientId: string;
  platform?: string;
  baseUrl: string;
  mcpGatewayId?: string;
  llmProxyId?: string;
  provider?: string;
  proxyAuth?: string;
  providerApiKeyId?: string;
  model?: string;
  skills?: { skillIds?: string[] };
  pluginIds?: string[];
}): Partial<ConnectionSetupInputs> {
  return {
    clientId: body.clientId as ConnectionSetupInputs["clientId"],
    platform: body.platform as ConnectionSetupInputs["platform"],
    baseUrl: body.baseUrl,
    gatewayId: body.mcpGatewayId ?? null,
    proxyId: body.llmProxyId ?? null,
    proxyAuth: (body.proxyAuth ?? null) as ConnectionSetupInputs["proxyAuth"],
    providerKeyId: body.providerApiKeyId ?? null,
    model: body.model ?? null,
    skillIds: body.skills?.skillIds ?? null,
    pluginIds: body.pluginIds ?? null,
  };
}

describe("connectionSetupKeyDigest", () => {
  it("is stable for a key and differs when one selected skill differs", () => {
    const ids = Array.from({ length: 1100 }, (_, i) => `skill-${i}`);
    const key = JSON.stringify({ skillIds: ids });
    expect(connectionSetupKeyDigest(key)).toBe(connectionSetupKeyDigest(key));
    expect(connectionSetupKeyDigest(key)).toMatch(/^[0-9a-f]{16}$/);
    expect(
      connectionSetupKeyDigest(
        JSON.stringify({ skillIds: [...ids.slice(0, -1), "skill-x"] }),
      ),
    ).not.toBe(connectionSetupKeyDigest(key));
  });
});

/** The user's plugin grants: `use` on `usable`, `read` alone on `readOnly`. */
function pluginGrants(
  usable: string[],
  { readOnly = [] }: { readOnly?: string[] } = {},
) {
  const grant = (scope: string, action: "read" | "use") => ({
    organizationId: "org-1",
    resource: "plugin" as const,
    scope,
    action,
  });
  vi.mocked(useScopedCapabilities).mockReturnValue({
    data: [
      ...usable.flatMap((scope) => [grant(scope, "read"), grant(scope, "use")]),
      ...readOnly.map((scope) => grant(scope, "read")),
    ],
    isPending: false,
  } as unknown as ReturnType<typeof useScopedCapabilities>);
}
