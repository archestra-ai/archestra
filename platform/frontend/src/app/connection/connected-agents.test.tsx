import {
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  within,
} from "@testing-library/react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  type MockInstance,
  vi,
} from "vitest";
import type { ConnectManifest } from "@/lib/connect-program.query";
import type { ConnectedClient } from "@/lib/connected-client.query";
import { ClientIcon } from "./client-icon";
import { CONNECT_CLIENTS } from "./clients";
import type { ConnectPageData } from "./connect-page-data";
import {
  DisconnectLine,
  ManageAgents,
  NewSetupReport,
  useConnectedAgents,
} from "./connected-agents";

const mockUseConnectedClients = vi.fn();
const mockDisconnect = vi.fn();
const mockUseDisconnectReference = vi.fn();
const mockUseConnectManifest = vi.fn();

vi.mock("@/lib/connected-client.query", () => ({
  useConnectedClients: () => mockUseConnectedClients(),
  useDisconnectConnectedClient: () => ({
    mutate: mockDisconnect,
    isPending: false,
  }),
  useDisconnectReference: () => mockUseDisconnectReference(),
}));
// What the deployment says about the `archestra` program: no answer, so
// today's commands, unless a test says otherwise.
vi.mock("@/lib/connect-program.query", () => ({
  useConnectManifest: () => mockUseConnectManifest(),
}));

beforeEach(() => {
  mockUseConnectManifest.mockReturnValue({ data: undefined });
});

const WINDOWS_BROWSER =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36";
const LINUX_BROWSER = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36";
const MAC_BROWSER =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15";
let systemSpy: MockInstance | undefined;
/** The browser tells this system. */
function onSystem(userAgent: string) {
  systemSpy ??= vi.spyOn(window.navigator, "userAgent", "get");
  systemSpy.mockReturnValue(userAgent);
}
afterEach(() => {
  systemSpy?.mockRestore();
  systemSpy = undefined;
  for (const frame of document.querySelectorAll("iframe")) frame.remove();
});
const disconnectButton = () =>
  screen.queryByRole("link", { name: "Disconnect on this computer" });

const DAY_MS = 24 * 60 * 60 * 1000;
const daysAgo = (n: number) => new Date(Date.now() - n * DAY_MS).toISOString();

function record(overrides: Partial<ConnectedClient>): ConnectedClient {
  return {
    clientId: "claude-code",
    name: "Claude Code",
    lastConnectedAt: daysAgo(1),
    deviceNames: [],
    lastSeenAt: null,
    ...overrides,
  };
}

const TOOLS_DONE = { part: "tools", label: "Tools", state: "done" } as const;
const PLUGINS_STEP = {
  part: "plugins",
  label: "Plugins",
  state: "needs_step",
  detail: "Run /plugin in Claude Code to install them.",
} as const;
const SIGN_IN_HOW_TO = "Start claude, run /mcp, pick the gateway and sign in.";

/** One agent's row in the Manage dialog. */
function agentRow(label: string): HTMLElement {
  return screen
    .getByText(label, { selector: "div" })
    .closest("li") as HTMLElement;
}

const data = {
  appName: "Acme",
  baseUrl: "http://localhost:3000/v1",
  clients: CONNECT_CLIENTS,
  featuredClients: [],
  footprintFor: () => ({ skillsInstalled: 0 }),
} as unknown as ConnectPageData;

