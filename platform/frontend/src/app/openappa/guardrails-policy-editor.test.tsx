import { archestraApiClient } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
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
  expect,
  type MockInstance,
  test,
  vi,
} from "vitest";
import { authClient } from "@/lib/clients/auth/auth-client";
import type { PolicyEnvironment } from "@/lib/guardrails-policy.query";
import { usePathname, useSearchParams } from "@/lib/navigation";
import { invalidatePolicyViews } from "@/lib/openappa-policy-views";
import { makeSession, makeUserPermissions } from "@/mocks/data/auth";
import { GuardrailsPolicyEditor } from "./guardrails-policy-editor";

vi.mock("@/components/editor");
vi.mock("@/lib/navigation");
vi.mock("sonner");
vi.mock("@/lib/clients/auth/auth-client");
// The registry's own launch link, which needs the Keeper agent and the config.
vi.mock("@/app/mcp/registry/_parts/server-rules-launch", () => ({
  SERVER_RULES_LABEL: "Edit Guardrails",
  ServerRulesButton: ({
    catalog,
    children,
  }: {
    catalog: { id: string };
    children: React.ReactNode;
  }) => <a href={`/chat?server=${catalog.id}`}>{children}</a>,
}));
const origin = "http://localhost:9000";
const url = `${origin}/api/guardrails-policy`;
const content = "[policy]\nversion = 2\n";
const policy = {
  organizationId: "org",
  revision: 1,
  content,
  contentHash: "hash",
  updatedBy: null,
  updatedAt: null,
};
const declarationsUrl = `${origin}/api/openappa/policy-declarations`;
const effectiveUrl = `${origin}/api/openappa/effective-policy`;
const current = {
  served: {
    kind: "current",
    rootRevision: 1,
    composedAt: "2026-01-01T00:00:00.000Z",
  },
  refusal: null,
};
const declarations = {
  batteries: [],
  repositoryFiles: [],
  unusedAliases: [],
  rootRevision: 1,
  lastError: null,
  composition: current,
  managedInGithub: false,
};
function battery(
  name: string,
  status: string,
  line: number,
  composed = status === "active",
) {
  return {
    entry: `${name}/policy.toml`,
    name,
    source: "bundled",
    packageHash: null,
    status,
    line,
    composed,
    servers: [],
    credentials: [],
    helpers: [],
    served: { status, composed },
  };
}
const effective = {
  organizationId: "org",
  content: `${content}[acme]\n`,
  contentHash: "0123456789abcdef",
  rootRevision: 1,
  installFingerprint: "fingerprint",
  compiledAt: "2026-01-01T00:00:00.000Z",
  lastError: null,
  lastErrorAt: null,
  composition: current,
};
const environmentsUrl = `${origin}/api/guardrails-policy/environments`;
const PRODUCTION = "6a1f0c4e-2b3d-4e5f-8a9b-0c1d2e3f4a5b";
const STAGING = "9c8b7a6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";
/** An environment with rules of its own, as the policy lists it. */
function environment(
  fields: Partial<PolicyEnvironment> & Pick<PolicyEnvironment, "id" | "name">,
): PolicyEnvironment {
  return {
    isDefault: false,
    newServersDefault: false,
    hasOverrides: true,
    revision: 1,
    servers: 1,
    canUpdate: true,
    ...fields,
  };
}
/** The built-in environment of an organization that never added another. */
const builtIn = environment({
  id: "default",
  name: "Default",
  isDefault: true,
  newServersDefault: true,
  hasOverrides: false,
  revision: 0,
  servers: 0,
});
/** The environments the policy lists, in its order. */
let environments: PolicyEnvironment[];
/** Each environment's own rules, by its id; one left out has none. */
let environmentRules: Record<string, string>;
/** The files each environment's own rules include, by its id; none for one left out. */
let environmentFiles: Record<
  string,
  { path: string; name: string; mcpServerRules: boolean; content: string }[]
>;
/** Each environment's effective policy, by its id; one left out has none composed. */
let environmentEffective: Record<string, string>;
let effectiveRequests = 0;
let pushState: MockInstance<typeof window.history.pushState>;
const server = setupServer();
beforeAll(() => {
  server.listen({ onUnhandledRequest: "error" });
  // The file palette scrolls its selected item into view; jsdom has no layout.
  Element.prototype.scrollIntoView = vi.fn();
  // The environment select captures the pointer, which jsdom lacks.
  Element.prototype.hasPointerCapture = vi.fn().mockReturnValue(false);
  Element.prototype.releasePointerCapture = vi.fn();
});
beforeEach(() => {
  vi.mocked(authClient.getSession).mockResolvedValue({
    data: makeSession(),
    error: null,
  } as Awaited<ReturnType<typeof authClient.getSession>>);
  archestraApiClient.setConfig({ baseUrl: origin });
  vi.mocked(usePathname).mockReturnValue("/openappa/policy");
  // Opening a file moves the URL; the test reads where to and remounts there.
  pushState = vi
    .spyOn(window.history, "pushState")
    .mockImplementation(() => {});
  window.localStorage.clear();
  effectiveRequests = 0;
  environments = [builtIn];
  environmentRules = {};
  environmentFiles = {};
  environmentEffective = {};
  server.use(
    http.get(environmentsUrl, () => HttpResponse.json(environments)),
    http.get(`${environmentsUrl}/:environment/files`, ({ params }) =>
      HttpResponse.json({
        files: environmentFiles[String(params.environment)] ?? [],
      }),
    ),
    http.get(`${environmentsUrl}/:environment`, ({ params }) => {
      const id = String(params.environment);
      const rules = environmentRules[id] ?? "";
      return HttpResponse.json({
        organizationId: "org",
        environmentRef: id,
        revision: rules ? 1 : 0,
        content: rules,
        contentHash: "hash",
        updatedBy: null,
        updatedAt: null,
      });
    }),
    http.get(`${environmentsUrl}/:environment/effective`, ({ params }) =>
      HttpResponse.json({
        content: environmentEffective[String(params.environment)] ?? null,
      }),
    ),
    http.get(`${origin}/api/user/permissions`, () =>
      HttpResponse.json(makeUserPermissions()),
    ),
    http.get(`${origin}/api/agents/chat-roster`, () =>
      HttpResponse.json([
        {
          id: "appa-agent",
          name: "Configuration Agent",
          scope: "org",
          builtIn: true,
          builtInAgentConfig: { name: "openappa-configuration-agent" },
          authorId: null,
          labels: [],
        },
      ]),
    ),
    http.get(url, () => HttpResponse.json(policy)),
    http.get(`${origin}/api/openappa/github-sync`, () =>
      HttpResponse.json({ enabled: true, source: null, hasPolicy: false }),
    ),
    http.get(declarationsUrl, () => HttpResponse.json(declarations)),
    // No validations unless a test saves some.
    http.get(`${origin}/api/openappa/policy-tests`, () =>
      HttpResponse.json(validations([])),
    ),
    http.get(`${origin}/api/openappa/policy-tests/runs`, () =>
      HttpResponse.json([]),
    ),
    http.post(`${origin}/api/openappa/policy-tests/inspect`, () =>
      HttpResponse.json({ files: [] }),
    ),
    http.get(`${origin}/api/openappa/github-sync/protection`, () =>
      HttpResponse.json(null),
    ),
    http.get(`${origin}/api/bootstrap`, () =>
      HttpResponse.json(null, { status: 401 }),
    ),
    http.get(effectiveUrl, () => {
      effectiveRequests += 1;
      return HttpResponse.json(effective);
    }),
  );
});
afterEach(() => {
  server.resetHandlers();
  pushState.mockRestore();
});
afterAll(() => {
  server.close();
  archestraApiClient.setConfig({ baseUrl: "" });
});
function validations(files: { path: string; content: string }[]) {
  return {
    source: "local",
    files,
    version: "v1",
    sourceCommit: null,
    directory: "tests",
    activeDirectory: "tests",
    error: null,
    environments: [{ environment: "default", name: "Default", folder: "" }],
    environmentsError: null,
    runsIn: files.map((file) => ({
      path: file.path,
      environment: "default",
      name: "Default",
    })),
  };
}

