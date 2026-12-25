import { archestraApiClient } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  it,
  vi,
} from "vitest";
import { usePathname, useRouter, useSearchParams } from "@/lib/navigation";
import type { ExternalConsult } from "@/lib/openappa/external-consults.query";
import { ConsultPayloads } from "./consult-detail-sheet";
import { toConsultView } from "./consult-details";
import { ConsultsTable } from "./consults-table";

vi.mock("@/lib/navigation");
vi.mock("sonner");

const origin = "http://localhost:9000";
const consultsUrl = `${origin}/api/openappa/external-consults`;
const eventsUrl = `${origin}/api/openappa/guardrail-events`;
const sourcesUrl = `${origin}/api/openappa/external-consult-sources`;
const events = (...consults: object[]) =>
  HttpResponse.json({
    data: consults.map((consult) =>
      "message" in consult
        ? { type: "yell", yell: consult }
        : { type: "consult", consult, agent: null },
    ),
    pagination: { limit: 20, nextCursor: null, hasNext: false },
  });
const server = setupServer();
const requests: URL[] = [];
const push = vi.fn();
// jsdom has no Blob URLs; the export needs one to hand the file to the browser.
const jsdomCreateObjectURL = URL.createObjectURL;

beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
beforeEach(() => {
  requests.length = 0;
  URL.createObjectURL = () => "blob:consults";
  URL.revokeObjectURL = () => {};
  push.mockReset();
  vi.mocked(useRouter).mockReturnValue({
    push,
  } as unknown as ReturnType<typeof useRouter>);
  vi.mocked(usePathname).mockReturnValue("/consults/logs");
  vi.mocked(useSearchParams).mockReturnValue(
    new URLSearchParams(
      "type=consult&outcome=answered&search=ses-1",
    ) as unknown as ReturnType<typeof useSearchParams>,
  );
  archestraApiClient.setConfig({ baseUrl: origin });
  server.use(
    http.get(consultsUrl, ({ request }) => {
      const url = new URL(request.url);
      requests.push(url);
      if (url.searchParams.get("format") === "jsonl") {
        return new HttpResponse(`${JSON.stringify(CONSULT)}\n`, {
          headers: { "Content-Type": "application/x-ndjson" },
        });
      }
      return HttpResponse.json({
        data: [CONSULT],
        pagination: { limit: 20, nextCursor: null, hasNext: false },
      });
    }),
    http.get(eventsUrl, ({ request }) => {
      requests.push(new URL(request.url));
      return events(CONSULT);
    }),
    http.get(sourcesUrl, () =>
      HttpResponse.json({
        data: [
          { externalName: "github", role: "context_provider", backend: "url" },
          { externalName: "jev.tool-call", role: "annotator", backend: "jev" },
        ],
      }),
    ),
  );
});
afterEach(() => {
  server.resetHandlers();
  URL.createObjectURL = jsdomCreateObjectURL;
});
afterAll(() => {
  server.close();
  archestraApiClient.setConfig({ baseUrl: "" });
});

it("lists consults for the URL filters with the tool name", async () => {
  renderTable();

  expect(await screen.findByText("fetch")).toBeInTheDocument();
  expect(screen.getByText("jev.tool-call")).toBeInTheDocument();
  expect(
    screen.getByRole("button", { name: "jev.tool-call: Answered" }),
  ).toBeInTheDocument();
  expect(screen.getByText("812ms")).toBeInTheDocument();
  expect(requests[0].searchParams.get("outcome")).toBe("answered");
  expect(requests[0].searchParams.get("search")).toBe("ses-1");
  expect(requests[0].searchParams.has("sessionId")).toBe(false);
});

it("shows every consult's outcome in the Status column", async () => {
  server.use(
    http.get(eventsUrl, () =>
      events(CONSULT, {
        ...CONSULT,
        id: "01999999-0000-7000-8000-000000000002",
        externalName: "egress-policy",
        outcome: "timeout",
        answer: null,
        httpStatus: null,
      }),
    ),
  );
  renderTable();

  expect(await screen.findByText("Timed out")).toBeInTheDocument();
  const table = screen.getByRole("table");
  expect(within(table).getByText("Answered")).toBeInTheDocument();
});