describe("useConnectedAgents", () => {
  it("brands native Pi OAuth records without merging their disconnect identities", () => {
    mockUseConnectedClients.mockReturnValue({
      data: [
        record({ clientId: "oauth:pi-first", name: "pi" }),
        record({ clientId: "oauth:pi-second", name: " PI " }),
        record({ clientId: "oauth:other", name: "pine" }),
      ],
    });
    const { agents } = renderHook(() => useConnectedAgents()).result.current;
    expect(agents.map((agent) => agent.client.id)).toEqual([
      "oauth:pi-first",
      "oauth:pi-second",
      "oauth:other",
    ]);
    for (const agent of agents) render(<ClientIcon client={agent.client} />);
    expect(screen.getAllByRole("img", { name: "Pi logo" })).toHaveLength(2);
    expect(agents[2].client.label).toBe("pine");
    expect(agents[0].client.mcp).toEqual(
      CONNECT_CLIENTS.find((client) => client.id === "generic")?.mcp,
    );
  });

  it("marks the newest connect that has traffic, not a silent setup", () => {
    mockUseConnectedClients.mockReturnValue({
      data: [
        // Newest, but never seen: the setup may have failed.
        record({ clientId: "codex", lastConnectedAt: daysAgo(0) }),
        record({ clientId: "claude-code", lastSeenAt: daysAgo(0) }),
        record({
          clientId: "cursor",
          lastConnectedAt: daysAgo(5),
          lastSeenAt: daysAgo(1),
        }),
      ],
    });

    const { result } = renderHook(() => useConnectedAgents());

    expect(result.current.agents.map((a) => a.clientId)).toEqual([
      "codex",
      "claude-code",
      "cursor",
    ]);
    expect(result.current.lastConnected?.clientId).toBe("claude-code");
  });

  it("keeps an agent no app lists, under the name it signed in with", () => {
    mockUseConnectedClients.mockReturnValue({
      data: [
        record({
          clientId: "oauth:https://hermes.example/client",
          name: "Hermes Agent",
        }),
      ],
    });

    const { result } = renderHook(() => useConnectedAgents());

    expect(result.current.agents).toHaveLength(1);
    expect(result.current.agents[0].client).toMatchObject({
      id: "oauth:https://hermes.example/client",
      label: "Hermes Agent",
    });
  });

  it("never marks an agent that is disconnected on its computer", () => {
    mockUseConnectedClients.mockReturnValue({
      data: [
        record({
          clientId: "codex",
          lastSeenAt: daysAgo(0),
          disconnectedAt: daysAgo(0),
        }),
        record({ clientId: "cursor", lastSeenAt: daysAgo(2) }),
      ],
    });

    const { result } = renderHook(() => useConnectedAgents());

    expect(result.current.agents.map((a) => a.clientId)).toEqual([
      "codex",
      "cursor",
    ]);
    expect(result.current.lastConnected?.clientId).toBe("cursor");
  });

  it("marks nothing when no agent was ever seen", () => {
    mockUseConnectedClients.mockReturnValue({ data: [record({})] });

    const { result } = renderHook(() => useConnectedAgents());

    expect(result.current.lastConnected).toBeNull();
  });
});

