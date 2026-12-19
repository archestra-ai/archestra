import { readFileSync } from "node:fs";
import path from "node:path";
import { archestraApiClient } from "@archestra/shared";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http, type JsonBodyType } from "msw";
import { setupServer } from "msw/node";
import { createMemoryRouter, RouterProvider } from "react-router";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";
import { localRoutes } from "./local-app";
import { LOCAL_SESSION_STORAGE_KEY, startLocalSession } from "./local-session";

/**
 * The local app against the local server's own responses
 * (`archestra-rs/local-server/tests/fixtures/responses`, written by its route
 * test from a run of its fake model): every page opens, and it asks for
 * nothing outside `/api/dreamer/`.
 */
const FIXTURES_DIR = path.resolve(
  import.meta.dirname,
  "../../../archestra-rs/local-server/tests/fixtures/responses",
);

const API_ORIGIN = "http://localhost:9000";
const RUN_ID = "00000000-0000-4000-8000-000000000001";
const PERSONAL_PROPOSAL = "00000000-0000-4000-8000-000000000006";
const TEAM_PROPOSAL = "00000000-0000-4000-8000-000000000007";
const INSIGHT = "00000000-0000-4000-8000-000000000005";
const RECORD = "00000000-0000-4000-8000-000000000002";
/** The run's first trajectory, which its page opens; the fixture is the second one's. */
const TRAJECTORY = "00000000-0000-4000-8000-000000000008";

/** The fixture each GET answers with, by path. */
const GETS: Record<string, string> = {
  "/api/dreamer/runs": "runs",
  "/api/dreamer/people": "people",
  "/api/dreamer/proposals": "proposals",
  [`/api/dreamer/proposals/${PERSONAL_PROPOSAL}`]: "proposal-personal",
  [`/api/dreamer/proposals/${TEAM_PROPOSAL}`]: "proposal-team",
  "/api/dreamer/insights": "insights",
  [`/api/dreamer/insights/${INSIGHT}`]: "insight",
  "/api/dreamer/records": "records",
  [`/api/dreamer/records/${RECORD}`]: "record",
  [`/api/dreamer/runs/${RUN_ID}/trajectories`]: "run-trajectories",
  [`/api/dreamer/trajectories/${TRAJECTORY}`]: "trajectory",
  "/api/dreamer/settings": "settings",
  "/api/dreamer/models": "models",
};

/** Every request the page made, as `METHOD path`. */
let requests: string[] = [];

const server = setupServer(
  ...Object.entries(GETS).map(([pathname, fixture]) =>
    http.get(`${API_ORIGIN}${pathname}`, () =>
      HttpResponse.json(readFixture(fixture)),
    ),
  ),
);
server.events.on("request:start", ({ request }) => {
  requests.push(`${request.method} ${new URL(request.url).pathname}`);
});

beforeAll(() => server.listen({ onUnhandledRequest: "error" }));

beforeEach(() => {
  requests = [];
  archestraApiClient.setConfig({ baseUrl: API_ORIGIN });
});

afterEach(() => server.resetHandlers());

afterAll(() => {
  server.close();
  archestraApiClient.setConfig({ baseUrl: "" });
});

