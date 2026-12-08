import {
  archestraApiClient,
  type McpDeploymentStatusEntry,
} from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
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
import { useHasPermissions, useSession } from "@/lib/auth/auth.query";
import websocketService from "@/lib/websocket/websocket";
import type { McpLogsInstall } from "./mcp-logs-dialog";
import {
  McpServerConsole,
  type McpServerConsoleTab,
} from "./mcp-server-console";

vi.mock("@/lib/auth/auth.query");

// xterm needs a real layout engine: stand in a terminal that only reports a
// usable grid, since these tests cover the session's states, not rendering.
vi.mock("@xterm/xterm", () => ({
  Terminal: class Terminal {
    options = {};
    textarea = document.createElement("textarea");
    loadAddon() {}
    open() {}
    dispose() {}
    blur() {}
    clearSelection() {}
    attachCustomKeyEventHandler() {}
    onResize() {}
    onData() {}
    write() {}
  },
}));
vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class FitAddon {
    fit() {}
    proposeDimensions() {
      return { cols: 80, rows: 24 };
    }
  },
}));
vi.mock("@xterm/xterm/css/xterm.css", () => ({}));

// The websocket is the process boundary for logs and the shell: record each
// subscription so a test can push server messages through it.
const wsHandlers = vi.hoisted(
  () => new Map<string, Set<(message: unknown) => void>>(),
);
vi.mock("@/lib/websocket/websocket", () => ({
  default: {
    connect: vi.fn(),
    isConnected: () => true,
    send: vi.fn(),
    onConnectionChange: vi.fn(() => () => {}),
    subscribe: vi.fn((type: string, handler: (message: unknown) => void) => {
      const handlers = wsHandlers.get(type) ?? new Set();
      handlers.add(handler);
      wsHandlers.set(type, handlers);
      return () => handlers.delete(handler);
    }),
  },
}));

const API_ORIGIN = "http://localhost:9000";
const inspect = vi.fn(() => HttpResponse.json({ tools: [] }));
const server = setupServer(
  http.post(`${API_ORIGIN}/api/mcp_server/:id/inspect`, inspect),
);

const originalScrollIntoView = Element.prototype.scrollIntoView;
const originalResizeObserver = globalThis.ResizeObserver;

beforeAll(() => {
  // jsdom doesn't implement scrollIntoView, which the switcher's list calls.
  Element.prototype.scrollIntoView = vi.fn();
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  server.listen({ onUnhandledRequest: "bypass" });
  archestraApiClient.setConfig({ baseUrl: API_ORIGIN });
});
beforeEach(() => {
  wsHandlers.clear();
  vi.mocked(websocketService.send).mockClear();
  inspect.mockClear();
  vi.mocked(useSession).mockReturnValue({
    data: { user: { email: "me@example.com" } },
  } as ReturnType<typeof useSession>);
  vi.mocked(useHasPermissions).mockReturnValue({
    data: true,
  } as ReturnType<typeof useHasPermissions>);
});
afterEach(() => server.resetHandlers());
afterAll(() => {
  Element.prototype.scrollIntoView = originalScrollIntoView;
  globalThis.ResizeObserver = originalResizeObserver;
  server.close();
  archestraApiClient.setConfig({ baseUrl: "" });
});

const MINE: McpLogsInstall = {
  id: "install-mine",
  name: "orbit-mine",
  ownerEmail: "me@example.com",
  teamDetails: null,
  scope: "personal",
  canUseCredential: true,
};
// Owned by a colleague but shared through a team the viewer belongs to —
// "or those shared with you" has to survive the Inspector's filter.
const SHARED: McpLogsInstall = {
  id: "install-shared",
  name: "orbit-shared",
  ownerEmail: "colleague@example.com",
  teamDetails: { teamId: "team-1", name: "Engineering" },
  scope: "team",
  canUseCredential: true,
};
const THEIRS: McpLogsInstall = {
  id: "install-theirs",
  name: "orbit-theirs",
  ownerEmail: "colleague@example.com",
  teamDetails: null,
  scope: "personal",
  canUseCredential: false,
};