function mount(query = "") {
  vi.mocked(useSearchParams).mockReturnValue(
    new URLSearchParams(query) as unknown as ReturnType<typeof useSearchParams>,
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <GuardrailsPolicyEditor />
    </QueryClientProvider>,
  );
  return client;
}
const entryQuery = (entry: string) => new URLSearchParams({ entry }).toString();
/** The URL the page last moved to. */
const lastUrl = () => pushState.mock.calls.at(-1)?.[2];

test("the policy source says how an editor can change it", async () => {
  mount();

  expect(
    await screen.findByRole("textbox", { name: "Guardrails policy" }),
  ).toHaveAttribute("readonly");
  expect(
    await screen.findByRole("img", {
      name: "Read-only. Change this policy with the configuration agent in chat.",
    }),
  ).toBeVisible();
  expect(
    await screen.findByRole("link", { name: "Change in chat" }),
  ).toHaveAttribute("href", "/chat?agentId=appa-agent");
});

test("a reader sees the policy without a change action", async () => {
  server.use(
    http.get(`${origin}/api/user/permissions`, () =>
      HttpResponse.json(makeUserPermissions({ guardrailsPolicy: ["read"] })),
    ),
  );
  mount();

  expect(
    await screen.findByRole("textbox", { name: "Guardrails policy" }),
  ).toHaveAttribute("readonly");
  expect(
    screen.getByRole("img", {
      name: "Read-only. Ask an administrator to change this policy.",
    }),
  ).toBeVisible();
  expect(
    screen.queryByRole("link", { name: "Change in chat" }),
  ).not.toBeInTheDocument();
});

test("a repository-owned policy points editors to its repository", async () => {
  server.use(
    http.get(declarationsUrl, () =>
      HttpResponse.json({ ...declarations, managedInGithub: true }),
    ),
    http.get(`${origin}/api/openappa/github-sync`, () =>
      HttpResponse.json({
        enabled: true,
        githubWebUrl: "https://github.com",
        source: {
          repo: "example/policies",
          ref: "main",
          path: "appa.toml",
          lastSyncError: null,
        },
      }),
    ),
  );
  mount();

  expect(
    await screen.findByRole("textbox", { name: "Guardrails policy" }),
  ).toHaveAttribute("readonly");
  expect(
    await screen.findByRole("img", {
      name: "Read-only. Change this policy in its connected repository.",
    }),
  ).toBeVisible();
  expect(
    await screen.findByRole("link", { name: "Edit in repository" }),
  ).toHaveAttribute(
    "href",
    "https://github.com/example/policies/edit/main/appa.toml",
  );
  expect(
    screen.getByRole("link", { name: "Managed in GitHub" }),
  ).toHaveAttribute(
    "href",
    "https://github.com/example/policies/blob/main/appa.toml",
  );
  // The repository names the policy's file; the explorer shows it under that name.
  expect(
    within(screen.getByRole("navigation", { name: "Policy files" })).getByRole(
      "button",
      { name: "appa.toml" },
    ),
  ).toHaveAttribute("aria-current", "page");
  expect(
    screen.queryByRole("link", { name: "Change in chat" }),
  ).not.toBeInTheDocument();
});

test("the explorer separates the policy from its batteries, and a battery opens as one", async () => {
  const githubEntry = "batteries/github/appa.toml";
  server.use(
    http.get(declarationsUrl, () =>
      HttpResponse.json({
        ...declarations,
        batteries: [
          { ...battery("github", "active", 3), entry: githubEntry },
          battery("pending", "missing_credentials", 4),
        ],
      }),
    ),
    http.get(`${origin}/api/openappa/battery-policy-source`, ({ request }) => {
      expect(new URL(request.url).searchParams.get("entry")).toBe(githubEntry);
      return HttpResponse.json({
        entry: githubEntry,
        name: "github",
        content: '[[policy.tool]]\nname = "mcp/github/get_commit"\n',
      });
    }),
  );
  mount(entryQuery(githubEntry));

  expect(
    await screen.findByRole("textbox", {
      name: "GitHub battery policy TOML",
    }),
  ).toHaveValue('[[policy.tool]]\nname = "mcp/github/get_commit"\n');
  expect(
    screen.queryByRole("textbox", { name: "Guardrails policy" }),
  ).not.toBeInTheDocument();

  const explorer = screen.getByRole("navigation", { name: "Policy files" });
  expect(
    within(explorer).getByRole("button", { name: "Organization policy" }),
  ).toHaveAttribute("aria-expanded", "true");
  // Two batteries, each in its own folder, under the Batteries section.
  expect(
    await within(explorer).findByRole("button", { name: /^Batteries\s*2$/ }),
  ).toBeVisible();
  expect(
    within(explorer).getByRole("button", { name: /appa\.toml\s*Enforced/ }),
  ).toHaveAttribute("aria-current", "page");
  expect(
    within(explorer).getByRole("button", {
      name: /policy\.toml\s*Needs a credential/,
    }),
  ).not.toHaveAttribute("aria-current");
  // The bar names what is open, so a battery never reads as the policy's own text.
  expect(screen.getByTestId("policy-file-kind")).toHaveTextContent("Battery");

  await userEvent.click(
    within(explorer).getByRole("button", { name: "policy.toml" }),
  );
  expect(lastUrl()).toBe("/openappa/policy");
});

