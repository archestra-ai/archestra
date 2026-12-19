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
 * The local app against the local server's responses: every page opens,
 * and it asks for nothing outside `/api/dreamer/`.
 *
 * The responses are hand-made until the local server writes its own; then
 * this points at `archestra-rs/local-server/tests/fixtures/responses`.
 */
const FIXTURES_DIR = path.resolve(
  import.meta.dirname,
  "../../../shared/fixtures/dreamer-local/responses",
);

const API_ORIGIN = "http://localhost:9000";
const RUN_ID = "11111111-1111-4111-8111-111111111111";
const PERSONAL_PROPOSAL = "44444444-4444-4444-8444-444444444441";
const TEAM_PROPOSAL = "44444444-4444-4444-8444-444444444442";
const INSIGHT = "33333333-3333-4333-8333-333333333331";
const RECORD = "22222222-2222-4222-8222-222222222221";
const TRAJECTORY = "55555555-5555-4555-8555-555555555551";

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

    // `/` opens Nocturne, on the proposals.
    await screen.findByText(
      "Two sessions lost time to the wrong test database.",
    );
    expect(router.state.location.pathname).toBe("/dreamer");
    // One person: no filter by person.
    expect(screen.queryByRole("combobox", { name: "Whose" })).toBeNull();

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
    await screen.findByText("Widget tests are run by hand");

    await go(router, `/dreamer/insights/${INSIGHT}`);
    await screen.findByText(
      "The widget tests ran against the development database twice and failed.",
    );

    await go(router, "/dreamer?tab=records");
    await screen.findByText("Add a widget filter");
    // Whose a record is goes without saying.
    expect(screen.queryByRole("columnheader", { name: "Person" })).toBeNull();

    await go(router, `/dreamer/records/${RECORD}`);
    await screen.findByText("Ran the widget tests");

    await go(router, `/dreamer/runs/${RUN_ID}/trajectories`);
    await screen.findAllByText(/submit_proposal/);

    await go(router, "/dreamer?tab=settings");
    const key = await screen.findByLabelText("OpenRouter key");
    expect(key).toHaveValue("");
    expect(screen.getByLabelText("Curator model")).toHaveValue(
      "example/curator-model",
    );

    const outside = requests.filter(
      (request) => !request.split(" ")[1].startsWith("/api/dreamer/"),
    );
    expect(outside).toEqual([]);
    expect(requests).not.toContain(`GET /api/dreamer/settings/repo-access`);
  });

  it("names Archestra in its header, with room for more areas", async () => {
    renderAt("/dreamer");
    const header = await screen.findByRole("banner");
    expect(header).toHaveTextContent("Archestra");
    expect(
      within(header).getByRole("link", { name: "Nocturne" }),
    ).toHaveAttribute("aria-current", "page");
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
