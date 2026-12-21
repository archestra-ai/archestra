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
import { ENVIRONMENT_RULES_ENTRY } from "@/app/openappa/_parts/policy-files";
import { useOpenAppaSetupState } from "@/app/openappa/_parts/use-openappa-setup-state";
import { authClient } from "@/lib/clients/auth/auth-client";
import { usePathname, useRouter, useSearchParams } from "@/lib/navigation";
import { makeSession, makeUserPermissions } from "@/mocks/data/auth";
import NextGuardrailsPolicyPage from "./page";

vi.mock("@/components/editor");
vi.mock("@/lib/navigation");
vi.mock("sonner");
vi.mock("@/lib/clients/auth/auth-client");
vi.mock("@/app/openappa/_parts/use-openappa-setup-state");

type PolicyEnvironment =
  archestraApiTypes.GetGuardrailsPolicyEnvironmentsResponses["200"][number];
type PolicyBattery =
  archestraApiTypes.GetOpenappaPolicyDeclarationsResponses["200"]["batteries"][number];

const origin = "http://localhost:9000";
const policyUrl = `${origin}/api/guardrails-policy`;
const environmentsUrl = `${policyUrl}/environments`;
const declarationsUrl = `${origin}/api/openappa/policy-declarations`;
const POLICY = "/next/openappa/policy";
const STAGING = "9c8b7a6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";
const PRODUCTION = "6a1f0c4e-2b3d-4e5f-8a9b-0c1d2e3f4a5b";
const content = "[policy]\nversion = 2\n";
const current = {
  served: {
    kind: "current",
    rootRevision: 1,
    composedAt: "2026-01-01T00:00:00.000Z",
  },
  refusal: null,
};
const declarations = {
  batteries: [] as PolicyBattery[],
  repositoryFiles: [],
  unusedAliases: [],
  rootRevision: 1,
  lastError: null,
  composition: current,
  managedInGithub: false,
};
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
/** A battery the policy declares; `organization` when the policy itself includes it. */
function battery(
  name: string,
  fields: Partial<PolicyBattery> = {},
): PolicyBattery {
  return {
    entry: `batteries/${name}/appa.toml`,
    name,
    source: "bundled",
    packageHash: null,
    status: "active",
    scope: "catalogs",
    composed: true,
    line: 1,
    servers: [],
    credentials: [],
    helpers: [],
    organization: true,
    connections: [],
    served: { status: "active", composed: true },
    ...fields,
  };
}
function connection(
  environment: string,
  status: PolicyBattery["status"] = "active",
): PolicyBattery["connections"][number] {
  return {
    environment,
    status,
    ready: status === "active",
    credentials: [],
    servers: [],
  };
}

let environments: PolicyEnvironment[];
let environmentRules: Record<string, string>;
let environmentFiles: Record<
  string,
  { path: string; name: string; mcpServerRules: boolean; content: string }[]
>;
let effectiveFor: string[];
let search: URLSearchParams;
const push = vi.fn();

