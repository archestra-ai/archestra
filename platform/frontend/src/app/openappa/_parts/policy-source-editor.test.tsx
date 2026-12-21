import { archestraApiClient, type archestraApiTypes } from "@archestra/shared";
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
  test,
  vi,
} from "vitest";
import { authClient } from "@/lib/clients/auth/auth-client";
import { useRouter } from "@/lib/navigation";
import { invalidatePolicyViews } from "@/lib/openappa-policy-views";
import { makeSession, makeUserPermissions } from "@/mocks/data/auth";
import { ENVIRONMENT_RULES_ENTRY } from "./policy-files";
import { PolicySourceEditor } from "./policy-source-editor";

vi.mock("@/components/editor");
vi.mock("@/lib/navigation");
vi.mock("sonner");
vi.mock("@/lib/clients/auth/auth-client");
const mockRouterPush = vi.fn();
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
const environmentsUrl = `${url}/environments`;
type PolicyEnvironment =
  archestraApiTypes.GetGuardrailsPolicyEnvironmentsResponses["200"][number];
const PRODUCTION = "6a1f0c4e-2b3d-4e5f-8a9b-0c1d2e3f4a5b";
const STAGING = "9c8b7a6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";
/** The built-in environment, whose policy is the policy itself. */
const builtIn: PolicyEnvironment = {
  id: "default",
  name: "Default",
  isDefault: true,
  newServersDefault: true,
  hasOverrides: false,
  revision: 1,
  servers: 0,
  canUpdate: true,
};
/** Another environment, with rules of its own unless a test says otherwise. */
function another(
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
/** The environments the policy lists: the built-in one alone unless a test adds more. */
let environments: PolicyEnvironment[];
/** The built-in environment beside one with rules of its own and one without. */
function severalEnvironments() {
  environments = [
    builtIn,
    another({ id: PRODUCTION, name: "Production" }),
    another({ id: STAGING, name: "Staging", hasOverrides: false }),
  ];
}
/** Each environment's own rules, by its id; one left out has none. */
let environmentRules: Record<string, string>;
/** The files each environment's own rules include, by its id; none for one left out. */
let environmentFiles: Record<
  string,
  { path: string; name: string; mcpServerRules: boolean; content: string }[]
>;
let effectiveRequests = 0;
const server = setupServer();
beforeAll(() => {
  server.listen({ onUnhandledRequest: "error" });
  // The environment select captures the pointer, which jsdom lacks.
  Element.prototype.hasPointerCapture = vi.fn().mockReturnValue(false);
  Element.prototype.releasePointerCapture = vi.fn();
  Element.prototype.scrollIntoView = vi.fn();
});
beforeEach(() => {
  vi.mocked(authClient.getSession).mockResolvedValue({
    data: makeSession(),
    error: null,
  } as Awaited<ReturnType<typeof authClient.getSession>>);
  archestraApiClient.setConfig({ baseUrl: origin });
  vi.mocked(useRouter).mockReturnValue({
    push: mockRouterPush,
  } as unknown as ReturnType<typeof useRouter>);
  mockRouterPush.mockClear();
  effectiveRequests = 0;
  environments = [builtIn];
  environmentRules = {};
  environmentFiles = {};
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
    http.get(`${environmentsUrl}/:environment/effective`, () =>
      HttpResponse.json({ content: null }),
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
    http.get(effectiveUrl, () => {
      effectiveRequests += 1;
      return HttpResponse.json(effective);
    }),
  );
});
afterEach(() => server.resetHandlers());
afterAll(() => {
  server.close();
  archestraApiClient.setConfig({ baseUrl: "" });
});
function mount(sourceEntry?: string, environment?: string) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <PolicySourceEditor sourceEntry={sourceEntry} environment={environment} />
    </QueryClientProvider>,
  );
  return client;
}
const environmentSelect = () =>
  screen.findByRole("combobox", { name: "Environment" });
const fileSelect = () =>
  screen.queryByRole("combobox", { name: "Policy source file" });

test("the policy source explains how an editor can change it", async () => {
  mount();

  expect(
    await screen.findByRole("textbox", { name: "Guardrails policy" }),
  ).toHaveAttribute("readonly");
  expect(screen.getByRole("alert")).toHaveTextContent(
    "Change this policy with the configuration agent in chat.",
  );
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
  expect(screen.getByRole("alert")).toHaveTextContent(
    "Ask an administrator to change this policy.",
  );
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
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Change this policy in its connected repository.",
  );
  expect(
    screen.getByRole("link", { name: "Edit in repository" }),
  ).toHaveAttribute(
    "href",
    "https://github.com/example/policies/edit/main/appa.toml",
  );
  expect(
    screen.getByRole("link", { name: /Managed in GitHub/ }),
  ).toHaveAttribute(
    "href",
    "https://github.com/example/policies/blob/main/appa.toml",
  );
  expect(
    screen.queryByRole("link", { name: "Change in chat" }),
  ).not.toBeInTheDocument();
});