test("the file palette searches batteries by their status and opens the chosen file", async () => {
  server.use(
    http.get(declarationsUrl, () =>
      HttpResponse.json({
        ...declarations,
        batteries: [
          battery("acme", "active", 3),
          battery("globex", "missing_credentials", 4),
        ],
      }),
    ),
  );
  mount();
  await screen.findByRole("textbox", { name: "Guardrails policy" });

  await userEvent.click(
    screen.getByRole("button", { name: "Open a policy file" }),
  );
  await userEvent.type(
    await screen.findByPlaceholderText("Go to file"),
    "credential",
  );
  expect(screen.getByRole("option", { name: /globex/ })).toBeVisible();
  expect(
    screen.queryByRole("option", { name: /acme/ }),
  ).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole("option", { name: /globex/ }));
  expect(lastUrl()).toBe(
    `/openappa/policy?${entryQuery("globex/policy.toml")}`,
  );
});

test("the explorer lists the repository's files in their folders, and a file opens read-only with its edit link", async () => {
  const entry = "mcp/payments_api.toml";
  const text =
    '[policy]\nversion = 2\n\n[[policy.tool]]\nname = "payments_api__refund_payment"\n';
  server.use(
    http.get(declarationsUrl, () =>
      HttpResponse.json({
        ...declarations,
        managedInGithub: true,
        repositoryFiles: [{ path: entry }, { path: "shared/rules.toml" }],
      }),
    ),
    http.get(`${origin}/api/openappa/github-sync`, () =>
      HttpResponse.json({
        enabled: true,
        hasPolicy: true,
        githubWebUrl: "https://github.com",
        provider: "github",
        source: { repo: "example/policies", ref: "main", path: "appa.toml" },
        selfService: { enabled: true, setting: true, directory: "mcp" },
      }),
    ),
    http.get(`${origin}/api/openappa/battery-policy-source`, ({ request }) => {
      expect(new URL(request.url).searchParams.get("entry")).toBe(entry);
      return HttpResponse.json({
        entry,
        name: entry,
        kind: "repository",
        content: text,
      });
    }),
  );
  mount();
  const explorer = screen.getByRole("navigation", { name: "Policy files" });
  expect(
    await within(explorer).findByRole("button", {
      name: /^Included files\s*2$/,
    }),
  ).toBeVisible();
  expect(within(explorer).getByRole("button", { name: "mcp" })).toBeVisible();
  expect(
    within(explorer).getByRole("button", { name: "shared" }),
  ).toBeVisible();
  expect(
    within(explorer).getByRole("button", { name: "rules.toml" }),
  ).toBeVisible();
  await userEvent.click(
    within(explorer).getByRole("button", { name: "payments_api.toml" }),
  );
  expect(lastUrl()).toBe(`/openappa/policy?${entryQuery(entry)}`);
  cleanup();

  mount(entryQuery(entry));
  expect(
    await screen.findByRole("textbox", { name: "mcp/payments_api.toml TOML" }),
  ).toHaveValue(text);
  await waitFor(() =>
    expect(screen.getByTestId("policy-file-kind")).toHaveTextContent(
      "MCP server rules",
    ),
  );
  expect(
    screen.getByRole("img", {
      name: "Read-only. Change this file in its connected repository.",
    }),
  ).toBeVisible();
  expect(
    await screen.findByRole("link", { name: "Edit in repository" }),
  ).toHaveAttribute(
    "href",
    "https://github.com/example/policies/edit/main/mcp/payments_api.toml",
  );
});

test("battery source remains available when root policy and GitHub sync fail", async () => {
  const entry = "batteries/github/appa.toml";
  server.use(
    http.get(url, () => new HttpResponse(null, { status: 500 })),
    http.get(
      `${origin}/api/openappa/github-sync`,
      () => new HttpResponse(null, { status: 500 }),
    ),
    http.get(`${origin}/api/openappa/battery-policy-source`, () =>
      HttpResponse.json({
        entry,
        name: "github",
        content: '[[policy.tool]]\nname = "mcp/github/get_commit"\n',
      }),
    ),
  );
  mount(entryQuery(entry));
  expect(
    await screen.findByRole("textbox", { name: "GitHub battery policy TOML" }),
  ).toHaveValue('[[policy.tool]]\nname = "mcp/github/get_commit"\n');
});

test("policy invalidation refreshes the displayed battery source", async () => {
  const entry = "batteries/github/appa.toml";
  let batteryContent = 'name = "mcp/github/get_commit"';
  server.use(
    http.get(`${origin}/api/openappa/battery-policy-source`, () =>
      HttpResponse.json({
        entry,
        name: "github",
        content: batteryContent,
      }),
    ),
  );
  const client = mount(entryQuery(entry));
  const source = await screen.findByRole("textbox", {
    name: "GitHub battery policy TOML",
  });
  expect(source).toHaveValue(batteryContent);
  batteryContent = 'name = "mcp/github/get_issue"';
  await invalidatePolicyViews(client);
  await waitFor(() => expect(source).toHaveValue(batteryContent));
});

test("the outline lists the open file's rules, and a rule opens at its line", async () => {
  server.use(
    http.get(url, () =>
      HttpResponse.json({
        ...policy,
        content:
          '[policy]\nversion = 2\n\n[[policy.tool]]\nname = "docs__read"\n\n[[policy.tool]]\nname = "blog__publish"\n',
      }),
    ),
  );
  mount();
  const outline = screen.getByRole("complementary", { name: "Rule outline" });
  await userEvent.click(
    await within(outline).findByRole("button", { name: /blog__publish/ }),
  );
  expect(lastUrl()).toBe("/openappa/policy?line=8");
  expect(
    within(outline).getByRole("button", { name: /docs__read/ }),
  ).toBeVisible();
  cleanup();

  // The rule the line falls in is the outline's current one.
  mount("line=8");
  expect(
    await within(
      screen.getByRole("complementary", { name: "Rule outline" }),
    ).findByRole("button", { name: /blog__publish/ }),
  ).toHaveAttribute("aria-current", "location");
  expect(screen.getByText("Line 8")).toBeVisible();
});

test("the explorer counts the batteries the composition does not enforce", async () => {
  server.use(
    http.get(declarationsUrl, () =>
      HttpResponse.json({
        ...declarations,
        batteries: [
          battery("acme", "active", 3),
          battery("globex", "missing_credentials", 5),
          battery("initech", "active", 7),
        ],
      }),
    ),
  );
  mount();
  expect(
    await screen.findByRole("link", { name: "1 not enforced" }),
  ).toHaveAttribute("href", "/openappa/batteries?status=attention");
  expect(screen.queryByTestId("composition-notice")).not.toBeInTheDocument();
});

test("a refusal that keeps an earlier composition says so above the source", async () => {
  server.use(
    http.get(declarationsUrl, () =>
      HttpResponse.json({
        ...declarations,
        batteries: [battery("acme", "active", 3)],
        rootRevision: 2,
        lastError: "acme: unknown trust rank",
        composition: {
          served: {
            kind: "previous",
            rootRevision: 1,
            composedAt: "2026-01-01T00:00:00.000Z",
            batteries: [{ name: "acme", status: "active", composed: true }],
          },
          refusal: {
            message: "acme: unknown trust rank",
            at: "2026-01-02T00:00:00.000Z",
            rootRevision: 2,
          },
        },
      }),
    ),
  );
  mount();
  const notice = await screen.findByTestId("composition-notice");
  expect(notice).toHaveTextContent("Revision 2 was refused");
  expect(notice).toHaveTextContent("stays enforced");
  expect(
    screen.queryByRole("link", { name: /not enforced/ }),
  ).not.toBeInTheDocument();
});