describe("the local app", () => {
  it("shows every Nocturne page from the local server and nothing else", async () => {
    const router = renderAt("/");

    // `/` opens Nocturne, on the proposals. The page loads on first use, so
    // the first wait covers importing it, which can pass the default second
    // on a busy runner.
    await screen.findAllByText(
      "Both sessions reran the suite in strict mode by hand.",
      {},
      { timeout: 10_000 },
    );
    expect(router.state.location.pathname).toBe("/dreamer");
    // One person: the filter is personal or team, and no count of people.
    expect(screen.getByRole("combobox", { name: "Whose" })).toBeInTheDocument();
    expect(screen.queryByRole("columnheader", { name: "People" })).toBeNull();
    // A team proposal is view only here.
    screen.getByText("Team proposals can't be applied from here yet.");
    expect(screen.getAllByText("View only")).toHaveLength(1);
    expect(screen.getAllByRole("button", { name: "Apply" })).toHaveLength(1);

    // A personal proposal can be applied on this computer.
    await go(router, `/dreamer/proposals/${PERSONAL_PROPOSAL}`);
    expect(
      await screen.findByRole("button", { name: "Apply on my computer" }),
    ).toBeEnabled();

    // A repository proposal shows its diff and target, and no Apply.
    await go(router, `/dreamer/proposals/${TEAM_PROPOSAL}`);
    await screen.findByText(/not applied from here/);
    expect(screen.getAllByText("AGENTS.md").length).toBeGreaterThan(0);
    expect(
      screen.queryByRole("button", { name: /Apply|pull request/ }),
    ).toBeNull();

    await go(router, "/dreamer?tab=insights");
    await screen.findAllByText("strict mode is set by hand");
    expect(screen.queryByRole("columnheader", { name: "People" })).toBeNull();

    await go(router, `/dreamer/insights/${INSIGHT}`);
    await screen.findAllByText("Each rerun sets the strict flag by hand.");

    await go(router, "/dreamer?tab=records");
    await screen.findAllByText(/nocturne-demo/);
    // Whose a record is goes without saying.
    expect(screen.queryByRole("columnheader", { name: "Person" })).toBeNull();

    await go(router, `/dreamer/records/${RECORD}`);
    await screen.findAllByText("ran the suite without strict mode");

    await go(router, `/dreamer/runs/${RUN_ID}/trajectories`);
    await screen.findAllByText(/submit_proposal/);

    await go(router, "/dreamer?tab=settings");
    const key = await screen.findByLabelText("OpenRouter key");
    expect(key).toHaveValue("");
    expect(
      await screen.findByRole("combobox", { name: "Run model" }),
    ).toHaveTextContent("example/curator-model");
    screen.getByText("Saved on this computer only.");

    const outside = requests.filter(
      (request) => !request.split(" ")[1].startsWith("/api/dreamer/"),
    );
    expect(outside).toEqual([]);
    expect(requests).not.toContain(`GET /api/dreamer/settings/repo-access`);
  });

  it("has the app's sidebar with its own pages, and says it runs on this computer", async () => {
    renderAt("/dreamer");
    const note = await screen.findByText("Local computer · single-user");
    const sidebar = note.closest("[data-sidebar=sidebar]");
    if (!(sidebar instanceof HTMLElement)) throw new Error("no sidebar");
    const pages = within(sidebar)
      .getAllByRole("link")
      .filter((link) => link.closest("[data-sidebar=menu-button]"))
      .map((link) => [link.textContent, link.getAttribute("data-active")]);
    expect(pages).toEqual([
      ["Nocturne", "true"],
      ["Connect", "false"],
    ]);
    // Its address, which opens it in the browser with a sign-in of its own.
    server.use(
      http.post(`${API_ORIGIN}/api/local/browser-link`, () =>
        HttpResponse.json({ url: "http://127.0.0.1:4000/?launch=once" }),
      ),
    );
    const opened: unknown[][] = [];
    const open = window.open;
    window.open = (...args: unknown[]) => {
      opened.push(args);
      return null;
    };
    try {
      within(sidebar).getByTitle("Open in the browser").click();
      await waitFor(() =>
        expect(opened).toEqual([
          ["http://127.0.0.1:4000/?launch=once", "_blank", "noopener"],
        ]),
      );
    } finally {
      window.open = open;
    }
  });

  it("lists this computer's agents on Connect, and nothing that needs the organization", async () => {
    server.use(
      http.get(`${API_ORIGIN}/api/connected-clients`, () =>
        HttpResponse.json({
          appSignedIn: true,
          clients: [
            {
              clientId: "claude-code",
              name: "Claude Code",
              lastConnectedAt: "2026-12-19T10:00:00Z",
              deviceNames: [],
              lastSeenAt: null,
              signIn: { state: "needed", howTo: "Run /mcp in Claude Code." },
            },
            {
              clientId: "codex",
              name: "Codex",
              lastConnectedAt: "2026-12-18T10:00:00Z",
              deviceNames: [],
              lastSeenAt: null,
            },
          ],
        }),
      ),
    );
    renderAt("/connection");
    const table = await screen.findByRole("table");
    expect(within(table).getByText("Claude Code")).toBeInTheDocument();
    expect(within(table).getByText("Sign-in needed")).toBeInTheDocument();
    expect(within(table).getByText("Codex CLI")).toBeInTheDocument();
    expect(within(table).queryByText("Last active")).toBeNull();
    expect(screen.queryByText(/download/i)).toBeNull();
    expect(screen.getByRole("link", { name: "Connect" })).toHaveAttribute(
      "data-active",
      "true",
    );
    expect(requests).toEqual(["GET /api/connected-clients"]);
  });

  it("signs out when the server refuses the session", async () => {
    server.use(
      http.get(`${API_ORIGIN}/api/dreamer/runs`, () =>
        HttpResponse.json({}, { status: 401 }),
      ),
    );
    renderAt("/dreamer");
    await screen.findByText("This page is not signed in.", { exact: false });
  });
});

describe("startLocalSession", () => {
  afterEach(() => {
    sessionStorage.clear();
    window.history.replaceState(null, "", "/");
    archestraApiClient.setConfig({ headers: { Authorization: null } });
  });

  it("trades the launch token once and sends the session on every call", async () => {
    const launches: unknown[] = [];
    server.use(
      http.post(
        `${window.location.origin}/api/local/session`,
        async ({ request }) => {
          launches.push(await request.json());
          return HttpResponse.json({ token: "session-token" });
        },
      ),
      http.get(`${API_ORIGIN}/api/dreamer/runs`, ({ request }) =>
        HttpResponse.json([], {
          status:
            request.headers.get("authorization") === "Bearer session-token"
              ? 200
              : 401,
        }),
      ),
    );
    window.history.replaceState(null, "", "/dreamer?tab=insights&launch=once");

    expect(await startLocalSession()).toBe(true);

    expect(launches).toEqual([{ launch: "once" }]);
    // Spent: out of the address bar, so a reload does not send it again.
    expect(window.location.search).toBe("?tab=insights");
    expect(sessionStorage.getItem(LOCAL_SESSION_STORAGE_KEY)).toBe(
      "session-token",
    );
    const { response } = await archestraApiClient.get({
      url: "/api/dreamer/runs",
    });
    expect(response?.status).toBe(200);
  });

  it("stays signed out when the launch token is refused", async () => {
    server.use(
      http.post(`${window.location.origin}/api/local/session`, () =>
        HttpResponse.json({}, { status: 401 }),
      ),
    );
    window.history.replaceState(null, "", "/?launch=reused");

    expect(await startLocalSession()).toBe(false);
    expect(window.location.search).toBe("");
  });
});

// === internal ===

function readFixture(name: string): JsonBodyType {
  return JSON.parse(
    readFileSync(path.join(FIXTURES_DIR, `${name}.json`), "utf8"),
  );
}

function renderAt(url: string) {
  const router = createMemoryRouter(localRoutes(), { initialEntries: [url] });
  render(<RouterProvider router={router} />);
  return router;
}

async function go(router: ReturnType<typeof renderAt>, url: string) {
  await act(() => router.navigate(url));
  await waitFor(() => expect(router.state.navigation.state).toBe("idle"));
}
