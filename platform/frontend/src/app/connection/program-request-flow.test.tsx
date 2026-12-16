import { archestraApiClient } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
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
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from "vitest";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { postConnected } from "@/lib/connect-signal";
import { useAppName } from "@/lib/hooks/use-app-name";
import type { ConnectRowSetupState } from "./connect-command-panel";
import { ProgramRequestFlow } from "./program-request-flow";
import type { RequestedApp } from "./program-request.utils";

vi.mock("sonner");
vi.mock("@/lib/connect-signal");
vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/hooks/use-app-name");

/** What each row's panel was last given, by app. */
const panelProps = new Map<string, Record<string, unknown>>();
/** Every gateway each row's panel was shown with, by app. */
const panelGateways = new Map<string, unknown[]>();
/** Why a row's setup cannot be made until the person fixes it, by app. */
const panelProblems = new Map<string, string>();

// The setup panel is the Connect page's own, tested on its own: here it
// stands in with a setup per app, or a problem the person can fix.
vi.mock("./connect-command-panel", async () => {
  const { useEffect, useState } = await import("react");
  return {
    ConnectCommandPanel: (props: {
      client: { id: string; label: string };
      refreshToken?: number;
      onSetupState?: (state: ConnectRowSetupState) => void;
    }) => {
      const { client, onSetupState } = props;
      panelProps.set(client.id, props);
      panelGateways.set(client.id, [
        ...(panelGateways.get(client.id) ?? []),
        (props as { mcpGatewayId?: unknown }).mcpGatewayId,
      ]);
      const [fixed, setFixed] = useState(false);
      const problem = fixed ? null : (panelProblems.get(client.id) ?? null);
      useEffect(() => {
        onSetupState?.({
          setupId: problem ? null : `setup-${client.id}`,
          problem,
          gives: {
            gateway: { id: "gw-1", name: "Team Gateway" },
            mcpServerName: "team_gateway",
            proxySelected: true,
            skillsSelected: false,
          },
        });
      }, [onSetupState, problem, client.id]);
      return problem ? (
        <button type="button" onClick={() => setFixed(true)}>
          {`Fix ${client.label}`}
        </button>
      ) : null;
    },
  };
});

const origin = "http://localhost:9000";
const decisions: unknown[] = [];
const server = setupServer();
beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterAll(() => {
  server.close();
  archestraApiClient.setConfig({ baseUrl: "" });
});
afterEach(() => {
  cleanup();
  server.resetHandlers();
});
beforeEach(() => {
  decisions.length = 0;
  panelProps.clear();
  panelGateways.clear();
  panelProblems.clear();
  vi.mocked(postConnected).mockClear();
  vi.mocked(useAppName).mockReturnValue("Archestra");
  vi.mocked(useHasPermissions).mockReturnValue({
    data: true,
  } as ReturnType<typeof useHasPermissions>);
  archestraApiClient.setConfig({ baseUrl: origin });
  server.use(
    http.get(`${origin}/api/agents/options/page`, () =>
      HttpResponse.json({
        data: [gateway("gw-1", "Team Gateway")],
        pagination: { nextCursor: null },
      }),
    ),
    // Gateways named by id: an earlier setup's among them.
    http.get(`${origin}/api/agents/options`, ({ request }) => {
      const ids =
        new URL(request.url).searchParams.get("ids")?.split(",") ?? [];
      return HttpResponse.json({
        data: ids
          .filter((id) => id === "gw-earlier")
          .map((id) => gateway(id, "Earlier Gateway")),
        pagination: { nextCursor: null },
      });
    }),
    http.post(
      `${origin}/api/client-connections/request-1/decision`,
      async ({ request }) => {
        const body = (await request.json()) as { decision: string };
        decisions.push(body);
        return HttpResponse.json({
          status: body.decision === "approve" ? "approved" : "denied",
          clientId: "claude-code",
          platform: "linux",
        });
      },
    ),
  );
});