test("a refusal with no earlier composition says nothing is enforced", async () => {
  server.use(
    http.get(declarationsUrl, () =>
      HttpResponse.json({
        ...declarations,
        batteries: [battery("acme", "active", 3)],
        lastError: "acme: unknown trust rank",
        composition: {
          served: { kind: "root_only" },
          refusal: {
            message: "acme: unknown trust rank",
            at: "2026-01-02T00:00:00.000Z",
            rootRevision: 1,
          },
        },
      }),
    ),
  );
  mount();
  expect(await screen.findByTestId("composition-notice")).toHaveTextContent(
    "Nothing is enforced",
  );
});

test("the effective policy is fetched only once its view is selected", async () => {
  server.use(
    http.get(effectiveUrl, () => {
      effectiveRequests += 1;
      return HttpResponse.json({
        ...effective,
        rootRevision: 2,
        lastError: "acme: unknown trust rank",
        composition: {
          served: {
            kind: "previous",
            rootRevision: 1,
            composedAt: "2026-01-01T00:00:00.000Z",
            batteries: [],
          },
          refusal: {
            message: "acme: unknown trust rank",
            at: "2026-01-02T00:00:00.000Z",
            rootRevision: 2,
          },
        },
      });
    }),
  );
  mount();
  await screen.findByRole("textbox", { name: "Guardrails policy" });
  expect(
    screen.queryByRole("textbox", { name: "Effective guardrails policy" }),
  ).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole("tab", { name: "Effective" }));
  expect(lastUrl()).toBe("/openappa/policy?view=effective");
  expect(effectiveRequests).toBe(0);
  cleanup();

  mount("view=effective");
  expect(
    await screen.findByRole("textbox", { name: "Effective guardrails policy" }),
  ).toHaveValue(effective.content);
  expect(effectiveRequests).toBe(1);
  expect(screen.getByTestId("effective-policy-error")).toHaveTextContent(
    "acme: unknown trust rank",
  );
  expect(screen.getByTestId("effective-policy")).toHaveAttribute(
    "data-composition",
    "refused-serving-previous",
  );
  expect(screen.getByTestId("effective-policy-error")).toHaveTextContent(
    "Revision 2 was refused. The runtime still enforces this document, composed from revision 1.",
  );
  expect(screen.getByText("Still enforced: revision 1")).toBeVisible();
  expect(
    screen.getByRole("textbox", { name: "Effective guardrails policy" }),
  ).toHaveAttribute("readonly");
});

test("the composed view names the batteries whose rules are left out until they are set up", async () => {
  server.use(
    http.get(declarationsUrl, () =>
      HttpResponse.json({
        ...declarations,
        batteries: [
          battery("acme", "active", 3),
          battery("globex", "missing_credentials", 5),
          battery("initech", "server_missing", 7),
          // An organization-wide battery composes though no rule routes to it.
          battery("hooli", "unrouted", 9, true),
        ],
      }),
    ),
  );
  mount("view=effective");
  const stubs = await screen.findByTestId("effective-policy-stubs");
  expect(stubs).toHaveTextContent("globex");
  expect(stubs).toHaveTextContent("initech");
  expect(stubs).not.toHaveTextContent("acme");
  expect(stubs).not.toHaveTextContent("hooli");
});

test("the composed view lists no stub while every battery is active", async () => {
  server.use(
    http.get(declarationsUrl, () =>
      HttpResponse.json({
        ...declarations,
        batteries: [battery("acme", "active", 3)],
      }),
    ),
  );
  mount("view=effective");
  await screen.findByRole("textbox", { name: "Effective guardrails policy" });
  expect(
    screen.queryByTestId("effective-policy-stubs"),
  ).not.toBeInTheDocument();
});

test("the files and the rule outline show only in the Source view", async () => {
  mount();
  expect(
    await screen.findByRole("textbox", { name: "Guardrails policy" }),
  ).toHaveAttribute("readonly");
  // A revision label beside a read-only source reads as unsaved edits.
  expect(screen.queryByText(/^Revision \d+$/)).not.toBeInTheDocument();
  expect(screen.queryByText("Not yet saved")).not.toBeInTheDocument();
  expect(screen.getAllByRole("tablist")).toHaveLength(1);
  expect(
    screen.getByRole("navigation", { name: "Policy files" }),
  ).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Hide files" }));
  expect(
    screen.queryByRole("navigation", { name: "Policy files" }),
  ).not.toBeInTheDocument();
  cleanup();

  // The choice is remembered for the next visit.
  mount();
  await screen.findByRole("textbox", { name: "Guardrails policy" });
  await userEvent.click(
    await screen.findByRole("button", { name: "Show files" }),
  );
  expect(
    screen.getByRole("navigation", { name: "Policy files" }),
  ).toBeVisible();
  cleanup();

  mount("view=effective");
  await screen.findByRole("textbox", { name: "Effective guardrails policy" });
  expect(
    screen.queryByRole("navigation", { name: "Policy files" }),
  ).not.toBeInTheDocument();
  expect(
    screen.queryByRole("complementary", { name: "Rule outline" }),
  ).not.toBeInTheDocument();
  expect(
    screen.getByText(
      "What the runtime enforces including batteries and self-service MCP guardrails.",
    ),
  ).toBeVisible();
});