it("spells out a labeler's nested answer in the Status column", async () => {
  server.use(
    http.get(eventsUrl, () =>
      events({
        ...CONSULT,
        // A consult without an HTTP status shows its answer as the detail.
        backend: "archestra",
        httpStatus: null,
        answer: {
          delta: { trust: "suspicious", audience: ["internal", "public"] },
          requires: {},
        },
      }),
    ),
  );
  renderTable();

  expect(
    await screen.findByText("trust suspicious · audience internal, public"),
  ).toBeInTheDocument();
  expect(screen.queryByText(/object Object/)).not.toBeInTheDocument();
});

it("opens a consult on its own page, which leads on to its session", async () => {
  renderTable();

  fireEvent.click(await screen.findByText(CONSULT.externalName));

  expect(push).toHaveBeenCalledWith(`/consults/logs/${CONSULT.id}`);
});

it("lists a yell among the consults and opens it on its own page", async () => {
  server.use(http.get(eventsUrl, () => events(YELL, CONSULT)));
  renderTable();

  fireEvent.click(await screen.findByText("Blocked reading the ledger"));

  expect(screen.getByText("Unresolved")).toBeInTheDocument();
  expect(screen.getByText(CONSULT.externalName)).toBeInTheDocument();
  expect(push).toHaveBeenCalledWith(`/consults/logs/yells/${YELL.id}`);
});

it("asks for one kind of record when the type filter is set", async () => {
  vi.mocked(useSearchParams).mockReturnValue(
    new URLSearchParams(
      "type=yell&yellStatus=unresolved&outcome=answered",
    ) as unknown as ReturnType<typeof useSearchParams>,
  );
  server.use(
    http.get(eventsUrl, ({ request }) => {
      requests.push(new URL(request.url));
      return events(YELL);
    }),
  );
  renderTable();

  await screen.findByText("Blocked reading the ledger");
  expect(requests[0].searchParams.get("type")).toBe("yell");
  expect(requests[0].searchParams.get("yellStatus")).toBe("unresolved");
  // An outcome belongs to consults, which this view leaves out.
  expect(requests[0].searchParams.has("outcome")).toBe(false);
  expect(screen.queryByRole("combobox", { name: "Source" })).toBeNull();
});

it("filters by one source picked from the consulted services, and Clear drops it", async () => {
  renderTable();
  await screen.findByText("fetch");

  fireEvent.click(screen.getByRole("combobox", { name: "Source" }));
  expect(
    await screen.findByRole("option", { name: /All sources/ }),
  ).toBeInTheDocument();
  expect(
    screen.getByRole("option", { name: /Context Provider via HTTP/ }),
  ).toBeInTheDocument();
  fireEvent.click(screen.getByRole("option", { name: /^github/ }));

  // The pick joins the outcome and search already in the URL.
  const picked = new URLSearchParams(push.mock.calls.at(-1)?.[0].split("?")[1]);
  expect(picked.get("externalName")).toBe("github");
  expect(picked.get("outcome")).toBe("answered");
  expect(picked.get("search")).toBe("ses-1");

  push.mockReset();
  fireEvent.click(screen.getByRole("button", { name: /Clear/ }));
  expect(push.mock.calls.at(-1)?.[0]).not.toContain("externalName");
});

it("filters by a source named like the All sources option", async () => {
  server.use(
    http.get(sourcesUrl, () =>
      HttpResponse.json({
        data: [{ externalName: "all", role: "annotator", backend: "url" }],
      }),
    ),
  );
  renderTable();
  await screen.findByText("fetch");

  fireEvent.click(screen.getByRole("combobox", { name: "Source" }));
  fireEvent.click(
    await screen.findByRole("option", { name: /^all\s*Annotator/ }),
  );

  const picked = new URLSearchParams(push.mock.calls.at(-1)?.[0].split("?")[1]);
  expect(picked.get("externalName")).toBe("all");
});

