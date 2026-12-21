import {
  archestraApiClient,
  type archestraApiTypes,
  BUILT_IN_AGENT_IDS,
} from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { useSyncExternalStore } from "react";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
  vi,
} from "vitest";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { usePathname, useRouter, useSearchParams } from "@/lib/navigation";
import { makeAgent } from "@/mocks/data/agents";
import NextGuardrailsBatteriesPage from "./page";

vi.mock("@/app/_parts/use-settings-area-access");
vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/navigation");
vi.mock("sonner");
vi.mock("@/app/openappa/_parts/use-openappa-setup-state", () => ({
  useOpenAppaSetupState: () => ({ isFresh: false, mode: "enforce" }),
}));
// Radix and cmdk use scrollIntoView and pointer capture, which jsdom lacks.
Element.prototype.scrollIntoView = vi.fn();
Element.prototype.hasPointerCapture = vi.fn().mockReturnValue(false);

type Battery = archestraApiTypes.GetOpenappaBatteriesResponses["200"][number];
type Declarations =
  archestraApiTypes.GetOpenappaPolicyDeclarationsResponses["200"];
type PolicyBattery = Declarations["batteries"][number];
type Connection = PolicyBattery["connections"][number];
type PolicyEnvironment =
  archestraApiTypes.GetGuardrailsPolicyEnvironmentsResponses["200"][number];

const baseUrl = "http://localhost:9000";
/** Code is in the built-in environment, Docs in Production. */
const codeId = "5b6d2f1e-3c4a-4d5e-8f6a-7b8c9d0e1f2a";
const docsId = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
const production = "2f1e0d9c-8b7a-4f6e-9d5c-4b3a2f1e0d9c";
const GITHUB_TOKEN = "APPA_PROVIDER_GITHUB_TOKEN";
const server = setupServer();
let batteries: Battery[];
let declarations: Declarations;
let environments: PolicyEnvironment[];

const summary = (name: string): Battery => ({
  name,
  description: `${name} rules`,
  source: "bundled",
  contentHash: null,
  namespaces: [name],
  annotators: [],
  scope: "catalogs",
  helpers: [],
  credentials: [GITHUB_TOKEN],
  setup: null,
  installs: [],
});
const declared = (
  name: string,
  fields: Partial<PolicyBattery> = {},
): PolicyBattery => ({
  entry: name === "github" ? "github" : `batteries/${name}/appa.toml`,
  name,
  source: "bundled",
  packageHash: null,
  status: "active",
  scope: "catalogs",
  composed: true,
  line: 4,
  servers: [{ target: "code", environment: "default", catalogId: codeId }],
  credentials: [
    {
      variable: GITHUB_TOKEN,
      key: "github-token",
      source: "binding",
      readers: [name],
    },
  ],
  helpers: [],
  organization: true,
  connections: [],
  served: { status: "active", composed: true },
  ...fields,
});
/** Production's own connection, ready unless a field says otherwise. */
const ownConnection = (fields: Partial<Connection> = {}): Connection => ({
  environment: production,
  status: "active",
  ready: true,
  credentials: [{ variable: GITHUB_TOKEN, key: "github-token" }],
  servers: [{ target: "docs", environment: production, catalogId: docsId }],
  ...fields,
});
const policy = (fields: Partial<Declarations> = {}): Declarations => ({
  batteries: [],
  repositoryFiles: [],
  unusedAliases: [],
  rootRevision: 3,
  lastError: null,
  composition: {
    served: {
      kind: "current",
      rootRevision: 3,
      composedAt: "2026-09-18T12:00:00Z",
    },
    refusal: null,
  },
  managedInGithub: false,
  credentialBindings: [],
  environmentCredentialBindings: [],
  ...fields,
});
const listed = (
  id: string,
  name: string,
  fields: Partial<PolicyEnvironment> = {},
): PolicyEnvironment => ({
  id,
  name,
  isDefault: id === "default",
  newServersDefault: id === "default",
  hasOverrides: false,
  revision: 0,
  servers: 1,
  canUpdate: true,
  ...fields,
});
const keeper = makeAgent({
  id: "keeper",
  scope: "org",
  builtIn: true,
  builtInAgentConfig: { name: BUILT_IN_AGENT_IDS.OPENAPPA_CONFIG },
  authorId: null,
});