test("a member with no Guardrails permission sees only their MCP servers' rules files, and which they may change", async () => {
  const payments = "mcp/payments_api.toml";
  const helpdesk = "mcp/helpdesk.toml";
  const text = "[policy]\nversion = 2\n";
  let organizationReads = 0;
  const refuse = () => {
    organizationReads += 1;
    return HttpResponse.json(
      { error: { message: "Forbidden" } },
      { status: 403 },
    );
  };
  server.use(
    http.get(`${origin}/api/user/permissions`, () =>
      HttpResponse.json(
        makeUserPermissions({
          guardrailsPolicy: [],
          organizationSettings: [],
          log: [],
        }),
      ),
    ),
    http.get(declarationsUrl, refuse),
    http.get(effectiveUrl, refuse),
    http.get(url, refuse),
    http.get(environmentsUrl, refuse),
    http.get(`${origin}/api/openappa/battery-policy-source`, refuse),
    http.get(`${origin}/api/openappa/server-rules/files`, () =>
      HttpResponse.json({
        files: [
          {
            path: payments,
            servers: [{ id: "payments", name: "payments_api" }],
            canEdit: true,
          },
          {
            path: helpdesk,
            servers: [{ id: "helpdesk", name: "helpdesk" }],
            canEdit: false,
          },
        ],
      }),
    ),
    http.get(`${origin}/api/openappa/server-rules/source`, ({ request }) => {
      const entry = new URL(request.url).searchParams.get("entry") ?? "";
      return HttpResponse.json({
        entry,
        name: entry,
        kind: "repository",
        content: `# ${entry}\n${text}`,
      });
    }),
  );
  mount();

  // The first file opens: the policy itself is not theirs to land on.
  expect(
    await screen.findByRole("textbox", { name: `${payments} TOML` }),
  ).toHaveValue(`# ${payments}\n${text}`);
  const explorer = screen.getByRole("navigation", { name: "Policy files" });
  expect(within(explorer).getByText("MCP server rules")).toBeVisible();
  expect(
    within(explorer).queryByText("Organization policy"),
  ).not.toBeInTheDocument();
  expect(within(explorer).queryByText("Batteries")).not.toBeInTheDocument();
  expect(
    within(explorer).getByRole("button", { name: "payments_api.toml" }),
  ).toBeVisible();
  // The composed policy is not theirs to read.
  expect(
    screen.queryByRole("tab", { name: "Effective" }),
  ).not.toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Edit Guardrails" })).toHaveAttribute(
    "href",
    "/chat?server=payments",
  );
  await userEvent.click(
    within(explorer).getByRole("button", { name: /^helpdesk\.toml/ }),
  );
  expect(lastUrl()).toBe(`/openappa/policy?${entryQuery(helpdesk)}`);
  cleanup();

  // A file they may read and not change says what changing it takes; a
  // link to the composed view stays on the source.
  mount(`${entryQuery(helpdesk)}&view=effective`);
  expect(
    await screen.findByRole("textbox", { name: `${helpdesk} TOML` }),
  ).toBeVisible();
  expect(
    await screen.findByRole("img", {
      name: "Read-only. Changing these rules takes edit access to helpdesk in the MCP registry.",
    }),
  ).toBeVisible();
  expect(
    screen.queryByRole("link", { name: "Edit Guardrails" }),
  ).not.toBeInTheDocument();
  expect(organizationReads).toBe(0);
});

const sendExternal = {
  path: "mail/send-external.appa",
  content:
    '# Customer mail stays inside\n\nmcp/gmail/send_email {\n  to: "someone@outside.example"\n}\nexpect deny\n',
};
const smoke = {
  path: "smoke.appa",
  content:
    '# Listing files is allowed\n\nmcp/files/list {\n  path: "/"\n}\nexpect allow\n',
};
function recordedRun(
  id: string,
  createdAt: string,
  sendExternalFails: boolean,
) {
  return {
    id,
    createdBy: "Pat Morgan",
    createdAt,
    trigger: "manual",
    source: "local",
    sourceVersion: "v1",
    sourceCommit: null,
    definitionHash: "definition",
    policyRevision: 1,
    policyHash: "policy",
    effectivePolicyHash: "effective",
    engineVersion: "1.0.0",
    draft: false,
    validation: { valid: true, errors: [], warnings: [] },
    files: [
      {
        path: sendExternal.path,
        contentHash: "a",
        assertionCount: 1,
        status: sendExternalFails ? "failed" : "passed",
        durationMs: 40,
        steps: [
          sendExternalFails
            ? {
                line: 3,
                tool: "mcp/gmail/send_email",
                expected: "deny",
                actual: "allow",
                status: "failed",
                reasons: [
                  "The catch-all for the mail server allowed the call.",
                ],
              }
            : {
                line: 3,
                tool: "mcp/gmail/send_email",
                expected: "deny",
                actual: "deny",
                status: "passed",
              },
        ],
      },
      {
        path: smoke.path,
        contentHash: "b",
        assertionCount: 1,
        status: "passed",
        durationMs: 10,
        steps: [
          {
            line: 3,
            tool: "mcp/files/list",
            expected: "allow",
            actual: "allow",
            status: "passed",
          },
        ],
      },
    ],
  };
}
/** Two saved validations: one failed in the latest run, and passed in the run before. */
function saveValidations() {
  server.use(
    http.get(`${origin}/api/openappa/policy-tests`, () =>
      HttpResponse.json(validations([sendExternal, smoke])),
    ),
    http.get(`${origin}/api/openappa/policy-tests/runs`, () =>
      HttpResponse.json([
        recordedRun("run-2", "2026-01-02T10:00:00.000Z", true),
        recordedRun("run-1", "2026-01-01T10:00:00.000Z", false),
      ]),
    ),
    http.post(`${origin}/api/openappa/policy-tests/inspect`, () =>
      HttpResponse.json({
        files: [sendExternal, smoke].map((file) => ({
          path: file.path,
          error: null,
        })),
      }),
    ),
  );
}

test("the explorer lists the validations with how their last run went, and one opens from it", async () => {
  saveValidations();
  mount();
  const explorer = screen.getByRole("navigation", { name: "Policy files" });

  expect(
    await within(explorer).findByRole("button", { name: /^Validations\s*2$/ }),
  ).toBeVisible();
  expect(
    await within(explorer).findByRole("button", {
      name: /send-external\.appa\s*Failed/,
    }),
  ).toBeVisible();
  expect(
    within(explorer).getByRole("button", { name: /smoke\.appa\s*Passed/ }),
  ).toBeVisible();
  expect(
    within(explorer).getByRole("button", { name: "Run all validations" }),
  ).toBeEnabled();

  await userEvent.click(
    within(explorer).getByRole("button", { name: /send-external\.appa/ }),
  );
  expect(lastUrl()).toBe(
    `/openappa/policy?${entryQuery("validation:mail/send-external.appa")}`,
  );
});

test("an open validation shows what its last run decided, under the step that failed", async () => {
  saveValidations();
  mount(entryQuery("validation:mail/send-external.appa"));

  expect(
    await screen.findByRole("textbox", {
      name: "Policy validation mail/send-external.appa",
    }),
  ).toHaveValue(sendExternal.content);
  await waitFor(() =>
    expect(screen.getByTestId("validation-status")).toHaveTextContent("Failed"),
  );
  const outcome = within(screen.getByTestId("editor-zones"));
  expect(await outcome.findByText("deny")).toBeVisible();
  expect(outcome.getByText("allow")).toBeVisible();
  expect(
    outcome.getByText("The catch-all for the mail server allowed the call."),
  ).toBeVisible();
});

test("a run's dot shows that run's result, and Back to latest returns", async () => {
  saveValidations();
  mount(entryQuery("validation:mail/send-external.appa"));
  await waitFor(() =>
    expect(screen.getByTestId("validation-status")).toHaveTextContent("Failed"),
  );

  const runs = screen.getByRole("list", { name: "This file's last runs" });
  await userEvent.click(
    within(runs).getByRole("button", { name: /: Passed$/ }),
  );
  expect(screen.getByTestId("validation-status")).toHaveTextContent("Passed");

  await userEvent.click(screen.getByRole("button", { name: "Back to latest" }));
  expect(screen.getByTestId("validation-status")).toHaveTextContent("Failed");
});