it.each([
  {
    query: "",
    shown: [],
    hidden: ["Source", "Filter by consult outcome", "Yell status"],
  },
  {
    query: "type=consult",
    shown: ["Source", "Filter by consult outcome"],
    hidden: ["Yell status"],
  },
  {
    query: "type=yell",
    shown: ["Yell status"],
    hidden: ["Source", "Filter by consult outcome"],
  },
])(
  "shows only the filters of the listed kind ($query)",
  async ({ query, shown, hidden }) => {
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams(query) as unknown as ReturnType<
        typeof useSearchParams
      >,
    );
    server.use(
      http.get(`${origin}/api/agents/options`, () =>
        HttpResponse.json({
          data: [],
          pagination: { hasNext: false, nextCursor: null },
        }),
      ),
    );
    renderTable();
    await screen.findByRole("table");
    for (const name of shown)
      expect(screen.getByRole("combobox", { name })).toBeInTheDocument();
    for (const name of hidden)
      expect(screen.queryByRole("combobox", { name })).toBeNull();
    // Consults and yells both name an agent, so its filter is always there.
    expect(screen.getByText("All Agents")).toBeInTheDocument();
  },
);

it("drops the filters a new type hides", async () => {
  vi.mocked(useSearchParams).mockReturnValue(
    new URLSearchParams(
      `type=yell&yellStatus=unresolved&agentId=${CONSULT.id}&userId=u1`,
    ) as unknown as ReturnType<typeof useSearchParams>,
  );
  server.use(
    http.get(`${origin}/api/agents/options`, () =>
      HttpResponse.json({
        data: [],
        pagination: { hasNext: false, nextCursor: null },
      }),
    ),
  );
  renderTable();
  await screen.findByRole("table");

  fireEvent.click(screen.getByRole("combobox", { name: "Record type" }));
  fireEvent.click(
    await screen.findByRole("option", { name: /Consults and yells/ }),
  );

  const destination = new URL(push.mock.calls.at(-1)?.[0] ?? "", origin);
  expect(destination.searchParams.has("type")).toBe(false);
  expect(destination.searchParams.has("yellStatus")).toBe(false);
  expect(destination.searchParams.has("userId")).toBe(false);
  // The agent filter applies to every kind, so it stays.
  expect(destination.searchParams.get("agentId")).toBe(CONSULT.id);
});

it.each(["externalName=github", "type=yell&externalName=github"])(
  "ignores a source left in the URL unless only consults are listed (%s)",
  async (query) => {
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams(query) as unknown as ReturnType<
        typeof useSearchParams
      >,
    );
    server.use(
      http.get(`${origin}/api/agents/options`, () =>
        HttpResponse.json({
          data: [],
          pagination: { hasNext: false, nextCursor: null },
        }),
      ),
    );
    renderTable();
    await screen.findByRole("table");
    expect(requests[0].searchParams.has("externalName")).toBe(false);
    expect(screen.queryByRole("combobox", { name: "Source" })).toBeNull();
  },
);

it("drops the source and outcome when leaving Consults", async () => {
  vi.mocked(useSearchParams).mockReturnValue(
    new URLSearchParams(
      "type=consult&externalName=github&outcome=timeout",
    ) as unknown as ReturnType<typeof useSearchParams>,
  );
  renderTable();
  await screen.findByText("fetch");

  fireEvent.click(screen.getByRole("combobox", { name: "Record type" }));
  fireEvent.click(
    await screen.findByRole("option", { name: /Consults and yells/ }),
  );

  const destination = new URL(push.mock.calls.at(-1)?.[0] ?? "", origin);
  expect(destination.searchParams.has("type")).toBe(false);
  expect(destination.searchParams.has("externalName")).toBe(false);
  expect(destination.searchParams.has("outcome")).toBe(false);
});

it("asks the server for the source in the URL, so every page holds only its consults", async () => {
  vi.mocked(useSearchParams).mockReturnValue(
    new URLSearchParams(
      "type=consult&externalName=github",
    ) as unknown as ReturnType<typeof useSearchParams>,
  );
  renderTable();

  await screen.findByText("fetch");
  expect(requests[0].searchParams.get("externalName")).toBe("github");
  expect(screen.getByRole("combobox", { name: "Source" })).toHaveTextContent(
    "github",
  );
});

it("shows the agent that raised a yell and still renders older yells", async () => {
  vi.mocked(useSearchParams).mockReturnValue(
    new URLSearchParams() as unknown as ReturnType<typeof useSearchParams>,
  );
  server.use(
    http.get(eventsUrl, () =>
      events(
        {
          ...YELL,
          agentId: CONSULT.id,
          agent: {
            id: CONSULT.id,
            name: "Review Assistant",
            agentType: "mcp_gateway",
          },
        },
        YELL,
      ),
    ),
  );
  renderTable();
  const table = await screen.findByRole("table");
  expect(
    within(table).getByRole("columnheader", { name: "Agent" }),
  ).toBeInTheDocument();
  expect(
    await within(table).findByText("Review Assistant"),
  ).toBeInTheDocument();
  // The agent's kind, as the LLM logs show it.
  expect(await within(table).findByText("MCP gateway")).toBeInTheDocument();
  expect(screen.getAllByText("Blocked reading the ledger")).toHaveLength(2);
});