describe("the approval page for a request of the archestra program", () => {
  test("a batch of one app approves its one setup, as before", async () => {
    showRequest([app("claude-code", "new")]);
    const row = await screen.findByRole("region", { name: "Claude Code" });
    expect(within(row).getByText("Not connected")).toBeVisible();
    // Without an earlier setup the row starts from the Connect page defaults.
    expect(panelProps.get("claude-code")).toMatchObject({
      exclude: [],
      preset: { model: null, skillIds: null, pluginIds: null },
      mcpGatewayId: "gw-1",
      urlProvider: null,
    });

    await approve();

    await screen.findByRole("heading", {
      name: "Archestra finishes the setup",
    });
    expect(decisions).toEqual([
      {
        decision: "approve",
        setups: [{ clientId: "claude-code", setupId: "setup-claude-code" }],
      },
    ]);
    expect(postConnected).toHaveBeenCalledTimes(1);
    expect(screen.getByText("What Claude Code gets")).toBeVisible();
  });

  test("a batch of two keeps Approve off until both rows are ready, then approves once", async () => {
    panelProblems.set(
      "codex",
      "Choose a model served by your provider, or sync its model catalog before connecting.",
    );
    showRequest([app("claude-code", "new"), app("codex", "new")]);
    // One row per app, in the request's order.
    const rows = await screen.findAllByRole("region");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveAccessibleName("Claude Code");
    expect(rows[1]).toHaveAccessibleName("Codex CLI");

    fireEvent.click(screen.getByRole("checkbox"));
    const approveButton = screen.getByRole("button", {
      name: "Approve connection",
    });
    expect(approveButton).toBeDisabled();
    await userEvent.hover(approveButton.parentElement as HTMLElement);
    expect(await screen.findByRole("tooltip")).toHaveTextContent(
      "Codex CLI: Choose a model served by your provider, or sync its model catalog before connecting.",
    );

    fireEvent.click(screen.getByRole("button", { name: "Fix Codex CLI" }));
    await waitFor(() => expect(approveButton).toBeEnabled());
    fireEvent.click(approveButton);

    await screen.findByRole("heading", {
      name: "Archestra finishes the setup",
    });
    expect(decisions).toEqual([
      {
        decision: "approve",
        setups: [
          { clientId: "claude-code", setupId: "setup-claude-code" },
          { clientId: "codex", setupId: "setup-codex" },
        ],
      },
    ]);
    expect(
      screen.getByText(
        "It connects Claude Code and Codex CLI to Archestra on that computer. You can close this tab.",
      ),
    ).toBeVisible();
  });

  test("a row with an earlier setup starts from its choices and says which setup it used", async () => {
    showRequest([
      app("claude-code", "update", {
        source: "receipt",
        mcpGatewayId: "gw-earlier",
        provider: null,
        includeSkills: false,
        skillIds: [],
        pluginIds: [],
      }),
      app("codex", "update", {
        source: "latest",
        provider: "openai",
        model: "gpt-5",
      }),
    ]);
    const claude = await screen.findByRole("region", { name: "Claude Code" });
    expect(within(claude).getByText("Update available")).toBeVisible();
    expect(
      within(claude).getByText("Starts from the choices of its current setup."),
    ).toBeVisible();
    await waitFor(() =>
      expect(panelProps.get("claude-code")).toMatchObject({
        exclude: ["proxy", "skills", "plugins"],
        preset: { model: null, skillIds: null, pluginIds: [] },
        // The earlier gateway, found by its id outside the first page.
        mcpGatewayId: "gw-earlier",
      }),
    );
    // The row waited for it, so its setup is made once, from that gateway.
    expect(new Set(panelGateways.get("claude-code"))).toEqual(
      new Set(["gw-earlier"]),
    );

    const codex = screen.getByRole("region", { name: "Codex CLI" });
    expect(
      within(codex).getByText(
        "Starts from your latest setup of Codex CLI on work-laptop.",
      ),
    ).toBeVisible();
    expect(panelProps.get("codex")).toMatchObject({
      exclude: [],
      preset: {
        model: { provider: "openai", id: "gpt-5" },
        skillIds: null,
        pluginIds: null,
      },
      urlProvider: "openai",
    });
  });

  test("a row the Connect page's click asked for starts from the page's choices", async () => {
    showRequest([
      {
        // The earlier setup routed models and had no skills.
        ...app("claude-code", "update", {
          mcpGatewayId: "gw-earlier",
          provider: "anthropic",
          includeSkills: false,
          skillIds: [],
        }),
        // On the page: skills on, the LLM proxy off, one plugin kept.
        fromPage: { exclude: ["proxy"], gateway: "gw-1", plugins: ["review"] },
      },
    ]);
    const claude = await screen.findByRole("region", { name: "Claude Code" });
    expect(
      within(claude).getByText("Starts from your choices on the Connect page."),
    ).toBeVisible();
    await waitFor(() =>
      expect(panelProps.get("claude-code")).toMatchObject({
        exclude: ["proxy"],
        pluginSlugs: ["review"],
        mcpGatewayId: "gw-1",
      }),
    );
  });

  test("a setup revoked in Archestra shows as its own row and is approved with the others", async () => {
    showRequest([
      app("claude-code", "current", { source: "receipt" }, true),
      // Connected and current: nothing to approve, so no row.
      app("codex", "current", { source: "receipt" }),
    ]);
    const row = await screen.findByRole("region", { name: "Claude Code" });
    expect(within(row).getByText("Disconnected in Archestra")).toBeVisible();
    expect(
      within(row).getByText(
        "You revoked its access in Archestra. Approving connects it again, starting from its earlier choices.",
      ),
    ).toBeVisible();
    expect(
      screen.queryByRole("region", { name: "Codex CLI" }),
    ).not.toBeInTheDocument();

    await approve();

    await waitFor(() =>
      expect(decisions).toEqual([
        {
          decision: "approve",
          setups: [{ clientId: "claude-code", setupId: "setup-claude-code" }],
        },
      ]),
    );
  });

  test("a denied request changes nothing on the computer", async () => {
    showRequest([app("claude-code", "new"), app("codex", "new")]);
    await screen.findByRole("region", { name: "Codex CLI" });
    fireEvent.click(screen.getByRole("button", { name: "Deny" }));
    expect(
      await screen.findByText(
        "Connection denied. Nothing on that computer was changed.",
      ),
    ).toBeVisible();
    expect(decisions).toEqual([{ decision: "deny" }]);
    expect(postConnected).not.toHaveBeenCalled();
  });

  test("a refused approval prepares every row's setup again", async () => {
    server.use(
      http.post(`${origin}/api/client-connections/request-1/decision`, () =>
        HttpResponse.json(
          {
            error: {
              message: "This setup has expired.",
              type: "api_validation_error",
            },
          },
          { status: 400 },
        ),
      ),
    );
    showRequest([app("claude-code", "new"), app("codex", "new")]);
    await screen.findByRole("region", { name: "Codex CLI" });
    await approve();
    await waitFor(() => {
      expect(panelProps.get("claude-code")?.refreshToken).toBe(1);
      expect(panelProps.get("codex")?.refreshToken).toBe(1);
    });
    // The request stays open.
    expect(
      screen.getByRole("button", { name: "Approve connection" }),
    ).toBeInTheDocument();
  });

  test("the details say what the program may change on the computer, app by app", async () => {
    showRequest([
      app("claude-code", "new"),
      app("codex", "new"),
      app("cursor", "new"),
    ]);
    const claude = await screen.findByRole("region", { name: "Claude Code" });
    fireEvent.click(
      within(claude).getByRole("button", { name: "Show details" }),
    );
    expect(
      within(claude).getByText("Archestra may change these on work-laptop:"),
    ).toBeVisible();
    expect(
      within(claude)
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual([
      "~/.claude.json",
      "~/.claude/settings.json",
      "~/.claude/plugins/",
      "~/.archestra/",
      "Your bash and zsh profiles",
    ]);
    expect(
      within(claude).getByText(
        "If CLAUDE_CONFIG_DIR is set on work-laptop, Claude Code's files are in that folder instead.",
      ),
    ).toBeVisible();

    const codex = screen.getByRole("region", { name: "Codex CLI" });
    fireEvent.click(
      within(codex).getByRole("button", { name: "Show details" }),
    );
    expect(
      within(codex)
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual([
      "~/.codex/config.toml",
      "~/.codex/.tmp/",
      "~/.codex/plugins/",
      "~/.archestra/",
      "Your bash and zsh profiles",
    ]);
    expect(
      within(codex).getByText(
        "If CODEX_HOME is set on work-laptop, Codex CLI's files are in that folder instead.",
      ),
    ).toBeVisible();

    // Without an exact list for the app, the details say only what is sure.
    const cursor = screen.getByRole("region", { name: "Cursor" });
    fireEvent.click(
      within(cursor).getByRole("button", { name: "Show details" }),
    );
    expect(
      within(cursor).getByText(
        "Archestra changes Cursor's settings on work-laptop. It keeps a record of the setup in ~/.archestra/.",
      ),
    ).toBeVisible();
    expect(within(cursor).queryByRole("listitem")).not.toBeInTheDocument();
  });
});

// ===

function gateway(id: string, name: string) {
  return {
    id,
    name,
    slug: id,
    agentType: "mcp_gateway",
    icon: null,
    scope: "org",
    authorId: null,
    isPersonalGateway: false,
  };
}

/** An earlier setup's fields; the server sends a null provider too. */
type EarlierSetup = Partial<
  Omit<NonNullable<RequestedApp["previous"]>, "provider"> & {
    provider: NonNullable<RequestedApp["previous"]>["provider"] | null;
  }
>;

function app(
  clientId: RequestedApp["clientId"],
  mode: RequestedApp["mode"],
  previous?: EarlierSetup,
  revokedInArchestra = false,
): RequestedApp {
  return {
    clientId,
    mode,
    previous: previous
      ? ({
          setupId: "0f5b8f3a-1111-4c6d-8e7f-9a0b1c2d3e4f",
          source: "receipt",
          mcpGatewayId: null,
          provider: "anthropic",
          proxyAuth: "provider-key",
          model: null,
          baseUrl: "http://localhost:9000/v1",
          includeSkills: true,
          skillIds: null,
          pluginIds: null,
          ...previous,
        } as RequestedApp["previous"])
      : null,
    fromPage: null,
    revokedInArchestra,
  };
}

function showRequest(clients: RequestedApp[]) {
  server.use(
    http.get(`${origin}/api/client-connections/request-1`, () =>
      HttpResponse.json({
        id: "request-1",
        clientId: clients[0]?.clientId ?? "claude-code",
        platform: "linux",
        exclude: [],
        gateway: null,
        plugins: null,
        deviceName: "work-laptop",
        userCode: "WXYZ-2345",
        expiresAt: "2099-01-01T00:00:00Z",
        kind: "batch",
        clients,
      }),
    ),
  );
  render(
    <QueryClientProvider
      client={
        new QueryClient({
          defaultOptions: {
            queries: { retry: false },
            mutations: { retry: false },
          },
        })
      }
    >
      <ProgramRequestFlow
        requestId="request-1"
        defaultMcpGatewayId="gw-1"
        llmProxyId="proxy-1"
        adminDefaultMcpGatewayId={null}
        skillsEnabled
        llmProxyEnabled
        pluginsEnabled
      />
    </QueryClientProvider>,
  );
}

async function approve() {
  await screen.findByText("WXYZ-2345");
  fireEvent.click(screen.getByRole("checkbox"));
  const button = screen.getByRole("button", { name: "Approve connection" });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
}