const server = setupServer();
beforeAll(() => {
  server.listen({ onUnhandledRequest: "error" });
  // The selects capture the pointer, which jsdom lacks.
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
    push,
  } as unknown as ReturnType<typeof useRouter>);
  vi.mocked(usePathname).mockReturnValue(POLICY);
  vi.mocked(useSearchParams).mockImplementation(
    () => search as unknown as ReturnType<typeof useSearchParams>,
  );
  vi.mocked(useOpenAppaSetupState).mockReturnValue({
    isFresh: false,
    mode: "enforce",
  } as ReturnType<typeof useOpenAppaSetupState>);
  push.mockClear();
  environments = [
    builtIn,
    another({ id: STAGING, name: "Staging" }),
    another({ id: PRODUCTION, name: "Production", hasOverrides: false }),
  ];
  environmentRules = {};
  environmentFiles = {};
  effectiveFor = [];
  search = new URLSearchParams();
  server.use(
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
    http.get(environmentsUrl, () => HttpResponse.json(environments)),
    http.get(`${environmentsUrl}/:environment/files`, ({ params }) =>
      HttpResponse.json({
        files: environmentFiles[String(params.environment)] ?? [],
      }),
    ),
    http.get(`${environmentsUrl}/:environment/effective`, ({ params }) => {
      effectiveFor.push(String(params.environment));
      return HttpResponse.json({
        content: `# effective for ${params.environment}\n`,
      });
    }),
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
    http.get(policyUrl, () =>
      HttpResponse.json({
        organizationId: "org",
        revision: 1,
        content,
        contentHash: "hash",
        updatedBy: null,
        updatedAt: null,
      }),
    ),
    http.get(`${origin}/api/openappa/github-sync`, () =>
      HttpResponse.json({ enabled: true, source: null, hasPolicy: false }),
    ),
    http.get(declarationsUrl, () => HttpResponse.json(declarations)),
    http.get(`${origin}/api/openappa/effective-policy`, () =>
      HttpResponse.json({
        organizationId: "org",
        content,
        contentHash: "0123456789abcdef",
        rootRevision: 1,
        installFingerprint: "fingerprint",
        compiledAt: "2026-01-01T00:00:00.000Z",
        lastError: null,
        lastErrorAt: null,
        composition: current,
      }),
    ),
  );
});
afterEach(() => server.resetHandlers());
afterAll(() => {
  server.close();
  archestraApiClient.setConfig({ baseUrl: "" });
});

function mount(params: Record<string, string> = {}) {
  search = new URLSearchParams(params);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <NextGuardrailsPolicyPage />
    </QueryClientProvider>,
  );
}
const environmentSelect = () =>
  screen.findByRole("combobox", { name: "Environment" });
const fileSelect = () =>
  screen.findByRole("combobox", { name: "Policy source file" });
const optionTexts = async () =>
  (await screen.findAllByRole("option")).map((option) => option.textContent);

test("the built-in environment shows the organization policy, and picking another names it in the URL", async () => {
  mount();

  expect(
    await screen.findByRole("textbox", {
      name: "Organization guardrails policy",
    }),
  ).toHaveValue(content);
  expect(await environmentSelect()).toHaveTextContent("Default");
  await userEvent.click(await fileSelect());
  expect(await optionTexts()).toEqual([
    "Organization policyEvery environment follows it",
  ]);
  await userEvent.keyboard("{Escape}");

  await userEvent.click(await environmentSelect());
  expect(await optionTexts()).toEqual([
    "DefaultEvery environment follows it",
    "StagingHas its own rules",
    "ProductionFollows Default",
  ]);
  await userEvent.click(screen.getByRole("option", { name: /^Staging/ }));
  expect(push).toHaveBeenCalledWith(`${POLICY}?environment=${STAGING}`);
});

test("with one environment there is no picker", async () => {
  environments = [builtIn];
  mount();

  await screen.findByRole("textbox", {
    name: "Organization guardrails policy",
  });
  expect(
    screen.queryByRole("combobox", { name: "Environment" }),
  ).not.toBeInTheDocument();
});

test("another environment opens on its own rules, says they come first, and offers the chat", async () => {
  const rules = '[[policy.tool]]\nname = "github__issue_write"\n';
  environmentRules = { [STAGING]: rules };
  // A file of the built-in environment's, left over in the link.
  mount({ environment: STAGING, entry: "repository/other.toml" });

  expect(
    await screen.findByRole("textbox", { name: "Staging environment rules" }),
  ).toHaveValue(rules);
  expect(
    screen.queryByRole("textbox", { name: "Organization guardrails policy" }),
  ).not.toBeInTheDocument();
  expect(await environmentSelect()).toHaveTextContent("Staging");
  expect(await fileSelect()).toHaveTextContent("Environment rules");
  expect(
    screen.getByText(
      "Calls in Staging follow these rules first, then Default's policy.",
    ),
  ).toBeVisible();
  expect(
    screen.getByText(
      "Change these rules with the configuration agent in chat.",
    ),
  ).toBeVisible();
  expect(
    await screen.findByRole("link", { name: "Change in chat" }),
  ).toHaveAttribute("href", "/chat?agentId=appa-agent");

  // Back to the built-in environment: the URL leaves it out.
  await userEvent.click(await environmentSelect());
  await userEvent.click(screen.getByRole("option", { name: /^Default/ }));
  expect(push).toHaveBeenCalledWith(POLICY);
});