it("shows the agent a consult's request came through, and a dash without one", async () => {
  const agent = {
    id: "0a000000-0000-4000-8000-000000000001",
    name: "Support Agent",
    agentType: "agent",
  };
  server.use(
    http.get(eventsUrl, () =>
      HttpResponse.json({
        data: [
          {
            type: "consult",
            consult: { ...CONSULT, agentId: agent.id },
            agent,
          },
          {
            type: "consult",
            consult: { ...CONSULT, id: "01999999-0000-7000-8000-000000000002" },
            agent: null,
          },
        ],
        pagination: { limit: 20, nextCursor: null, hasNext: false },
      }),
    ),
  );
  renderTable();
  const table = await screen.findByRole("table");
  expect(
    within(table).getByRole("columnheader", { name: "Agent" }),
  ).toBeInTheDocument();
  expect(await within(table).findByText("Support Agent")).toBeInTheDocument();
  expect(
    within(table).getByTitle("No agent was recorded for this consult"),
  ).toBeInTheDocument();
});

it("sends agent and user filters from the URL and Clear removes both and the cursor", async () => {
  vi.mocked(useSearchParams).mockReturnValue(
    new URLSearchParams(
      `type=yell&agentId=${CONSULT.id}&userId=u1&cursor=older&page=2`,
    ) as unknown as ReturnType<typeof useSearchParams>,
  );
  server.use(
    http.get(`${origin}/api/agents/options`, () =>
      HttpResponse.json({
        data: [],
        pagination: { hasNext: false, nextCursor: null },
      }),
    ),
    http.get(eventsUrl, ({ request }) => {
      requests.push(new URL(request.url));
      return events(YELL);
    }),
  );
  renderTable();
  await screen.findByText("Blocked reading the ledger");
  expect(requests[0].searchParams.get("agentId")).toBe(CONSULT.id);
  expect(requests[0].searchParams.get("userId")).toBe("u1");
  fireEvent.click(screen.getByRole("button", { name: "Clear" }));
  expect(push).toHaveBeenCalled();
  const destination = new URL(push.mock.calls.at(-1)?.[0] ?? "", origin);
  expect(destination.searchParams.has("agentId")).toBe(false);
  expect(destination.searchParams.has("userId")).toBe(false);
  expect(destination.searchParams.has("cursor")).toBe(false);
});

it.each(["agent", "mcp_gateway", "llm_proxy"])(
  "can select a %s that raised yells",
  async (agentType) => {
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams("type=yell") as unknown as ReturnType<
        typeof useSearchParams
      >,
    );
    server.use(
      http.get(eventsUrl, () => events(YELL)),
      http.get(`${origin}/api/agents/options/page`, ({ request }) => {
        const url = new URL(request.url);
        const allowedTypes = url.searchParams.getAll("agentTypes");
        const included =
          allowedTypes.length === 0 || allowedTypes.includes(agentType);
        return HttpResponse.json({
          data: included
            ? [{ id: CONSULT.id, name: "Synthetic Reporter", agentType }]
            : [],
          pagination: { hasNext: false, nextCursor: null },
        });
      }),
    );
    renderTable();
    await screen.findByText("Blocked reading the ledger");

    fireEvent.click(screen.getByText("All Agents"));
    fireEvent.click(
      await screen.findByRole("option", { name: "Synthetic Reporter" }),
    );

    const destination = new URL(push.mock.calls.at(-1)?.[0] ?? "", origin);
    expect(destination.searchParams.get("agentId")).toBe(CONSULT.id);
  },
);