/** The page's query string, which the router mock writes and `useSearchParams` reads back. */
let url = new URLSearchParams();
const urlListeners = new Set<() => void>();
const navigate = (href: string) => {
  url = new URLSearchParams(href.split("?")[1] ?? "");
  for (const listener of urlListeners) listener();
};
const useUrl = () =>
  useSyncExternalStore(
    (listener) => {
      urlListeners.add(listener);
      return () => urlListeners.delete(listener);
    },
    () => url,
  );

beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
beforeEach(() => {
  archestraApiClient.setConfig({ baseUrl });
  vi.mocked(usePathname).mockReturnValue("/next/openappa/batteries");
  url = new URLSearchParams();
  vi.mocked(useRouter).mockReturnValue({
    replace: vi.fn(navigate),
    push: vi.fn(navigate),
  } as unknown as ReturnType<typeof useRouter>);
  vi.mocked(useSearchParams).mockImplementation(
    () => useUrl() as ReturnType<typeof useSearchParams>,
  );
  vi.mocked(useHasPermissions).mockReturnValue({ data: true } as ReturnType<
    typeof useHasPermissions
  >);
  batteries = [summary("github")];
  declarations = policy({ batteries: [declared("github")] });
  environments = [
    listed("default", "Default"),
    listed(production, "Production"),
  ];
  server.use(
    http.get(`${baseUrl}/api/openappa/batteries`, () =>
      HttpResponse.json(batteries),
    ),
    http.get(`${baseUrl}/api/openappa/policy-declarations`, () =>
      HttpResponse.json(declarations),
    ),
    http.get(`${baseUrl}/api/guardrails-policy/environments`, () =>
      HttpResponse.json(environments),
    ),
    http.get(`${baseUrl}/api/internal_mcp_catalog`, () =>
      HttpResponse.json([
        { id: codeId, name: "Code", environmentId: null },
        { id: docsId, name: "Docs", environmentId: production },
      ]),
    ),
    http.get(`${baseUrl}/api/internal_mcp_catalog/registry/issue-index`, () =>
      HttpResponse.json({
        catalogItems: [],
        servers: [
          { id: "8a7b6c5d-4e3f-4a2b-9c1d-0e9f8a7b6c5d", catalogId: codeId },
          { id: "5d4c3b2a-1f0e-4d9c-8b7a-6f5e4d3c2b1a", catalogId: docsId },
        ].map((install) => ({
          ...install,
          scope: "org",
          localInstallationStatus: "success",
          updatedAt: "2026-09-22T12:00:00Z",
          canUseCredential: true,
        })),
      }),
    ),
    http.get(`${baseUrl}/api/mcp_server`, () =>
      HttpResponse.json(
        [
          { id: "8a7b6c5d-4e3f-4a2b-9c1d-0e9f8a7b6c5d", name: "Code" },
          { id: "5d4c3b2a-1f0e-4d9c-8b7a-6f5e4d3c2b1a", name: "Docs" },
        ].map((install, index) => ({
          ...install,
          catalogId: index === 0 ? codeId : docsId,
          createdAt: "2026-09-22T12:00:00Z",
        })),
      ),
    ),
    http.get(`${baseUrl}/api/openappa/battery-matches`, () =>
      HttpResponse.json({ attach: "ready", matches: [] }),
    ),
    http.get(`${baseUrl}/api/credentials`, () =>
      HttpResponse.json([
        {
          id: "cred-1",
          kind: "secret",
          githubUrl: null,
          appId: null,
          installationId: null,
          githubClientId: null,
          githubAppCredentialKey: null,
          key: "github-token",
          name: "GitHub token",
          description: "",
          icon: null,
          builtIn: false,
          allowPersonal: false,
          allowOrganization: true,
          personalConfigured: false,
          organizationConfigured: true,
        },
      ]),
    ),
    http.get(`${baseUrl}/api/agents/chat-roster`, () =>
      HttpResponse.json([keeper]),
    ),
  );
});
afterEach(() => {
  server.resetHandlers();
  vi.mocked(useHasPermissions).mockReset();
});
afterAll(() => {
  server.close();
  archestraApiClient.setConfig({ baseUrl: "" });
});