describe("ManageAgents", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockUseDisconnectReference.mockReturnValue({ data: null });
  });

  it("lists each agent's activity and disconnects one", () => {
    mockUseConnectedClients.mockReturnValue({
      data: [
        record({
          clientId: "claude-code",
          lastSeenAt: daysAgo(0),
          deviceNames: ["work-laptop"],
        }),
        record({ clientId: "codex", lastSeenAt: daysAgo(10) }),
        record({ clientId: "cursor" }),
      ],
    });
    const { agents } = renderHook(() => useConnectedAgents()).result.current;

    render(<ManageAgents data={data} agents={agents} />);
    fireEvent.click(screen.getByRole("button", { name: "Manage" }));

    expect(screen.getByText(/on work-laptop/)).toBeInTheDocument();
    expect(screen.getByText(/^Active/)).toBeInTheDocument();
    expect(
      screen.getByText(/^No activity in 7 days, last/),
    ).toBeInTheDocument();
    expect(
      screen.getByText("No activity in the last 30 days"),
    ).toBeInTheDocument();

    fireEvent.click(screen.getAllByRole("button", { name: "Disconnect" })[1]);
    expect(
      screen.getByText(/disconnect\.md\?client=codex/),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Revoke access" }));
    expect(mockDisconnect).toHaveBeenCalledWith("codex");
  });

  it("says where an agent is disconnected, and Forget revokes it at once", () => {
    mockUseConnectedClients.mockReturnValue({
      data: [
        record({
          clientId: "claude-code",
          deviceNames: ["work-laptop", "home-mac"],
          lastSeenAt: daysAgo(0),
          parts: [TOOLS_DONE],
          signIn: { state: "done" },
          disconnectedAt: daysAgo(0),
        }),
        record({ clientId: "codex", disconnectedAt: daysAgo(3) }),
        record({ clientId: "cursor", deviceNames: ["work-laptop"] }),
      ],
    });
    const { agents } = renderHook(() => useConnectedAgents()).result.current;

    render(<ManageAgents data={data} agents={agents} />);
    fireEvent.click(screen.getByRole("button", { name: "Manage" }));

    // The line stands in for when it was connected, its activity and its parts.
    const claude = within(agentRow("Claude Code"));
    expect(
      claude.getByText(
        "Disconnected on work-laptop, home-mac. It can connect again without approval.",
      ),
    ).toBeInTheDocument();
    expect(claude.queryByText(/^Connected/)).toBeNull();
    expect(claude.queryByText(/^Active/)).toBeNull();
    expect(claude.queryByText("Tools")).toBeNull();
    expect(claude.queryByRole("button", { name: "Disconnect" })).toBeNull();
    // A setup that named no computer.
    expect(
      within(agentRow("Codex CLI")).getByText(
        "Disconnected. It can connect again without approval.",
      ),
    ).toBeInTheDocument();
    // A connected one keeps its line and its button.
    const cursor = within(agentRow("Cursor"));
    expect(
      cursor.getByText(/^Connected .* on work-laptop$/),
    ).toBeInTheDocument();
    expect(cursor.queryByRole("button", { name: "Forget" })).toBeNull();
    expect(
      cursor.getByRole("button", { name: "Disconnect" }),
    ).toBeInTheDocument();

    // Nothing of it is left on the computer: no cleanup steps, no dialog.
    fireEvent.click(claude.getByRole("button", { name: "Forget" }));
    expect(mockDisconnect).toHaveBeenCalledExactlyOnceWith("claude-code");
    expect(screen.getByText("Manage connected agents")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Revoke access" })).toBeNull();
  });

  it("shows nothing without connected agents", () => {
    const { container } = render(<ManageAgents data={data} agents={[]} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("shows what the program reported of each newest setup, with the sign-in done or still to do", () => {
    mockUseConnectedClients.mockReturnValue({
      data: [
        record({
          clientId: "claude-code",
          parts: [TOOLS_DONE, PLUGINS_STEP],
          signIn: { state: "needed", howTo: SIGN_IN_HOW_TO },
        }),
        // A failed sign-in with no way given: the app's name says where.
        record({ clientId: "codex", signIn: { state: "failed" } }),
        record({
          clientId: "cursor",
          parts: [TOOLS_DONE],
          signIn: { state: "done" },
        }),
        // Nothing reported: as before.
        record({ clientId: "opencode" }),
      ],
    });
    const { agents } = renderHook(() => useConnectedAgents()).result.current;
    render(<ManageAgents data={data} agents={agents} />);
    fireEvent.click(screen.getByRole("button", { name: "Manage" }));

    const claude = agentRow("Claude Code");
    expect(within(claude).getByText("Tools").parentElement).toHaveTextContent(
      "ToolsConnected",
    );
    expect(within(claude).getByText("Plugins").parentElement).toHaveTextContent(
      `PluginsNeeds a step${PLUGINS_STEP.detail}`,
    );
    expect(
      within(claude).getByText("MCP gateway").parentElement,
    ).toHaveTextContent(`MCP gatewaySign-in needed${SIGN_IN_HOW_TO}`);
    expect(
      within(agentRow("Codex CLI")).getByText("MCP gateway").parentElement,
    ).toHaveTextContent("Sign-in neededSign in to it in Codex CLI.");
    const cursor = agentRow("Cursor");
    expect(within(cursor).getByText("Tools")).toBeVisible();
    // A sign-in that is done is a row too: every part has its state.
    expect(
      within(cursor).getByText("MCP gateway").parentElement,
    ).toHaveTextContent("MCP gatewaySigned in");
    expect(within(agentRow("OpenCode")).queryAllByRole("listitem")).toEqual([]);
  });

  /** Opens the Disconnect dialog for Claude Code, set up by the program. */
  function disconnectClaudeCode() {
    mockUseConnectManifest.mockReturnValue({ data: programManifest() });
    mockUseConnectedClients.mockReturnValue({
      data: [record({ clientId: "claude-code" })],
    });
    const { agents } = renderHook(() => useConnectedAgents()).result.current;

    render(<ManageAgents data={data} agents={agents} />);
    fireEvent.click(screen.getByRole("button", { name: "Manage" }));
    fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
  }

  it("gives Claude Code archestra disconnect where the archestra program sets it up", () => {
    onSystem(MAC_BROWSER);
    disconnectClaudeCode();

    // On a Mac the command is the only way: the program opens no links there.
    expect(disconnectButton()).toBeNull();
    expect(
      screen.getByText(
        "If Claude Code won't run it, run this in a terminal yourself:",
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText("archestra disconnect claude-code"),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "The command removes the setup from this computer only. It needs the Acme CLI, which archestra connect installs.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/startup-guard/)).toBeNull();
    // The cleanup prompt and Revoke access stay as they are.
    expect(
      screen.getByText(/disconnect\.md\?client=claude-code and disconnect/),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Revoke access" }));
    expect(mockDisconnect).toHaveBeenCalledWith("claude-code");
  });

  it("offers Disconnect on this computer beside the command, on Windows and Linux", () => {
    for (const system of [WINDOWS_BROWSER, LINUX_BROWSER]) {
      onSystem(system);
      disconnectClaudeCode();

      expect(
        screen.getByText(
          "If Claude Code won't run it, disconnect it yourself:",
        ),
      ).toBeInTheDocument();
      expect(disconnectButton()).toHaveAttribute(
        "href",
        "archestra://disconnect?app=claude-code",
      );
      expect(
        screen.getByText(
          "Your browser asks to open Acme. A terminal window asks you to confirm.",
        ),
      ).toBeInTheDocument();
      // The command stays, as the other way.
      expect(
        screen.getByText("Or run this in a terminal:"),
      ).toBeInTheDocument();
      expect(
        screen.getByText("archestra disconnect claude-code"),
      ).toBeInTheDocument();
      expect(screen.queryByText(/^Nothing opened\?/)).toBeNull();

      // No question of the page's own: the program asks in its window. The
      // dialog stays, and access stays until Revoke access.
      fireEvent.click(disconnectButton() as HTMLElement);
      expect(
        screen.getByText("Nothing opened? Run the command below."),
      ).toBeInTheDocument();
      expect(
        [...document.querySelectorAll("iframe")].map((frame) =>
          frame.getAttribute("src"),
        ),
      ).toEqual(["archestra://disconnect?app=claude-code"]);
      expect(
        screen.getByRole("dialog", { name: "Disconnect Claude Code" }),
      ).toBeInTheDocument();
      expect(mockDisconnect).not.toHaveBeenCalled();

      cleanup();
      for (const frame of document.querySelectorAll("iframe")) frame.remove();
    }
  });
});

describe("NewSetupReport", () => {
  it("shows the program's report of the new setup, not the one there was when the card opened", () => {
    const earlier = record({
      clientId: "claude-code",
      parts: [TOOLS_DONE],
      reportedAt: daysAgo(3),
    });
    mockUseConnectedClients.mockReturnValue({ data: [earlier] });
    const view = render(
      <NewSetupReport clientId="claude-code" app="Claude Code" />,
    );
    expect(screen.queryByText("Tools")).toBeNull();

    mockUseConnectedClients.mockReturnValue({
      data: [
        {
          ...earlier,
          parts: [TOOLS_DONE, PLUGINS_STEP],
          signIn: { state: "needed", howTo: SIGN_IN_HOW_TO },
          reportedAt: daysAgo(0),
        },
      ],
    });
    view.rerender(<NewSetupReport clientId="claude-code" app="Claude Code" />);
    expect(screen.getByText("Plugins")).toBeVisible();
    expect(screen.getByText("Sign-in needed")).toBeVisible();
  });

  it("shows the first report of an app that had none", () => {
    mockUseConnectedClients.mockReturnValue({ data: [] });
    const view = render(<NewSetupReport clientId="codex" app="Codex CLI" />);
    mockUseConnectedClients.mockReturnValue({
      data: [
        record({
          clientId: "codex",
          parts: [TOOLS_DONE],
          reportedAt: daysAgo(0),
        }),
      ],
    });
    view.rerender(<NewSetupReport clientId="codex" app="Codex CLI" />);
    expect(screen.getByText("Tools")).toBeVisible();
  });
});

describe("The Disconnect dialog's terminal command", () => {
  beforeEach(() => {
    mockUseDisconnectReference.mockReturnValue({ data: null });
  });

  const howItWorks = (id: string) => {
    const picked = CONNECT_CLIENTS.find((c) => c.id === id);
    if (!picked) throw new Error(`${id} client missing`);
    render(<DisconnectLine data={data} picked={picked} agents={[]} />);
    fireEvent.click(screen.getByRole("button", { name: "How it works" }));
  };

  it("is archestra disconnect for Claude Code before it is connected, too", () => {
    onSystem(LINUX_BROWSER);
    mockUseConnectManifest.mockReturnValue({ data: programManifest() });
    howItWorks("claude-code");
    expect(
      screen.getByText("archestra disconnect claude-code"),
    ).toBeInTheDocument();
    expect(disconnectButton()).toHaveAttribute(
      "href",
      "archestra://disconnect?app=claude-code",
    );
    expect(screen.queryByText(/startup-guard/)).toBeNull();
  });

  it("keeps the command alone with a program too old to open links", () => {
    onSystem(WINDOWS_BROWSER);
    // The deployment still takes it; it predates the links.
    mockUseConnectManifest.mockReturnValue({
      data: programManifest({
        programVersion: "0.1.9",
        minProgramVersion: "0.1.0",
        apps: [
          { ...programManifest().apps[0], minProgramVersion: null },
          programManifest().apps[1],
        ],
      }),
    });
    howItWorks("claude-code");
    expect(
      screen.getByText("archestra disconnect claude-code"),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "If Claude Code won't run it, run this in a terminal yourself:",
      ),
    ).toBeInTheDocument();
    expect(disconnectButton()).toBeNull();
  });

  it.each([
    [
      "the served program is older than the plan needs",
      { programVersion: "0.1.9" },
    ],
    ["the deployment serves no program", { programVersion: null }],
    [
      "the deployment has no plan for the app",
      {
        apps: [{ ...programManifest().apps[0], hasPlan: false }],
      },
    ],
  ])("keeps today's command when %s", (_, overrides) => {
    mockUseConnectManifest.mockReturnValue({
      data: programManifest(overrides),
    });
    howItWorks("claude-code");
    expect(screen.getByText(/claude-startup-guard\.sh/)).toBeInTheDocument();
    expect(screen.queryByText(/archestra disconnect/)).toBeNull();
    expect(disconnectButton()).toBeNull();
  });

  it("keeps today's command for an app the program does not set up", () => {
    onSystem(LINUX_BROWSER);
    mockUseConnectManifest.mockReturnValue({ data: programManifest() });
    howItWorks("codex");
    expect(screen.getByText(/codex-startup-guard\.sh/)).toBeInTheDocument();
    expect(screen.queryByText(/archestra disconnect/)).toBeNull();
    expect(disconnectButton()).toBeNull();
  });
});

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
    revision: hasPlan ? 1 : 0,
    minProgramVersion: hasPlan ? "0.2.0" : null,
    command: null,
    detect: [],
    footprint: [],
    quitsApp: false,
  });
  return {
    format: 1,
    deploymentId: null,
    appName: "Acme",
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
    apps: [app("claude-code", true), app("codex", false)],
    ...overrides,
  };
}

describe("DisconnectLine", () => {
  beforeEach(() => {
    mockUseDisconnectReference.mockReturnValue({ data: null });
  });

  const client = (id: string) => {
    const found = CONNECT_CLIENTS.find((c) => c.id === id);
    if (!found) throw new Error(`${id} client missing`);
    return found;
  };

  it("shows the symmetric local cleanup command for ChatGPT", () => {
    render(
      <DisconnectLine data={data} picked={client("chatgpt")} agents={[]} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "How it works" }));
    expect(screen.getByText("Clean up this computer")).toBeVisible();
    expect(
      screen.getByText(
        /if \[ -f "\$HOME\/\.archestra\/codex-startup-guard\.sh" \]/,
      ),
    ).toBeVisible();
    expect(screen.getByText(/disconnect\.md\?client=chatgpt/)).toBeVisible();
    expect(
      screen.getByText(/ChatGPT desktop and Codex share local settings/),
    ).toBeVisible();
    expect(
      screen.getByText(/Other MCP connections are left in place/),
    ).toBeVisible();
    expect(screen.queryByText(/added no local provider/)).toBeNull();
  });

  it("explains disconnecting before anything is connected", () => {
    render(
      <DisconnectLine data={data} picked={client("claude-code")} agents={[]} />,
    );
    expect(
      screen.getByText(/You can disconnect at any time/),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Manage" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "How it works" }));

    // Shows the agent picked on the page, with no picker of its own.
    expect(
      screen.getByRole("heading", { name: "Disconnect Claude Code" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(
      screen.getByText(/disconnect\.md\?client=claude-code/),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "Once it's connected, open Manage on this page, press Disconnect, then Revoke access.",
      ),
    ).toBeInTheDocument();
  });

  it("gives the generic client the prompt for any agent", () => {
    render(
      <DisconnectLine data={data} picked={client("generic")} agents={[]} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "How it works" }));
    expect(
      screen.getByText(
        "Read http://localhost:3000/disconnect.md and disconnect this agent from Acme.",
      ),
    ).toBeInTheDocument();
  });

  it("offers Pi's ownership-aware disconnect command instead of a shell-profile guard path", () => {
    render(<DisconnectLine data={data} picked={client("pi")} agents={[]} />);
    fireEvent.click(screen.getByRole("button", { name: "How it works" }));
    expect(screen.getByText("arcpi --disconnect")).toBeInTheDocument();
    expect(screen.queryByText(/pi.*startup-guard/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show details" }));
    expect(
      screen.getByText(
        "Shared skills association (shared marketplace files are preserved)",
      ),
    ).toBeInTheDocument();
  });

  it("gives Kilo Code its own cleanup prompt", () => {
    render(<DisconnectLine data={data} picked={client("kilo")} agents={[]} />);
    fireEvent.click(screen.getByRole("button", { name: "How it works" }));
    expect(
      screen.getByText(
        "Read http://localhost:3000/disconnect.md?client=kilo and disconnect Kilo Code from Acme.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/MCP Client Tool node/)).toBeNull();
  });

  it("puts the disconnect reference into the cleanup prompt", () => {
    mockUseDisconnectReference.mockReturnValue({ data: "cdr1_abc_REFERENCE" });
    render(<DisconnectLine data={data} picked={client("kilo")} agents={[]} />);
    fireEvent.click(screen.getByRole("button", { name: "How it works" }));
    expect(
      screen.getByText(
        "Read http://localhost:3000/disconnect.md?client=kilo&ref=cdr1_abc_REFERENCE and disconnect Kilo Code from Acme.",
      ),
    ).toBeInTheDocument();
  });

  it("gives Cursor a prompt, and one command for when Cursor cannot run it, as the other apps get", () => {
    render(
      <DisconnectLine data={data} picked={client("cursor")} agents={[]} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "How it works" }));
    expect(
      screen.getByText(/disconnect\.md\?client=cursor and disconnect Cursor/),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "If Cursor won't run it, run this in a terminal yourself (macOS or Linux):",
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        `if [ -f "$HOME/.cursor/archestra/disconnect.cjs" ]; then node "$HOME/.cursor/archestra/disconnect.cjs" --wait; else printf '%s\\n' 'No local cleanup script remains.'; fi`,
      ),
    ).toBeInTheDocument();
    // The prompt is the whole cleanup: nothing tells the person to run a
    // command after it.
    expect(screen.queryByText(/Then quit Cursor/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Show details" }));
    expect(
      screen.getByText("~/.cursor/hooks.json (Guardrails hooks)"),
    ).toBeInTheDocument();
  });

  it("lists what gets removed only when asked", () => {
    render(
      <DisconnectLine data={data} picked={client("claude-code")} agents={[]} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "How it works" }));
    expect(screen.queryByText(/MCP server entry/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show details" }));
    expect(screen.getByText(/MCP server entry/)).toBeInTheDocument();
  });

  it("offers Manage once something is connected, and How it works inside it", () => {
    mockUseConnectedClients.mockReturnValue({
      data: [record({ clientId: "codex" }), record({ clientId: "cursor" })],
    });
    const { agents } = renderHook(() => useConnectedAgents()).result.current;
    render(
      <DisconnectLine
        data={data}
        picked={client("claude-code")}
        agents={agents}
      />,
    );
    expect(screen.getByText(/2 connected/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "How it works" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Manage" }));
    expect(screen.getByText("Manage connected agents")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "How it works" }));
    expect(
      screen.getByRole("heading", { name: "Disconnect Claude Code" }),
    ).toBeInTheDocument();
  });

  it("counts only the agents that are connected, and keeps Manage for one that is disconnected", () => {
    const line = (records: ConnectedClient[]) => {
      cleanup();
      mockUseConnectedClients.mockReturnValue({ data: records });
      const { agents } = renderHook(() => useConnectedAgents()).result.current;
      return render(
        <DisconnectLine
          data={data}
          picked={client("claude-code")}
          agents={agents}
        />,
      ).container.textContent;
    };
    const disconnected = record({
      clientId: "codex",
      disconnectedAt: daysAgo(0),
    });

    expect(line([disconnected, record({ clientId: "cursor" })])).toBe(
      "You can disconnect at any time · 1 connected · Manage",
    );
    expect(line([disconnected])).toBe(
      "You can disconnect at any time · Manage",
    );
    fireEvent.click(screen.getByRole("button", { name: "Manage" }));
    expect(
      within(agentRow("Codex CLI")).getByRole("button", { name: "Forget" }),
    ).toBeInTheDocument();
  });
});