test("an environment's rules offer no chat to a reader who may not change them", async () => {
  environments = [
    builtIn,
    another({ id: STAGING, name: "Staging", canUpdate: false }),
  ];
  environmentRules = { [STAGING]: "# staging\n" };
  mount({ environment: STAGING });

  await screen.findByRole("textbox", { name: "Staging environment rules" });
  expect(
    screen.getByText("Ask an administrator to change these rules."),
  ).toBeVisible();
  expect(
    screen.queryByRole("link", { name: "Change in chat" }),
  ).not.toBeInTheDocument();
});

test("under Git sync an environment's rules change in its folder of the repository", async () => {
  environmentRules = { [STAGING]: "# staging\n" };
  server.use(
    http.get(declarationsUrl, () =>
      HttpResponse.json({ ...declarations, managedInGithub: true }),
    ),
  );
  mount({ environment: STAGING });

  await screen.findByRole("textbox", { name: "Staging environment rules" });
  expect(
    await screen.findByText(
      "Change these rules in Staging's folder of the connected repository.",
    ),
  ).toBeVisible();
  expect(
    screen.queryByRole("link", { name: "Change in chat" }),
  ).not.toBeInTheDocument();
});

test("an environment with no rules of its own says whose policy it follows, one click from it", async () => {
  mount({ environment: PRODUCTION });

  expect(
    await screen.findByText(
      "Production has no rules of its own and follows Default's policy.",
    ),
  ).toBeVisible();
  expect(
    screen.queryByRole("textbox", { name: "Production environment rules" }),
  ).not.toBeInTheDocument();
  expect(
    screen.queryByText(/follow these rules first/),
  ).not.toBeInTheDocument();
  await userEvent.click(
    screen.getByRole("button", { name: "View Default's policy" }),
  );
  expect(push).toHaveBeenCalledWith(POLICY);
});

test("the built-in environment lists and counts the batteries the policy itself includes, not one only another environment includes", async () => {
  server.use(
    http.get(declarationsUrl, () =>
      HttpResponse.json({
        ...declarations,
        batteries: [
          battery("archestra"),
          battery("linear", {
            organization: false,
            connections: [connection(STAGING, "missing_credentials")],
          }),
        ],
      }),
    ),
  );
  mount();
  await screen.findByRole("textbox", {
    name: "Organization guardrails policy",
  });
  await waitFor(() =>
    expect(
      screen.getByText(/1 battery composes into this policy/),
    ).toBeVisible(),
  );
  await userEvent.click(await fileSelect());
  const options = await optionTexts();
  expect(options.some((text) => text?.startsWith("archestra"))).toBe(true);
  expect(options.some((text) => text?.startsWith("linear"))).toBe(false);
});