const RUNNING: Record<string, McpDeploymentStatusEntry> = Object.fromEntries(
  [MINE, SHARED, THEIRS].map((i) => [
    i.id,
    { state: "running", message: "", error: null, podName: `${i.name}-0` },
  ]),
);

function renderConsole(
  tab: McpServerConsoleTab,
  installs: McpLogsInstall[] = [MINE, SHARED, THEIRS],
  options: {
    deploymentStatuses?: Record<string, McpDeploymentStatusEntry>;
    hasPods?: boolean;
  } = {},
) {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <McpServerConsole
        tab={tab}
        serverName="Orbit Tracker"
        installs={installs}
        deploymentStatuses={options.deploymentStatuses ?? RUNNING}
        initialServerId={null}
        hasPods={options.hasPods}
      />
    </QueryClientProvider>,
  );
}

async function openSwitcher() {
  await userEvent.click(
    await screen.findByRole("button", { name: /Switch connection/ }),
  );
  return screen.findByRole("listbox");
}

describe("McpServerConsole", () => {
  it("groups every connection by whose it is for pod logs", async () => {
    // Pod diagnostics read the deployment rather than authenticate as it, so
    // an installation admin must not lose sight of a colleague's pod.
    renderConsole("logs");
    const list = await openSwitcher();

    const group = (name: RegExp) => within(list).getByRole("group", { name });
    expect(group(/^Yours/)).toHaveTextContent("orbit-mine");
    expect(group(/^Teams & organization/)).toHaveTextContent("orbit-shared");
    expect(group(/^Other people's/)).toHaveTextContent("orbit-theirs");
  });

  it("offers the Inspector only connections the viewer may use", async () => {
    renderConsole("inspector");
    const list = await openSwitcher();

    expect(screen.getByText(/usable as you/).parentElement).toHaveTextContent(
      "2 of 3 usable as you",
    );
    expect(list).toHaveTextContent("orbit-mine");
    expect(list).toHaveTextContent("orbit-shared");
    expect(list).not.toHaveTextContent("orbit-theirs");
  });

  it("explains itself instead of inspecting when no connection is the viewer's", async () => {
    renderConsole("inspector", [THEIRS]);

    expect(
      await screen.findByText("No connection of yours to inspect"),
    ).toBeInTheDocument();
    await waitFor(() => expect(inspect).not.toHaveBeenCalled());
  });

  it("lists a remote server's tools without waiting for a pod", async () => {
    // A remote connection is an upstream URL: no deployment ever reports it
    // running, so the Inspector must connect straight away.
    const listTools = vi.fn(() =>
      HttpResponse.json({
        tools: [
          {
            name: "search_docs",
            description: "Search the documentation",
            inputSchema: { type: "object", properties: {} },
          },
        ],
      }),
    );
    server.use(
      http.post(`${API_ORIGIN}/api/mcp_server/:id/inspect`, listTools),
    );
    renderConsole("inspector", [MINE], {
      deploymentStatuses: {},
      hasPods: false,
    });

    expect((await screen.findAllByText("search_docs")).length).toBeGreaterThan(
      0,
    );
    expect(listTools).toHaveBeenCalled();
    expect(websocketService.send).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "subscribe_mcp_logs" }),
    );
    expect(screen.queryByText(/Pod is starting/)).toBeNull();
    expect(screen.queryByText("Starting")).toBeNull();
  });

  it.each([false, true])(
    "searches pod state only for local connections (hasPods=%s)",
    async (hasPods) => {
      const installs = Array.from({ length: 7 }, (_, index) => ({
        ...MINE,
        id: `install-${index}`,
        name: `orbit-${index}`,
      }));
      renderConsole("inspector", installs, {
        deploymentStatuses: {},
        hasPods,
      });
      const list = await openSwitcher();
      const search = screen.getByRole("combobox");
      await userEvent.type(search, "start");

      if (hasPods) {
        expect(within(list).getAllByRole("option")).toHaveLength(7);
      } else {
        expect(within(list).queryAllByRole("option")).toHaveLength(0);
        expect(list).toHaveTextContent("No connection matches");
      }

      await userEvent.clear(search);
      await userEvent.type(search, "orbit-3");
      expect(within(list).getAllByRole("option")).toHaveLength(1);
      expect(list).toHaveTextContent("orbit-3");
    },
  );

  it("omits pod metadata throughout the remote connection switcher", async () => {
    const deploymentStatuses = {
      [MINE.id]: {
        ...RUNNING[MINE.id],
        restartCount: 5,
        podAge: "2h",
      },
      [SHARED.id]: {
        ...RUNNING[SHARED.id],
        state: "failed" as const,
        message: "Pod crashed",
      },
    };
    renderConsole("inspector", [MINE, SHARED], {
      deploymentStatuses,
      hasPods: false,
    });
    const list = await openSwitcher();

    expect(list).toHaveTextContent("orbit-mine");
    expect(list).toHaveTextContent("Engineering team");
    expect(screen.queryByText(/5 restarts|up 2h|Pod crashed/)).toBeNull();
    expect(screen.queryByTitle("1 running")).toBeNull();
    expect(screen.queryByTitle("1 failed")).toBeNull();
    expect(within(list).queryByText("Failed")).toBeNull();
    expect(within(list).queryByText("2h")).toBeNull();
  });

  it("waits for a local server's pod before inspecting it", async () => {
    renderConsole("inspector", [MINE], { deploymentStatuses: {} });

    expect(await screen.findByText(/Pod is starting/)).toBeInTheDocument();
    await waitFor(() => expect(inspect).not.toHaveBeenCalled());
  });

  it("keeps the shell to people who manage installations", async () => {
    vi.mocked(useHasPermissions).mockReturnValue({
      data: false,
    } as ReturnType<typeof useHasPermissions>);
    renderConsole("debug", [MINE]);

    expect(
      await screen.findByText("Shell access is limited to installation admins"),
    ).toBeInTheDocument();
  });

  it("shows streamed log lines and counts them in the status bar", async () => {
    renderConsole("logs", [MINE]);

    await waitFor(() => expect(wsHandlers.get("mcp_logs")?.size).toBe(1));
    expect(websocketService.send).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "subscribe_mcp_logs",
        payload: expect.objectContaining({ serverId: MINE.id }),
      }),
    );
    act(() => {
      for (const handler of wsHandlers.get("mcp_logs") ?? []) {
        handler({
          type: "mcp_logs",
          payload: {
            serverId: MINE.id,
            logs: "booting\nlistening on :8080\nready\n",
            command: "kubectl logs -f orbit-mine",
          },
        });
      }
    });

    expect(await screen.findByText("listening on :8080")).toBeInTheDocument();
    const status = screen.getByText("lines").closest("footer");
    expect(status).toHaveTextContent(/3\s*lines/);
    expect(status).toHaveTextContent("kubectl logs -f orbit-mine");
  });
  describe("inspector on a hibernated server", () => {
    const HIBERNATED: Record<string, McpDeploymentStatusEntry> = {
      [MINE.id]: { state: "hibernated", message: "", error: null },
    };

    it("wakes the server and lists its tools once it answers", async () => {
      let answer: (() => void) | undefined;
      const listTools = vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            answer = () =>
              resolve(
                HttpResponse.json({
                  tools: [
                    {
                      name: "browser_click",
                      description: "Click on a web page",
                      inputSchema: { type: "object", properties: {} },
                    },
                  ],
                }),
              );
          }),
      );
      server.use(
        http.post(`${API_ORIGIN}/api/mcp_server/:id/inspect`, listTools),
      );
      renderConsole("inspector", [MINE], { deploymentStatuses: HIBERNATED });

      expect(await screen.findByText("Waking the server")).toBeInTheDocument();
      expect(screen.getByText("Waking server")).toBeInTheDocument();
      expect(screen.queryByText("Scaled down while idle")).toBeNull();
      expect(listTools).toHaveBeenCalledTimes(1);

      answer?.();
      expect(
        (await screen.findAllByText("browser_click")).length,
      ).toBeGreaterThan(0);
      expect(screen.queryByText("Waking the server")).toBeNull();
    });

    it("says why the wake failed and wakes again on Retry", async () => {
      const listTools = vi
        .fn()
        .mockImplementationOnce(() =>
          HttpResponse.json(
            {
              error: {
                message:
                  "orbit-mine cannot start until its image or configuration is fixed.",
                type: "api_conflict_error",
              },
            },
            { status: 409 },
          ),
        )
        .mockImplementation(() => HttpResponse.json({ tools: [] }));
      server.use(
        http.post(`${API_ORIGIN}/api/mcp_server/:id/inspect`, listTools),
      );
      renderConsole("inspector", [MINE], { deploymentStatuses: HIBERNATED });

      expect(
        await screen.findByText(
          "orbit-mine cannot start until its image or configuration is fixed.",
        ),
      ).toBeInTheDocument();

      await userEvent.click(screen.getByRole("button", { name: /Retry/ }));

      await waitFor(() => expect(listTools).toHaveBeenCalledTimes(2));
    });
  });

  describe("inspector requests across connections", () => {
    it("drops a slow wake's answer once another connection is selected", async () => {
      let answerMine: (() => void) | undefined;
      const tool = (name: string) => ({
        name,
        description: name,
        inputSchema: { type: "object", properties: {} },
      });
      server.use(
        http.post(`${API_ORIGIN}/api/mcp_server/:id/inspect`, ({ params }) =>
          params.id === MINE.id
            ? new Promise<Response>((resolve) => {
                answerMine = () =>
                  resolve(HttpResponse.json({ tools: [tool("mine_tool")] }));
              })
            : HttpResponse.json({ tools: [tool("shared_tool")] }),
        ),
      );
      renderConsole("inspector", [MINE, SHARED], {
        deploymentStatuses: {
          [MINE.id]: { state: "hibernated", message: "", error: null },
          [SHARED.id]: {
            state: "running",
            message: "",
            error: null,
            podName: "orbit-shared-0",
          },
        },
      });
      await screen.findByText("Waking the server");

      const list = await openSwitcher();
      await userEvent.click(
        within(list).getByRole("option", { name: /orbit-shared/ }),
      );
      expect(
        (await screen.findAllByText("shared_tool")).length,
      ).toBeGreaterThan(0);

      answerMine?.();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(screen.queryByText("mine_tool")).toBeNull();
      expect(screen.getAllByText("shared_tool").length).toBeGreaterThan(0);
    });
  });

  describe("shell on a hibernated server", () => {
    const HIBERNATED: Record<string, McpDeploymentStatusEntry> = {
      [MINE.id]: {
        state: "hibernated",
        message: "",
        error: null,
      },
    };
    const emit = (type: string, payload: Record<string, unknown>) =>
      act(() => {
        for (const handler of wsHandlers.get(type) ?? []) {
          handler({ type, payload: { serverId: MINE.id, ...payload } });
        }
      });
    const shellSubscribes = () =>
      vi
        .mocked(websocketService.send)
        .mock.calls.filter(([m]) => m.type === "subscribe_mcp_exec");

    it("opens the shell, which wakes the pod, instead of waiting for a tool call", async () => {
      renderConsole("debug", [MINE], { deploymentStatuses: HIBERNATED });

      await waitFor(() => expect(shellSubscribes()).toHaveLength(1));
      expect(shellSubscribes()[0][0]).toMatchObject({
        payload: { serverId: MINE.id },
      });
      expect(screen.queryByText("Scaled down while idle")).toBeNull();
    });

    it("shows the wake while the pod scales up, then connects on its own", async () => {
      renderConsole("debug", [MINE], { deploymentStatuses: HIBERNATED });
      await waitFor(() =>
        expect(wsHandlers.get("mcp_exec_waking")?.size).toBe(1),
      );

      emit("mcp_exec_waking", {});
      expect(await screen.findByText("Waking the server")).toBeInTheDocument();
      expect(screen.getByText("Waking server")).toBeInTheDocument();

      emit("mcp_exec_started", {
        command: "kubectl exec -it orbit-mine -- /bin/sh",
        podName: "orbit-mine-0",
      });
      await waitFor(() =>
        expect(screen.getByText("Connected")).toBeInTheDocument(),
      );
      expect(screen.queryByText("Waking the server")).toBeNull();
    });

    it("says why the wake failed and opens a new session on Try again", async () => {
      renderConsole("debug", [MINE], { deploymentStatuses: HIBERNATED });
      await waitFor(() =>
        expect(wsHandlers.get("mcp_exec_error")?.size).toBe(1),
      );

      emit("mcp_exec_error", {
        error: "orbit-tracker cannot start until its image is fixed.",
      });
      expect(
        await screen.findByText(
          "orbit-tracker cannot start until its image is fixed.",
        ),
      ).toBeInTheDocument();
      expect(shellSubscribes()).toHaveLength(1);

      await userEvent.click(screen.getByRole("button", { name: /Try again/ }));

      await waitFor(() => expect(shellSubscribes()).toHaveLength(2));
      expect(screen.queryByText(/cannot start until/)).toBeNull();
    });

    it("keeps the waking shell open while the pod passes through pending and running, then fails", async () => {
      const view = renderConsole("debug", [MINE], {
        deploymentStatuses: HIBERNATED,
      });
      await waitFor(() => expect(shellSubscribes()).toHaveLength(1));
      emit("mcp_exec_waking", {});
      await screen.findByText("Waking the server");

      const rerenderWith = (state: McpDeploymentStatusEntry["state"]) =>
        view.rerender(
          <QueryClientProvider client={new QueryClient()}>
            <McpServerConsole
              tab="debug"
              serverName="Orbit Tracker"
              installs={[MINE]}
              deploymentStatuses={{
                [MINE.id]: { state, message: "", error: null },
              }}
              initialServerId={null}
            />
          </QueryClientProvider>,
        );

      rerenderWith("pending");
      expect(screen.getByText("Waking the server")).toBeInTheDocument();

      rerenderWith("running");
      rerenderWith("failed");
      emit("mcp_exec_error", {
        error: "orbit-tracker cannot start until its image is fixed.",
      });
      expect(
        await screen.findByText(
          "orbit-tracker cannot start until its image is fixed.",
        ),
      ).toBeInTheDocument();
      expect(screen.getByRole("button", { name: /Try again/ })).toBeVisible();
      expect(shellSubscribes()).toHaveLength(1);
    });

    it("does not re-open an ended shell when the connection comes back", async () => {
      const connectionHandlers: Array<(connected: boolean) => void> = [];
      vi.mocked(websocketService.onConnectionChange).mockImplementation(
        (handler) => {
          connectionHandlers.push(handler);
          return () => {};
        },
      );
      renderConsole("debug", [MINE], { deploymentStatuses: HIBERNATED });
      await waitFor(() => expect(shellSubscribes()).toHaveLength(1));

      emit("mcp_exec_error", { error: "orbit-mine could not be woken." });
      await screen.findByText("orbit-mine could not be woken.");
      act(() => {
        for (const handler of connectionHandlers) handler(true);
      });

      expect(shellSubscribes()).toHaveLength(1);
    });

    it("does not open the shell on a pod whose wake the Inspector started and lost", async () => {
      const view = renderConsole("inspector", [MINE], {
        deploymentStatuses: HIBERNATED,
      });
      await screen.findByText(/Waking the server|Connected/);

      view.rerender(
        <QueryClientProvider client={new QueryClient()}>
          <McpServerConsole
            tab="debug"
            serverName="Orbit Tracker"
            installs={[MINE]}
            deploymentStatuses={{
              [MINE.id]: {
                state: "failed",
                message: "CrashLoopBackOff",
                error: null,
              },
            }}
            initialServerId={null}
          />
        </QueryClientProvider>,
      );

      expect(await screen.findByText(/Deployment failed/)).toBeInTheDocument();
      expect(shellSubscribes()).toHaveLength(0);
    });

    it("keeps the Shell tab for a server that was never deployed", async () => {
      renderConsole("debug", [MINE], { deploymentStatuses: {} });

      expect(await screen.findByText(/Pod is starting/)).toBeInTheDocument();
      expect(shellSubscribes()).toHaveLength(0);
    });
  });
});