test("the problems panel lists each failure and opens it at its line", async () => {
  saveValidations();
  mount();
  const problems = await screen.findByRole("region", {
    name: "Validation problems",
  });
  // The panel is open until it is folded.
  expect(
    within(problems).getByRole("button", { name: "Hide problems" }),
  ).toHaveAttribute("aria-expanded", "true");

  await userEvent.click(
    await within(problems).findByRole("button", {
      name: /mcp\/gmail\/send_email.*expected deny, got allow/,
    }),
  );
  const moved = new URL(String(lastUrl()), origin).searchParams;
  expect(moved.get("entry")).toBe("validation:mail/send-external.appa");
  expect(moved.get("line")).toBe("3");
});

test("an edited validation is tested as a draft, then saved", async () => {
  saveValidations();
  let previewed: unknown;
  let saved: unknown;
  server.use(
    http.post(
      `${origin}/api/openappa/policy-tests/preview`,
      async ({ request }) => {
        previewed = await request.json();
        const run = recordedRun("draft", "2026-01-03T10:00:00.000Z", false);
        return HttpResponse.json({
          ...run,
          draft: true,
          files: [run.files[0]],
        });
      },
    ),
    http.put(`${origin}/api/openappa/policy-tests`, async ({ request }) => {
      saved = await request.json();
      return HttpResponse.json({
        ...validations([sendExternal, smoke]),
        version: "v2",
      });
    }),
  );
  mount(entryQuery("validation:mail/send-external.appa"));
  const editor = await screen.findByRole("textbox", {
    name: "Policy validation mail/send-external.appa",
  });
  await waitFor(() => expect(editor).not.toHaveAttribute("readonly"));
  expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();

  await userEvent.type(editor, "# more");
  const edited = `${sendExternal.content}# more`;
  // The recorded result described the saved text, not this one.
  expect(screen.getByTestId("validation-status")).toHaveTextContent("Not run");

  await userEvent.click(screen.getByRole("button", { name: "Test draft" }));
  await waitFor(() =>
    expect(screen.getByTestId("validation-status")).toHaveTextContent("Passed"),
  );
  expect(previewed).toMatchObject({
    files: [{ path: sendExternal.path, content: edited }],
    sourceVersion: "v1",
  });

  await userEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() =>
    expect(saved).toEqual({
      files: [{ path: sendExternal.path, content: edited }, smoke],
      expectedVersion: "v1",
    }),
  );
});

test("New validation opens the chat with the policy agent, on a request to write one", async () => {
  saveValidations();
  mount();

  const link = await screen.findByRole("link", { name: "New validation" });
  const href = new URL(link.getAttribute("href") ?? "", origin);
  expect(href.pathname).toBe("/chat");
  expect(href.searchParams.get("agentId")).toBe("appa-agent");
  expect(href.searchParams.get("user_prompt")).toMatch(/validat/i);
});

test("validations kept in a repository are read-only", async () => {
  saveValidations();
  server.use(
    http.get(`${origin}/api/openappa/policy-tests`, () =>
      HttpResponse.json({
        ...validations([sendExternal, smoke]),
        source: "github",
      }),
    ),
  );
  mount(entryQuery("validation:mail/send-external.appa"));

  expect(
    await screen.findByRole("textbox", {
      name: "Policy validation mail/send-external.appa",
    }),
  ).toHaveAttribute("readonly");
  expect(
    screen.queryByRole("button", { name: "Save" }),
  ).not.toBeInTheDocument();
  expect(
    screen.getByRole("img", {
      name: "Read-only. Change this validation in its repository.",
    }),
  ).toBeVisible();
});

test("a battery whose rules are off says why in plain words, and its settings open in place", async () => {
  const notion = {
    ...battery("notion", "missing_credentials", 3),
    scope: "catalogs",
  };
  server.use(
    http.get(declarationsUrl, () =>
      HttpResponse.json({ ...declarations, batteries: [notion] }),
    ),
    http.get(`${origin}/api/openappa/battery-policy-source`, () =>
      HttpResponse.json({
        entry: notion.entry,
        name: "notion",
        kind: "battery",
        content: "[notion]\n",
      }),
    ),
    http.get(`${origin}/api/openappa/batteries`, () =>
      HttpResponse.json([
        {
          name: "notion",
          description: "Notion rules",
          source: "bundled",
          contentHash: null,
          namespaces: ["notion"],
          annotators: [],
          scope: "catalogs",
          helpers: [],
          credentials: [],
          setup: null,
          installs: [],
        },
      ]),
    ),
    http.get(`${origin}/api/internal_mcp_catalog`, () => HttpResponse.json([])),
    http.get(`${origin}/api/internal_mcp_catalog/registry/issue-index`, () =>
      HttpResponse.json({ catalogItems: [], servers: [] }),
    ),
    http.get(`${origin}/api/credentials`, () => HttpResponse.json([])),
  );
  mount(entryQuery(notion.entry));

  expect(
    await screen.findByText(
      /These rules are off\. This battery looks things up with an API token/,
    ),
  ).toBeVisible();
  await userEvent.click(
    screen.getByRole("button", { name: "Choose a credential" }),
  );

  const dialog = await screen.findByRole("dialog", { name: /notion/ });
  expect(within(dialog).getByText("Notion rules")).toBeVisible();
  // The reader stays on the file they were reading.
  expect(pushState).not.toHaveBeenCalled();
});

/** The built-in environment beside one with rules of its own and one without. */
function severalEnvironments() {
  environments = [
    builtIn,
    environment({ id: PRODUCTION, name: "Production" }),
    environment({ id: STAGING, name: "Staging", hasOverrides: false }),
  ];
}
const environmentSelect = () =>
  screen.findByRole("combobox", { name: "Environment" });
const explorerSections = () =>
  within(screen.getByRole("navigation", { name: "Policy files" }))
    .getAllByRole("button", { expanded: true })
    .map((button) => button.textContent);

test("with several environments, the page opens on the built-in one, and the URL names any other", async () => {
  severalEnvironments();
  mount();

  const select = await environmentSelect();
  expect(select).toHaveTextContent("Default");
  // Its value names an environment: no caption stands before it.
  expect(screen.queryByText("Environment")).not.toBeInTheDocument();
  await userEvent.click(select);
  // As the API orders them: the built-in one first.
  expect(
    screen
      .getAllByRole("option")
      .map((option) => within(option).getByText(/^[A-Z][a-z]+$/).textContent),
  ).toEqual(["Default", "Production", "Staging"]);
  await userEvent.click(screen.getByRole("option", { name: /^Staging/ }));
  expect(lastUrl()).toBe(`/openappa/policy?environment=${STAGING}`);
  cleanup();

  // The URL's environment is the one shown; the built-in one is left out of it.
  mount(`environment=${STAGING}`);
  expect(await environmentSelect()).toHaveTextContent("Staging");
  await userEvent.click(await environmentSelect());
  await userEvent.click(screen.getByRole("option", { name: /^Default/ }));
  expect(lastUrl()).toBe("/openappa/policy");
  cleanup();

  // The open view stays where it was.
  mount(`view=effective&environment=${STAGING}`);
  await userEvent.click(await environmentSelect());
  await userEvent.click(screen.getByRole("option", { name: /^Production/ }));
  expect(lastUrl()).toBe(
    `/openappa/policy?view=effective&environment=${PRODUCTION}`,
  );
});