test("an environment lists the batteries its own rules include and the files from its folder, and each opens read-only", async () => {
  environmentRules = {
    [STAGING]: 'include = ["batteries/linear/appa.toml"]\n',
  };
  const path = "environments/staging/mcp/payments.toml";
  const fileText = '[[policy.tool]]\nname = "payments__refund"\n';
  environmentFiles = {
    [STAGING]: [
      {
        path,
        name: "mcp/payments.toml",
        mcpServerRules: true,
        content: fileText,
      },
    ],
  };
  server.use(
    http.get(declarationsUrl, () =>
      HttpResponse.json({
        ...declarations,
        batteries: [
          // The policy itself includes it; Staging does not.
          battery("archestra"),
          // Only Staging's own rules include it, still waiting on a credential.
          battery("linear", {
            organization: false,
            connections: [connection(STAGING, "missing_credentials")],
          }),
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
  mount({ environment: STAGING });

  await screen.findByRole("textbox", { name: "Staging environment rules" });
  // The picker fills in as the declarations and the folder's files arrive.
  await waitFor(() =>
    expect(
      screen.getByText(
        "Calls in Staging follow these rules first, then Default's policy.",
      ),
    ).toBeVisible(),
  );
  await waitFor(async () => {
    const select = await fileSelect();
    if (select.getAttribute("aria-expanded") !== "true")
      await userEvent.click(select);
    expect(await optionTexts()).toEqual([
      "Environment rules",
      "linearNeeds a credential",
      "mcp/payments.toml",
    ]);
  });
  expect(
    within(screen.getByRole("group", { name: "Batteries" })).getAllByRole(
      "option",
    ),
  ).toHaveLength(1);
  await userEvent.click(screen.getByRole("option", { name: /^linear/ }));
  expect(push).toHaveBeenCalledWith(
    `${POLICY}?entry=${encodeURIComponent("batteries/linear/appa.toml")}&environment=${STAGING}`,
  );
  cleanup();

  // The battery opens by its name: the policy itself has no include of it.
  mount({ environment: STAGING, entry: "batteries/linear/appa.toml" });
  expect(
    await screen.findByRole("textbox", {
      name: "linear battery policy TOML",
    }),
  ).toHaveValue("# linear battery\n");
  expect(await fileSelect()).toHaveTextContent("linear");
  cleanup();

  mount({ environment: STAGING, entry: path });
  expect(
    await screen.findByRole("textbox", { name: "mcp/payments.toml TOML" }),
  ).toHaveValue(fileText);
  expect(
    await screen.findByRole("link", { name: "Edit in repository" }),
  ).toHaveAttribute(
    "href",
    `https://github.com/example/policies/edit/main/${path}`,
  );
  // Back to the environment's own rules: the URL keeps the environment alone.
  await userEvent.click(await fileSelect());
  await userEvent.click(
    await screen.findByRole("option", { name: "Environment rules" }),
  );
  expect(push).toHaveBeenLastCalledWith(`${POLICY}?environment=${STAGING}`);
});

test("the Effective view reads the selected environment's policy and names it", async () => {
  environmentRules = { [STAGING]: "# staging\n" };
  mount({ environment: STAGING });

  await screen.findByRole("textbox", { name: "Staging environment rules" });
  await userEvent.click(screen.getByRole("radio", { name: "Effective" }));
  expect(
    await screen.findByText(
      "What the runtime enforces in Staging, batteries included",
    ),
  ).toBeVisible();
  await waitFor(() => expect(effectiveFor).toContain(STAGING));
  expect(
    screen.queryByRole("combobox", { name: "Policy source file" }),
  ).not.toBeInTheDocument();
});

test("an environment the reader cannot open shows the built-in one", async () => {
  mount({ environment: "4d3c2b1a-0f9e-4d8c-8b7a-6f5e4d3c2b1a" });

  expect(await environmentSelect()).toHaveTextContent("Default");
  expect(
    await screen.findByRole("textbox", {
      name: "Organization guardrails policy",
    }),
  ).toHaveValue(content);
});

test("a link to an environment's own rules opens the policy itself for the built-in environment", async () => {
  environmentRules = { [STAGING]: "# staging\n" };
  mount({ entry: ENVIRONMENT_RULES_ENTRY });

  expect(
    await screen.findByRole("textbox", {
      name: "Organization guardrails policy",
    }),
  ).toHaveValue(content);
  expect(await fileSelect()).toHaveTextContent("Organization policy");
  cleanup();

  mount({ entry: ENVIRONMENT_RULES_ENTRY, environment: STAGING });
  expect(
    await screen.findByRole("textbox", { name: "Staging environment rules" }),
  ).toHaveValue("# staging\n");
});