function show() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <NextGuardrailsBatteriesPage />
    </QueryClientProvider>,
  );
}

async function tableRow(name: string) {
  const rows = await screen.findAllByRole("row");
  const row = rows.find((candidate) =>
    within(candidate).queryByText(name, { exact: true }),
  );
  if (!row) throw new Error(`No row for ${name}`);
  return row;
}

/** The battery's dialog, opened from the URL as a row's click opens it. */
const dialogOf = (name: string) =>
  screen.findByRole("dialog", { name: new RegExp(`^${name}(?![a-z0-9-])`) });

test("one environment leaves nothing to choose", async () => {
  environments = [listed("default", "Default")];
  show();
  await tableRow("github");
  // The environment list is read before the page settles on it.
  await waitFor(() =>
    expect(
      screen.queryByRole("combobox", { name: "Environment" }),
    ).not.toBeInTheDocument(),
  );
});

test("each environment shows its own status for every battery, and only the built-in one removes a battery from the policy", async () => {
  batteries = ["github", "linear", "notion", "sentry"].map(summary);
  declarations = policy({
    batteries: [
      // Production connects it for itself, with its credential chosen.
      declared("github", { connections: [ownConnection()] }),
      // Only Production connects it, and its credential is not chosen yet.
      declared("linear", {
        organization: false,
        servers: [],
        connections: [
          ownConnection({
            ready: false,
            status: "missing_credentials",
            credentials: [{ variable: GITHUB_TOKEN, key: null }],
            servers: [],
          }),
        ],
      }),
      // The organization's connection rules a server of Production.
      declared("notion", {
        servers: [
          { target: "docs", environment: production, catalogId: docsId },
        ],
      }),
    ],
  });
  show();

  // The built-in environment reads the organization's policy: a battery
  // only another environment connects is not included there.
  expect(await tableRow("linear")).toHaveTextContent("Not configured");
  expect(await tableRow("github")).toHaveTextContent("Configured");
  expect(
    within(await tableRow("github")).getByRole("button", {
      name: "Remove github from policy",
    }),
  ).toBeInTheDocument();

  const user = userEvent.setup();
  await user.click(
    await screen.findByRole("combobox", { name: "Environment" }),
  );
  await user.click(screen.getByRole("option", { name: /^Production/ }));
  expect(url.get("environment")).toBe(production);

  await waitFor(async () =>
    expect(await tableRow("github")).toHaveTextContent("Own connection"),
  );
  expect(await tableRow("notion")).toHaveTextContent("Follows Default");
  expect(await tableRow("sentry")).toHaveTextContent("Not connected");
  // The status shows beside the name on a narrow table, in its column on a wide one.
  const [waiting] = within(await tableRow("linear")).getAllByText(
    "Needs a credential",
  );
  await user.hover(waiting);
  expect(
    (
      await screen.findAllByText(
        "Choose a credential for Production. Until then, linear in Production works as it did before.",
      )
    )[0],
  ).toBeInTheDocument();
  // Taking a battery out of the organization's policy is not offered here.
  expect(
    screen.queryByRole("button", { name: "Remove github from policy" }),
  ).not.toBeInTheDocument();

  // Going back to the built-in environment leaves it out of the URL.
  await user.click(screen.getByRole("combobox", { name: "Environment" }));
  await user.click(screen.getByRole("option", { name: /^Default/ }));
  expect(url.has("environment")).toBe(false);
  await waitFor(async () =>
    expect(await tableRow("github")).toHaveTextContent("Configured"),
  );
});

test("the status filter reads the environment's status", async () => {
  batteries = ["github", "linear"].map(summary);
  declarations = policy({
    batteries: [
      declared("github", { connections: [ownConnection()] }),
      declared("linear", {
        connections: [
          ownConnection({
            ready: false,
            credentials: [{ variable: GITHUB_TOKEN, key: null }],
          }),
        ],
      }),
    ],
  });
  url = new URLSearchParams({ environment: production, status: "attention" });
  show();
  expect(await tableRow("linear")).toHaveTextContent("Needs a credential");
  expect(screen.queryByText("github")).not.toBeInTheDocument();
});