test("every environment's option says how it stands to the built-in one, and each can be chosen", async () => {
  severalEnvironments();
  mount();

  await userEvent.click(await environmentSelect());
  expect(
    screen.getAllByRole("option").map((option) => option.textContent),
  ).toEqual([
    "DefaultEvery environment follows it",
    "ProductionHas its own rules",
    "StagingFollows Default",
  ]);
  // Read aloud, the name and its status are two sentences.
  expect(
    screen.getByRole("option", { name: "Production. Has its own rules" }),
  ).toBeInTheDocument();
  expect(screen.getByRole("option", { name: /^Staging/ })).not.toHaveAttribute(
    "aria-disabled",
    "true",
  );
});

test("a link to an environment the reader cannot open shows the built-in one", async () => {
  severalEnvironments();
  mount("environment=4d3c2b1a-0f9e-4d8c-8b7a-6f5e4d3c2b1a");

  expect(await environmentSelect()).toHaveTextContent("Default");
  expect(
    await screen.findByRole("textbox", { name: "Guardrails policy" }),
  ).toHaveValue(content);
});

test("one environment leaves nothing to choose, and the policy keeps its name", async () => {
  mount();

  await screen.findByRole("textbox", { name: "Guardrails policy" });
  expect(explorerSections()[0]).toBe("Organization policy");
  expect(screen.getByTestId("policy-file-kind")).toHaveTextContent(
    "Organization policy",
  );
  expect(
    screen.queryByRole("button", { name: "Environment rules" }),
  ).not.toBeInTheDocument();
  expect(
    screen.queryByRole("combobox", { name: "Environment" }),
  ).not.toBeInTheDocument();
});

/** Default's battery and validation, beside a validation of Production's own. */
function filesOfTwoEnvironments() {
  const own = {
    path: "environments/Production/merge.appa",
    content: "# Merges need a review\n",
  };
  server.use(
    http.get(declarationsUrl, () =>
      HttpResponse.json({
        ...declarations,
        batteries: [battery("acme", "active", 3)],
      }),
    ),
    http.get(`${origin}/api/openappa/policy-tests`, () =>
      HttpResponse.json({
        ...validations([smoke, own]),
        environments: [
          { environment: "default", name: "Default", folder: "" },
          {
            environment: PRODUCTION,
            name: "Production",
            folder: "environments/Production",
          },
        ],
        runsIn: [
          { path: smoke.path, environment: "default", name: "Default" },
          { path: own.path, environment: PRODUCTION, name: "Production" },
        ],
      }),
    ),
    http.post(`${origin}/api/openappa/policy-tests/inspect`, () =>
      HttpResponse.json({
        files: [
          { path: smoke.path, error: null },
          { path: own.path, error: null },
        ],
      }),
    ),
  );
}

test("the built-in environment lists the policy's files, named after it, and nothing of another environment", async () => {
  severalEnvironments();
  filesOfTwoEnvironments();
  mount();

  const explorer = within(
    screen.getByRole("navigation", { name: "Policy files" }),
  );
  await explorer.findByRole("button", { name: /^Batteries/ });
  await explorer.findByRole("button", { name: /smoke\.appa/ });
  expect(explorerSections()[0]).toBe("Organization policy");
  expect(screen.getByTestId("policy-file-kind")).toHaveTextContent(
    "Organization policy",
  );
  expect(
    explorer.queryByRole("button", { name: "Environment rules" }),
  ).not.toBeInTheDocument();
  expect(
    explorer.queryByRole("button", { name: /merge\.appa/ }),
  ).not.toBeInTheDocument();

  await userEvent.click(
    screen.getByRole("button", { name: "Open a policy file" }),
  );
  await screen.findByPlaceholderText("Go to file");
  expect(
    screen.getByText(
      "Search the organization policy, batteries, included files and validations.",
    ),
  ).toBeInTheDocument();
  expect(screen.getByRole("option", { name: /acme/ })).toBeVisible();
  expect(
    screen.queryByRole("option", { name: /Merges need a review/ }),
  ).not.toBeInTheDocument();
});

test("the problems panel lists the failures of the selected environment's validations alone", async () => {
  severalEnvironments();
  filesOfTwoEnvironments();
  // Production's validation failed in the latest run; Default's passed.
  const run = recordedRun("run-1", "2026-01-01T10:00:00.000Z", false);
  server.use(
    http.get(`${origin}/api/openappa/policy-tests/runs`, () =>
      HttpResponse.json([
        {
          ...run,
          files: [
            ...run.files.filter((file) => file.path === smoke.path),
            {
              path: "environments/Production/merge.appa",
              contentHash: "c",
              assertionCount: 1,
              status: "failed",
              durationMs: 20,
              steps: [
                {
                  line: 3,
                  tool: "mcp/github/merge_pull_request",
                  expected: "deny",
                  actual: "allow",
                  status: "failed",
                  reasons: ["No rule of Production's asked for a review."],
                },
              ],
            },
          ],
        },
      ]),
    ),
  );
  const failure = { name: /mcp\/github\/merge_pull_request.*expected deny/ };

  mount();
  await within(
    screen.getByRole("navigation", { name: "Policy files" }),
  ).findByRole("button", { name: /smoke\.appa/ });
  expect(
    within(
      await screen.findByRole("region", { name: "Validation problems" }),
    ).queryByRole("button", failure),
  ).not.toBeInTheDocument();
  cleanup();

  mount(`environment=${PRODUCTION}`);
  expect(
    await within(
      await screen.findByRole("region", { name: "Validation problems" }),
    ).findByRole("button", failure),
  ).toBeVisible();
});