it.each(["not-a-uuid", "11111111-1111-4111-0111-111111111111"])(
  "ignores invalid agent ID %s while keeping valid filters",
  async (agentId) => {
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams(
        `type=yell&agentId=${agentId}&userId=u1`,
      ) as unknown as ReturnType<typeof useSearchParams>,
    );
    server.use(
      http.get(eventsUrl, ({ request }) => {
        const url = new URL(request.url);
        requests.push(url);
        if (url.searchParams.has("agentId")) {
          return HttpResponse.json({}, { status: 400 });
        }
        return events(YELL);
      }),
    );
    renderTable();

    expect(
      await screen.findByText("Blocked reading the ledger"),
    ).toBeInTheDocument();
    expect(screen.getByText("All Agents")).toBeInTheDocument();
    expect(requests[0].searchParams.has("agentId")).toBe(false);
    expect(requests[0].searchParams.get("userId")).toBe("u1");
  },
);

it("clears yell-only filters and the cursor when choosing a consult outcome, and keeps the agent", async () => {
  vi.mocked(useSearchParams).mockReturnValue(
    new URLSearchParams(
      `type=consult&agentId=${CONSULT.id}&userId=u1&yellStatus=unresolved&cursor=older`,
    ) as unknown as ReturnType<typeof useSearchParams>,
  );
  server.use(
    http.get(`${origin}/api/agents/options`, () =>
      HttpResponse.json({
        data: [],
        pagination: { hasNext: false, nextCursor: null },
      }),
    ),
  );
  renderTable();
  await screen.findByText("fetch");

  fireEvent.click(
    screen.getByRole("combobox", { name: "Filter by consult outcome" }),
  );
  fireEvent.click(await screen.findByRole("option", { name: "Answered" }));

  const destination = new URL(push.mock.calls.at(-1)?.[0] ?? "", origin);
  expect(destination.searchParams.get("outcome")).toBe("answered");
  expect(destination.searchParams.get("agentId")).toBe(CONSULT.id);
  expect(destination.searchParams.has("userId")).toBe(false);
  expect(destination.searchParams.has("yellStatus")).toBe(false);
  expect(destination.searchParams.has("cursor")).toBe(false);
});

it("shows a metadata-only consult without its withheld content", () => {
  const notStored = { __redacted: "log_content_policy" };
  render(
    <ConsultPayloads
      view={toConsultView({
        ...CONSULT,
        request: {
          ...notStored,
          kind: "annotation",
          artifact: { args: { name: "fetch", arguments: notStored } },
        },
        answer: null,
        diagnostics: null,
      } as ExternalConsult)}
    />,
  );

  expect(screen.getByText("Content not stored")).toBeInTheDocument();
  expect(screen.getByText("Tool: fetch")).toBeInTheDocument();
  expect(screen.queryByText(/log_content_policy/)).not.toBeInTheDocument();
  expect(screen.queryByText("No answer.")).not.toBeInTheDocument();
});

function renderTable() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <ConsultsTable />
    </QueryClientProvider>,
  );
}

const CONSULT = {
  id: "01999999-0000-7000-8000-000000000001",
  organizationId: "org",
  sessionId: "ses-1",
  callerId: "user:u1",
  agentId: null,
  createdAt: "2026-09-25T10:00:00.000Z",
  startedAt: "2026-09-25T10:00:00.000Z",
  durationMs: 812,
  role: "annotator",
  externalName: "jev.tool-call",
  backend: "jev",
  request: {
    kind: "annotation",
    artifact: {
      args: { name: "fetch", arguments: { url: "https://a.example" } },
    },
  },
  outcome: "answered",
  answer: { audience: "public" },
  rawResponse: null,
  httpStatus: 200,
  diagnostics: btoa(
    JSON.stringify({
      jev_diagnostics: {
        version: 1,
        model: "jev-1",
        attempts: ["ok"],
        labels: {
          delta_audience: {
            probabilities: { self: 0.05, internal: 0.4, public: 0.55 },
            decision: "public",
          },
        },
        elapsed_ms: 812,
      },
    }),
  ),
  diagnosticsTruncated: false,
  root: "root",
  trajectory: "t",
  callId: null,
  offerId: null,
  callDigest: null,
};

const YELL = {
  id: "01999999-0000-7000-8000-0000000000aa",
  callerId: "user:u1",
  agentId: null,
  agent: null,
  caller: null,
  callerApp: null,
  sessionId: "user:u1|run-1",
  toolCallId: "toolu_1",
  message: "Blocked reading the ledger",
  hasArchive: false,
  conversation: null,
  trace: null,
  createdAt: "2026-09-25T10:05:00.000Z",
  resolvedAt: null,
  resolvedBy: null,
};