test("a battery opened in a named environment binds that environment's credential and attaches its own servers there", async () => {
  let bound: unknown;
  let attached: unknown;
  let organizationBound = false;
  server.use(
    http.put(`${baseUrl}/api/openappa/credential-bindings/:variable`, () => {
      organizationBound = true;
      return HttpResponse.json(declarations);
    }),
    http.put(
      `${baseUrl}/api/openappa/environments/:environment/credential-bindings/:variable`,
      async ({ request, params }) => {
        bound = { ...params, body: await request.json() };
        return HttpResponse.json(declarations);
      },
    ),
    http.post(
      `${baseUrl}/api/openappa/battery-installs`,
      async ({ request }) => {
        attached = await request.json();
        return HttpResponse.json(declarations.batteries[0]);
      },
    ),
  );
  url = new URLSearchParams({ environment: production, battery: "github" });
  show();
  const dialog = await dialogOf("github");
  // It follows Default until Production connects it for itself.
  expect(
    await within(dialog).findByRole("radio", { name: "Follow Default" }),
  ).toBeChecked();
  expect(dialog).toHaveTextContent(
    "These are the organization's credentials. Switch to Default to change them.",
  );
  // Only Production's servers: Code, in Default, is not listed.
  expect(dialog).toHaveTextContent(
    "Not attached to a server in Production yet.",
  );

  const user = userEvent.setup();
  await user.click(
    within(dialog).getByRole("radio", { name: "Production's own" }),
  );
  await user.click(
    await within(dialog).findByRole("combobox", { name: GITHUB_TOKEN }),
  );
  await user.click(screen.getByRole("option", { name: "GitHub token" }));
  await waitFor(() =>
    expect(bound).toEqual({
      environment: production,
      variable: GITHUB_TOKEN,
      body: { key: "github-token" },
    }),
  );

  await user.click(
    within(dialog).getByRole("combobox", { name: "MCP server" }),
  );
  expect(screen.queryByRole("option", { name: "Code" })).toBeNull();
  await user.click(screen.getByRole("option", { name: "Docs" }));
  await user.click(await screen.findByRole("button", { name: "Attach" }));
  await waitFor(() =>
    expect(attached).toEqual({
      batteryName: "github",
      catalogId: docsId,
      connection: "own",
    }),
  );
  expect(organizationBound).toBe(false);
});

test("without the right to change a named environment's policy, its connection is read-only", async () => {
  environments = [
    listed("default", "Default"),
    listed(production, "Production", { canUpdate: false }),
  ];
  // Only Production can have it, and they may not connect it there.
  declarations = policy({
    batteries: [declared("github", { organization: false, servers: [] })],
  });
  url = new URLSearchParams({ environment: production, battery: "github" });
  show();
  const dialog = await dialogOf("github");
  expect(
    await within(dialog).findByRole("radio", { name: "Production's own" }),
  ).toBeDisabled();
  expect(
    within(dialog).getByRole("radio", { name: "Follow Default" }),
  ).toBeDisabled();
  expect(dialog).toHaveTextContent(
    "Changing Production's connection takes permission to update its Guardrails policy.",
  );
  expect(
    within(dialog).queryByRole("combobox", { name: "MCP server" }),
  ).not.toBeInTheDocument();
});

test("the built-in view of a battery names the environments with their own connection", async () => {
  declarations = policy({
    batteries: [
      declared("github", {
        connections: [
          ownConnection({
            credentials: [{ variable: GITHUB_TOKEN, key: "production-token" }],
          }),
        ],
      }),
    ],
  });
  url = new URLSearchParams({ battery: "github" });
  show();
  const dialog = await dialogOf("github");
  const section = await within(dialog).findByRole("region", {
    name: "Environments with their own connection",
  });
  expect(await within(section).findByText("Production")).toBeVisible();
  expect(within(section).getByText("production-token")).toBeVisible();
  expect(
    within(dialog).queryByRole("radio", { name: "Production's own" }),
  ).not.toBeInTheDocument();
});