test("another environment lists its own rules and validations alone, and a file the link names is ignored", async () => {
  severalEnvironments();
  filesOfTwoEnvironments();
  const rules = '[[policy.tool]]\nname = "mcp/github/merge_pull_request"\n';
  environmentRules = { [PRODUCTION]: rules };
  // A link left over from the built-in environment's files.
  mount(`${entryQuery("acme/policy.toml")}&environment=${PRODUCTION}`);

  expect(
    await screen.findByRole("textbox", {
      name: "Production environment rules",
    }),
  ).toHaveValue(rules);
  expect(
    screen.getByRole("textbox", { name: "Production environment rules" }),
  ).toHaveAttribute("readonly");
  expect(screen.getByTestId("policy-file-kind")).toHaveTextContent(
    "Environment rules",
  );
  expect(
    screen.getByRole("button", { name: "Open a policy file" }),
  ).toHaveTextContent("environments/Production/appa.toml");
  const explorer = within(
    screen.getByRole("navigation", { name: "Policy files" }),
  );
  await explorer.findByRole("button", { name: /merge\.appa/ });
  expect(explorerSections().slice(0, 2)).toEqual([
    "Environment rules",
    "environments/Production",
  ]);
  expect(explorer.getByRole("button", { name: "appa.toml" })).toHaveAttribute(
    "aria-current",
    "page",
  );
  // Nothing of the policy every environment follows is listed here.
  expect(
    explorer.queryByRole("button", { name: /^Batteries/ }),
  ).not.toBeInTheDocument();
  expect(
    explorer.queryByRole("button", { name: /smoke\.appa/ }),
  ).not.toBeInTheDocument();

  // Its rules are outlined like any file's, and one opens at its line.
  await userEvent.click(
    await within(
      screen.getByRole("complementary", { name: "Rule outline" }),
    ).findByRole("button", { name: /merge_pull_request/ }),
  );
  expect(lastUrl()).toBe(`/openappa/policy?line=2&environment=${PRODUCTION}`);

  await userEvent.click(
    screen.getByRole("button", { name: "Open a policy file" }),
  );
  await screen.findByPlaceholderText("Go to file");
  expect(
    screen.getByText(
      "Search the environment's rules, included files and validations.",
    ),
  ).toBeInTheDocument();
  expect(
    screen.getByRole("option", { name: /Merges need a review/ }),
  ).toBeVisible();
  expect(
    screen.queryByRole("option", { name: /acme/ }),
  ).not.toBeInTheDocument();
});

test("another environment lists the files its rules include from its own folder, and one opens with its text and its rules outlined", async () => {
  severalEnvironments();
  filesOfTwoEnvironments();
  const path = "environments/production/mcp/payments_api.toml";
  const text = '[[policy.tool]]\nname = "payments_api__refund_payment"\n';
  environmentRules = { [PRODUCTION]: 'include = ["mcp/*.toml"]\n' };
  environmentFiles = {
    [PRODUCTION]: [
      {
        path,
        name: "mcp/payments_api.toml",
        mcpServerRules: true,
        content: text,
      },
    ],
  };
  mount(`environment=${PRODUCTION}`);

  const explorer = within(
    screen.getByRole("navigation", { name: "Policy files" }),
  );
  await userEvent.click(
    await explorer.findByRole("button", { name: /payments_api\.toml/ }),
  );
  expect(lastUrl()).toBe(
    `/openappa/policy?entry=${encodeURIComponent(path)}&environment=${PRODUCTION}`,
  );
  cleanup();

  // Read with the environment it belongs to, not as a file of the policy.
  mount(`${entryQuery(path)}&environment=${PRODUCTION}`);
  expect(
    await screen.findByRole("textbox", { name: "mcp/payments_api.toml TOML" }),
  ).toHaveValue(text);
  expect(screen.getByTestId("policy-file-kind")).toHaveTextContent(
    "MCP server rules",
  );
  // Listed under the heading the policy's own included files have.
  expect(
    explorerSections().some((section) => section?.startsWith("Included files")),
  ).toBe(true);
  expect(
    await within(
      screen.getByRole("complementary", { name: "Rule outline" }),
    ).findByRole("button", { name: /refund_payment/ }),
  ).toBeVisible();
});

test("a link to an environment's own rules opens the policy itself for the built-in environment", async () => {
  severalEnvironments();
  environmentRules = { [STAGING]: "# staging\n" };
  const rulesEntry = entryQuery("environment:rules");
  mount(rulesEntry);

  expect(
    await screen.findByRole("textbox", { name: "Guardrails policy" }),
  ).toHaveValue(content);
  expect(await environmentSelect()).toHaveTextContent("Default");
  cleanup();

  // The same link opens the rules of any other environment the URL names.
  mount(`${rulesEntry}&environment=${STAGING}`);
  expect(
    await screen.findByRole("textbox", { name: "Staging environment rules" }),
  ).toHaveValue("# staging\n");
  expect(
    screen.getByRole("button", { name: "Open a policy file" }),
  ).toHaveTextContent("environments/Staging/appa.toml");
});

test("an environment with no rules of its own says whose policy it follows, one click from it", async () => {
  severalEnvironments();
  mount(`environment=${STAGING}`);

  expect(
    await screen.findByText(
      "Staging has no rules of its own and follows Default's policy.",
    ),
  ).toBeVisible();
  expect(
    screen.queryByRole("textbox", { name: "Staging environment rules" }),
  ).not.toBeInTheDocument();
  await userEvent.click(
    screen.getByRole("button", { name: "View Default's policy" }),
  );
  expect(lastUrl()).toBe("/openappa/policy");
});

test("an environment's rules offer the chat only to a reader who may change that environment", async () => {
  environments = [
    builtIn,
    environment({ id: PRODUCTION, name: "Production", canUpdate: false }),
    environment({ id: STAGING, name: "Staging" }),
  ];
  environmentRules = {
    [PRODUCTION]: "# production\n",
    [STAGING]: "# staging\n",
  };
  mount(`environment=${STAGING}`);

  await screen.findByRole("textbox", { name: "Staging environment rules" });
  expect(
    await screen.findByRole("img", {
      name: "Read-only. Change this policy with the configuration agent in chat.",
    }),
  ).toBeVisible();
  expect(
    await screen.findByRole("link", { name: "Change in chat" }),
  ).toHaveAttribute("href", "/chat?agentId=appa-agent");
  cleanup();

  mount(`environment=${PRODUCTION}`);
  await screen.findByRole("textbox", { name: "Production environment rules" });
  expect(
    await screen.findByRole("img", {
      name: "Read-only. Ask an administrator to change this policy.",
    }),
  ).toBeVisible();
  expect(
    screen.queryByRole("link", { name: "Change in chat" }),
  ).not.toBeInTheDocument();
});

test("the effective view shows the selected environment's policy and says whose it is", async () => {
  severalEnvironments();
  const production = `${effective.content}[production]\n`;
  environmentEffective = { [PRODUCTION]: production };
  mount(`view=effective&environment=${PRODUCTION}`);

  expect(
    await screen.findByRole("textbox", { name: "Effective guardrails policy" }),
  ).toHaveValue(production);
  expect(
    screen.getByText(
      "What the runtime enforces in Production including batteries and self-service MCP guardrails.",
    ),
  ).toBeVisible();
  cleanup();

  // Nothing has composed for Staging yet: one document stands in, as nobody's in particular.
  mount(`view=effective&environment=${STAGING}`);
  expect(
    await screen.findByRole("textbox", { name: "Effective guardrails policy" }),
  ).toHaveValue(effective.content);
  expect(
    await screen.findByText(
      "What the runtime enforces including batteries and self-service MCP guardrails.",
    ),
  ).toBeVisible();
});