test("the Policy page selects an included battery source and searches its status", async () => {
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
  mount(githubEntry);

  expect(
    await screen.findByRole("textbox", {
      name: "GitHub battery policy TOML",
    }),
  ).toHaveValue('[[policy.tool]]\nname = "mcp/github/get_commit"\n');
  expect(
    screen.queryByRole("textbox", { name: "Guardrails policy" }),
  ).not.toBeInTheDocument();

  await userEvent.click(
    screen.getByRole("combobox", { name: "Policy source file" }),
  );
  await userEvent.type(
    await screen.findByPlaceholderText("Search batteries and files"),
    "enforced",
  );
  expect(screen.getByRole("option", { name: /GitHubEnforced/ })).toBeVisible();
  expect(
    screen.queryByRole("option", { name: /pendingNeeds a credential/ }),
  ).not.toBeInTheDocument();
  await userEvent.click(
    screen.getByRole("option", { name: /^Organization policy/ }),
  );
  expect(mockRouterPush).toHaveBeenCalledWith("/openappa/policy");
});

test("the picker lists the repository's files the root folds in, and a file opens read-only with its edit link", async () => {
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
  await userEvent.click(
    await screen.findByRole("combobox", { name: "Policy source file" }),
  );
  // Each kind of file is listed under a heading that says what it is.
  expect(
    within(
      await screen.findByRole("group", { name: "MCP server rules" }),
    ).getByRole("option", { name: "mcp/payments_api.toml" }),
  ).toBeVisible();
  expect(
    within(screen.getByRole("group", { name: "Included files" })).getByRole(
      "option",
      { name: "shared/rules.toml" },
    ),
  ).toBeVisible();
  await userEvent.click(
    screen.getByRole("option", { name: /mcp\/payments_api\.toml/ }),
  );
  expect(mockRouterPush).toHaveBeenCalledWith(
    "/openappa/policy?entry=mcp%2Fpayments_api.toml",
  );
  cleanup();

  mount(entry);
  expect(
    await screen.findByRole("textbox", { name: "mcp/payments_api.toml TOML" }),
  ).toHaveValue(text);
  expect(
    screen.getByText("Change this file in its connected repository."),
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
  mount(entry);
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
  const client = mount(entry);
  const source = await screen.findByRole("textbox", {
    name: "GitHub battery policy TOML",
  });
  expect(source).toHaveValue(batteryContent);
  batteryContent = 'name = "mcp/github/get_issue"';
  await invalidatePolicyViews(client);
  await waitFor(() => expect(source).toHaveValue(batteryContent));
});

test("the editor footer counts the composed batteries and the unenforced ones", async () => {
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
  const summary = await screen.findByTestId("composition-summary");
  await waitFor(() => expect(summary).toHaveAttribute("data-batteries", "3"));
  expect(summary).toHaveAttribute("data-not-enforced", "1");
  expect(summary).not.toHaveAttribute("data-failed");
  expect(
    within(summary).getByRole("link", { name: "1 not enforced" }),
  ).toHaveAttribute("href", "/openappa/batteries?status=attention");
});

test("a refusal that keeps an earlier composition says which one stays enforced", async () => {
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
  const summary = await screen.findByTestId("composition-summary");
  await waitFor(() => expect(summary).toHaveAttribute("data-stale", "true"));
  expect(summary).not.toHaveAttribute("data-failed");
  expect(summary).toHaveAttribute("data-not-enforced", "0");
  expect(summary).toHaveTextContent(
    "Revision 2 was refused · an earlier composition stays enforced",
  );
});

test("a refusal with no earlier composition says nothing is enforced instead of counting batteries", async () => {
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
  const summary = await screen.findByTestId("composition-summary");
  await waitFor(() => expect(summary).toHaveAttribute("data-failed", "true"));
  expect(summary).toHaveTextContent("Composition failed: nothing is enforced");
  expect(summary).not.toHaveAttribute("data-batteries");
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
  expect(effectiveRequests).toBe(0);
  expect(
    screen.queryByRole("textbox", { name: "Effective guardrails policy" }),
  ).not.toBeInTheDocument();

  await userEvent.click(screen.getByRole("tab", { name: "Effective" }));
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

test("the composed view names the batteries that fold in as empty stubs", async () => {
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
  mount();
  await userEvent.click(await screen.findByRole("tab", { name: "Effective" }));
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
  mount();
  await userEvent.click(await screen.findByRole("tab", { name: "Effective" }));
  await screen.findByRole("textbox", { name: "Effective guardrails policy" });
  expect(
    screen.queryByTestId("effective-policy-stubs"),
  ).not.toBeInTheDocument();
});

test("the source picker shows only in the Source view", async () => {
  mount();
  expect(
    await screen.findByRole("textbox", { name: "Guardrails policy" }),
  ).toHaveAttribute("readonly");
  // A revision label beside a read-only source reads as unsaved edits.
  expect(screen.queryByText(/^Revision \d+$/)).not.toBeInTheDocument();
  expect(screen.queryByText("Not yet saved")).not.toBeInTheDocument();
  expect(screen.getAllByRole("tablist")).toHaveLength(1);
  expect(
    screen.getByRole("combobox", { name: "Policy source file" }),
  ).toBeVisible();
  await userEvent.click(screen.getByRole("tab", { name: "Effective" }));
  await screen.findByRole("textbox", { name: "Effective guardrails policy" });
  expect(
    screen.queryByRole("combobox", { name: "Policy source file" }),
  ).not.toBeInTheDocument();
  expect(
    screen.getByText(
      "What the runtime enforces including batteries and self-service MCP guardrails.",
    ),
  ).toBeVisible();
});

test("with one environment there is nothing to choose, and the policy keeps its name", async () => {
  mount();
  await screen.findByRole("textbox", { name: "Guardrails policy" });

  expect(
    screen.queryByRole("combobox", { name: "Environment" }),
  ).not.toBeInTheDocument();
  await userEvent.click(
    screen.getByRole("combobox", { name: "Policy source file" }),
  );
  const root = await screen.findByRole("option", {
    name: /^Organization policy/,
  });
  expect(root).toHaveTextContent(/^Organization policy$/);
});

test("the page opens on the built-in environment, whose files are the policy's, and each option says how it stands to it", async () => {
  severalEnvironments();
  server.use(
    http.get(declarationsUrl, () =>
      HttpResponse.json({
        ...declarations,
        batteries: [battery("acme", "active", 3)],
      }),
    ),
  );
  mount();

  const select = await environmentSelect();
  expect(select).toHaveTextContent("Default");
  // Its value names an environment: no caption stands before it.
  expect(screen.queryByText("Environment")).not.toBeInTheDocument();
  expect(
    await screen.findByRole("textbox", { name: "Guardrails policy" }),
  ).toHaveValue(content);

  // The policy keeps its name, then come its batteries under their heading.
  await userEvent.click(
    screen.getByRole("combobox", { name: "Policy source file" }),
  );
  expect(
    (await screen.findAllByRole("option")).map((option) => option.textContent),
  ).toEqual([
    "Organization policyEvery environment follows it",
    "acmeEnforced",
  ]);
  expect(
    within(screen.getByRole("group", { name: "Batteries" })).getAllByRole(
      "option",
    ),
  ).toHaveLength(1);
  await userEvent.keyboard("{Escape}");

  await userEvent.click(select);
  // As the API orders them: the built-in one first.
  expect(
    screen.getAllByRole("option").map((option) => option.textContent),
  ).toEqual([
    "DefaultEvery environment follows it",
    "ProductionHas its own rules",
    "StagingFollows Default",
  ]);
  // Read aloud, the name and its status are two sentences.
  expect(
    screen.getByRole("option", { name: "Staging. Follows Default" }),
  ).toBeInTheDocument();
  // The URL names any environment other than the built-in one.
  await userEvent.click(screen.getByRole("option", { name: /^Production/ }));
  expect(mockRouterPush).toHaveBeenCalledWith(
    `/openappa/policy?environment=${PRODUCTION}`,
  );
});

test("another environment that includes no file still has the file picker, on its own rules alone, and a file the link names is ignored", async () => {
  severalEnvironments();
  const rules = '[[policy.tool]]\nname = "mcp/github/merge_pull_request"\n';
  environmentRules = { [PRODUCTION]: rules };
  // A link left over from the built-in environment's files.
  mount("batteries/github/appa.toml", PRODUCTION);

  expect(
    await screen.findByRole("textbox", {
      name: "Production environment rules",
    }),
  ).toHaveValue(rules);
  expect(await environmentSelect()).toHaveTextContent("Production");
  // Its own rules are a file: the picker is there, and lists nothing else.
  expect(fileSelect()).toHaveTextContent("Environment rules");
  await userEvent.click(
    screen.getByRole("combobox", { name: "Policy source file" }),
  );
  expect(
    (await screen.findAllByRole("option")).map((option) => option.textContent),
  ).toEqual(["Environment rules"]);
  // One file is the whole list: no search over it, and no "no results".
  expect(screen.queryByPlaceholderText("Search files")).not.toBeInTheDocument();
  expect(screen.queryByText("No results found.")).not.toBeInTheDocument();
  await userEvent.keyboard("{Escape}");
  expect(
    screen.queryByRole("textbox", { name: "Guardrails policy" }),
  ).not.toBeInTheDocument();
  // Whose rules come first is said in the header, above the rules themselves.
  const order = screen.getByText(
    "Calls in Production follow these rules first, then Default's policy.",
  );
  expect(order).toBeVisible();
  expect(
    order.compareDocumentPosition(
      screen.getByRole("textbox", { name: "Production environment rules" }),
    ) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  expect(
    order.compareDocumentPosition(screen.getByRole("alert")) &
      Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  expect(screen.getByRole("alert")).toHaveTextContent(
    "Change these rules with the configuration agent in chat.",
  );

  // Back to the built-in environment: the URL leaves it out, and the file too.
  await userEvent.click(await environmentSelect());
  await userEvent.click(screen.getByRole("option", { name: /^Default/ }));
  expect(mockRouterPush).toHaveBeenCalledWith("/openappa/policy");
});

test("a battery only another environment includes is that environment's: the built-in picker leaves it out and the footer does not count it, and the environment lists it and opens it by name", async () => {
  severalEnvironments();
  environmentRules = {
    [STAGING]: 'include = ["batteries/linear/appa.toml"]\n',
  };
  server.use(
    http.get(declarationsUrl, () =>
      HttpResponse.json({
        ...declarations,
        batteries: [
          {
            ...battery("archestra", "active", 1),
            organization: true,
            connections: [],
          },
          {
            ...battery("linear", "missing_credentials", 2),
            entry: "batteries/linear/appa.toml",
            organization: false,
            connections: [
              {
                environment: STAGING,
                status: "missing_credentials",
                ready: false,
                credentials: [],
                servers: [],
              },
            ],
          },
        ],
      }),
    ),
    http.get(`${origin}/api/openappa/batteries/:name/source`, ({ params }) =>
      HttpResponse.json({
        entry: `batteries/${params.name}/appa.toml`,
        name: String(params.name),
        kind: "battery",
        content: `# ${params.name} battery\n`,
      }),
    ),
  );
  mount();
  await screen.findByRole("textbox", { name: "Guardrails policy" });
  await waitFor(() =>
    expect(screen.getByTestId("composition-summary")).toHaveAttribute(
      "data-batteries",
      "1",
    ),
  );
  await userEvent.click(
    screen.getByRole("combobox", { name: "Policy source file" }),
  );
  const builtInOptions = (await screen.findAllByRole("option")).map(
    (option) => option.textContent,
  );
  expect(builtInOptions.some((text) => text?.startsWith("archestra"))).toBe(
    true,
  );
  expect(builtInOptions.some((text) => text?.startsWith("linear"))).toBe(false);
  cleanup();

  mount(undefined, STAGING);
  await screen.findByRole("textbox", { name: "Staging environment rules" });
  await waitFor(() => expect(fileSelect()).not.toBeNull());
  await userEvent.click(fileSelect() as HTMLElement);
  await waitFor(async () =>
    expect(
      (await screen.findAllByRole("option")).map(
        (option) => option.textContent,
      ),
    ).toEqual(["Environment rules", "linearNeeds a credential"]),
  );
  cleanup();

  mount("batteries/linear/appa.toml", STAGING);
  expect(
    await screen.findByRole("textbox", { name: "linear battery policy TOML" }),
  ).toHaveValue("# linear battery\n");
});

test("another environment whose rules include files from its folder offers them beside its own rules, and a file opens read-only with its edit link", async () => {
  severalEnvironments();
  const rules = 'include = ["mcp/*.toml"]\n';
  const path = "environments/production/mcp/payments_api.toml";
  const text = '[[policy.tool]]\nname = "payments_api__refund_payment"\n';
  environmentRules = { [PRODUCTION]: rules };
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
  server.use(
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
  );
  mount(undefined, PRODUCTION);

  // The environment opens on its own rules, with its files one choice away.
  expect(
    await screen.findByRole("textbox", {
      name: "Production environment rules",
    }),
  ).toHaveValue(rules);
  await waitFor(() =>
    expect(fileSelect()).toHaveTextContent("Environment rules"),
  );
  await userEvent.click(
    screen.getByRole("combobox", { name: "Policy source file" }),
  );
  expect(
    (await screen.findAllByRole("option")).map((option) => option.textContent),
  ).toEqual(["Environment rules", "mcp/payments_api.toml"]);
  // Nothing of the policy every environment follows is offered here.
  expect(
    screen.queryByRole("group", { name: "Batteries" }),
  ).not.toBeInTheDocument();
  await userEvent.click(
    within(screen.getByRole("group", { name: "MCP server rules" })).getByRole(
      "option",
      { name: "mcp/payments_api.toml" },
    ),
  );
  expect(mockRouterPush).toHaveBeenCalledWith(
    `/openappa/policy?entry=${encodeURIComponent(path)}&environment=${PRODUCTION}`,
  );
  cleanup();

  mount(path, PRODUCTION);
  expect(
    await screen.findByRole("textbox", { name: "mcp/payments_api.toml TOML" }),
  ).toHaveValue(text);
  expect(fileSelect()).toHaveTextContent("mcp/payments_api.toml");
  expect(
    screen.getByText("Change this file in its connected repository."),
  ).toBeVisible();
  expect(
    await screen.findByRole("link", { name: "Edit in repository" }),
  ).toHaveAttribute(
    "href",
    `https://github.com/example/policies/edit/main/${path}`,
  );
  // Back to the environment's own rules: the URL keeps the environment alone.
  await userEvent.click(
    screen.getByRole("combobox", { name: "Policy source file" }),
  );
  await userEvent.click(
    await screen.findByRole("option", { name: "Environment rules" }),
  );
  expect(mockRouterPush).toHaveBeenLastCalledWith(
    `/openappa/policy?environment=${PRODUCTION}`,
  );
});

test("an environment with no rules of its own says whose policy it follows, one click from it", async () => {
  severalEnvironments();
  mount(undefined, STAGING);

  expect(
    await screen.findByText(
      "Staging has no rules of its own and follows Default's policy.",
    ),
  ).toBeVisible();
  expect(
    screen.queryByRole("textbox", { name: "Staging environment rules" }),
  ).not.toBeInTheDocument();
  // The picker keeps its place in every other environment.
  expect(fileSelect()).toHaveTextContent("Environment rules");
  // With no rules, nothing says calls follow "these rules" first.
  expect(
    screen.queryByText(/follow these rules first/),
  ).not.toBeInTheDocument();
  await userEvent.click(
    screen.getByRole("button", { name: "View Default's policy" }),
  );
  expect(mockRouterPush).toHaveBeenCalledWith("/openappa/policy");
});

test("an environment's rules offer the chat only to a reader who may change them", async () => {
  environments = [
    builtIn,
    another({ id: PRODUCTION, name: "Production", canUpdate: false }),
  ];
  environmentRules = { [PRODUCTION]: "# production\n" };
  mount(undefined, PRODUCTION);

  await screen.findByRole("textbox", { name: "Production environment rules" });
  expect(screen.getByRole("alert")).toHaveTextContent(
    "Ask an administrator to change these rules.",
  );
  expect(
    screen.queryByRole("link", { name: "Change in chat" }),
  ).not.toBeInTheDocument();
});

test("a link to an environment's own rules opens the policy itself for the built-in environment", async () => {
  severalEnvironments();
  environmentRules = { [PRODUCTION]: "# production\n" };
  mount(ENVIRONMENT_RULES_ENTRY);

  expect(
    await screen.findByRole("textbox", { name: "Guardrails policy" }),
  ).toHaveValue(content);
  expect(await environmentSelect()).toHaveTextContent("Default");
  expect(fileSelect()).toHaveTextContent("Organization policy");
  cleanup();

  // The same link for another environment opens that environment's rules.
  mount(ENVIRONMENT_RULES_ENTRY, PRODUCTION);
  expect(
    await screen.findByRole("textbox", {
      name: "Production environment rules",
    }),
  ).toHaveValue("# production\n");
});

test("an environment the reader cannot open shows the built-in one, and the effective view says whose policy it is", async () => {
  severalEnvironments();
  mount(undefined, "4d3c2b1a-0f9e-4d8c-8b7a-6f5e4d3c2b1a");

  expect(await environmentSelect()).toHaveTextContent("Default");
  await screen.findByRole("textbox", { name: "Guardrails policy" });
  await userEvent.click(screen.getByRole("tab", { name: "Effective" }));
  expect(
    await screen.findByText(
      "What the runtime enforces in Default including batteries and self-service MCP guardrails.",
    ),
  ).toBeVisible();
  expect(fileSelect()).not.toBeInTheDocument();
});
