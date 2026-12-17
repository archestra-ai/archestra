import type { Permissions } from "@archestra/shared";
import {
  archestraApiClient,
  type archestraApiTypes,
  BUILT_IN_AGENT_IDS,
} from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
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
import {
  useHasPermissions,
  useScopedCapabilities,
} from "@/lib/auth/auth.query";
import { usePathname, useRouter, useSearchParams } from "@/lib/navigation";
import {
  type OpenAppaBatteryChange,
  resolveOpenAppaBatteryChangesPrompt,
  resolveOpenAppaBatteryPrompt,
} from "@/lib/openappa-chat-prompts";
import { makeAgent } from "@/mocks/data/agents";
import { BatteriesPanel } from "./batteries-panel";

vi.mock("@/app/_parts/use-settings-area-access");
// Monaco does not run in jsdom: the editor is the text it shows.
vi.mock("@/components/editor", () => ({
  Editor: ({ value }: { value: string }) => <pre>{value}</pre>,
}));
// Guardrails is on: the environments' pull request notice reads it.
vi.mock("@/lib/config/config.query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/config/config.query")>()),
  useFeature: (feature: string) => feature === "openappaEnabled",
}));
vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/navigation");
vi.mock("sonner");
// Radix Select uses scrollIntoView and pointer capture, which jsdom lacks.
Element.prototype.scrollIntoView = vi.fn();
Element.prototype.hasPointerCapture = vi.fn().mockReturnValue(false);

type Battery = archestraApiTypes.GetOpenappaBatteriesResponses["200"][number];
type Install = Battery["installs"][number];
type Declarations =
  archestraApiTypes.GetOpenappaPolicyDeclarationsResponses["200"];
type PolicyBattery = Declarations["batteries"][number];
/** The latest revision composed. */
const CURRENT: Declarations["composition"] = {
  served: {
    kind: "current",
    rootRevision: 3,
    composedAt: "2026-09-18T12:00:00Z",
  },
  refusal: null,
};

const baseUrl = "http://localhost:9000";
const catalogId = "5b6d2f1e-3c4a-4d5e-8f6a-7b8c9d0e1f2a";
const otherCatalogId = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
const freshCatalogId = "9f8e7d6c-5b4a-4c3d-8e2f-1a0b9c8d7e6f";
const bareCatalogId = "7e6d5c4b-3a29-4180-9f7e-6d5c4b3a2918";
const freshServerId = "3c2b1a09-8f7e-4d6c-9b5a-4e3d2c1b0a9f";
const uploadHash = "a".repeat(64);
const server = setupServer();
let batteries: Battery[];
let declarations: Declarations;
/** Whether the Fresh server's tools have been synced since the render. */
let freshSynced: boolean;

const install = (fields: Partial<Install> = {}): Install => ({
  id: "install-1",
  organizationId: "org",
  catalogId,
  batteryName: "github",
  enabled: true,
  target: null,
  packageHash: null,
  lastError: null,
  credentialBindings: {},
  createdAt: "2026-09-18T12:00:00Z",
  updatedAt: "2026-09-18T12:00:00Z",
  status: "missing_credentials",
  ...fields,
});
const githubBattery = (installs: Install[] = []): Battery => ({
  name: "github",
  description: "GitHub rules",
  source: "bundled",
  contentHash: null,
  namespaces: ["github"],
  annotators: [],
  scope: "catalogs",
  helpers: ["github_read_repo"],
  credentials: ["APPA_PROVIDER_GITHUB_TOKEN"],
  setup: null,
  installs,
});
const declaredGithub = (fields: Partial<PolicyBattery> = {}): PolicyBattery =>
  servedAsDeclared({
    entry: "github",
    name: "github",
    source: "bundled",
    packageHash: null,
    status: "missing_credentials",
    scope: "catalogs",
    composed: false,
    line: 4,
    servers: [{ target: "code", environment: null, catalogId }],
    credentials: [
      {
        variable: "APPA_PROVIDER_GITHUB_TOKEN",
        key: null,
        source: null,
        readers: ["github"],
      },
    ],
    helpers: ["github_read_repo"],
    organization: true,
    connections: [],
    ...fields,
  });
/** A declared battery the enforced composition holds as it is declared, unless `served` says otherwise. */
const servedAsDeclared = (
  battery: Omit<PolicyBattery, "served"> & {
    served?: PolicyBattery["served"];
  },
): PolicyBattery => ({
  ...battery,
  served:
    battery.served === undefined
      ? { status: battery.status, composed: battery.composed }
      : battery.served,
});
const emptyDeclarations = (
  fields: Partial<Declarations> = {},
): Declarations => ({
  batteries: [],
  repositoryFiles: [],
  unusedAliases: [],
  rootRevision: 3,
  lastError: null,
  composition: CURRENT,
  managedInGithub: false,
  credentialBindings: [],
  environmentCredentialBindings: [],
  ...fields,
});
const credential = {
  id: "cred-1",
  kind: "secret" as const,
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
};

type PolicyEnvironment =
  archestraApiTypes.GetGuardrailsPolicyEnvironmentsResponses["200"][number];
/** One environment as the policy lists it; `default` is the built-in one. */
const listedEnvironment = (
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
/** A named environment, beside the built-in one. */
const production = "2f1e0d9c-8b7a-4f6e-9d5c-4b3a2f1e0d9c";
const GITHUB_TOKEN = "APPA_PROVIDER_GITHUB_TOKEN";
type Connection = PolicyBattery["connections"][number];
/** Production's own connection of a battery, ready unless a field says otherwise. */
const productionConnection = (
  fields: Partial<Connection> = {},
): Connection => ({
  environment: production,
  status: "active",
  ready: true,
  credentials: [{ variable: GITHUB_TOKEN, key: "github-token" }],
  servers: [
    { target: "docs", environment: production, catalogId: otherCatalogId },
  ],
  ...fields,
});
/**
 * Default and Production: Code is in the built-in environment, Docs and
 * Fresh are in Production. The page opens on Production unless told not to.
 */
function withProduction(
  options: { open?: boolean; fields?: Partial<PolicyEnvironment> } = {},
) {
  if (options.open !== false)
    url = new URLSearchParams({ environment: production });
  server.use(
    http.get(`${baseUrl}/api/guardrails-policy/environments`, () =>
      HttpResponse.json([
        listedEnvironment("default", "Default"),
        listedEnvironment(production, "Production", options.fields),
      ]),
    ),
    http.get(`${baseUrl}/api/internal_mcp_catalog`, () =>
      HttpResponse.json([
        { id: catalogId, name: "Code", environmentId: null },
        { id: otherCatalogId, name: "Docs", environmentId: production },
        { id: freshCatalogId, name: "Fresh", environmentId: production },
      ]),
    ),
  );
}

/** Every permission the panel asks about is held. */
function grantEverything() {
  vi.mocked(useHasPermissions).mockReturnValue({ data: true } as ReturnType<
    typeof useHasPermissions
  >);
}

/** Holds each named resource and refuses the rest, per asked-for query. */
function grantOnly(...resources: (keyof Permissions)[]) {
  vi.mocked(useHasPermissions).mockImplementation(
    (query) =>
      ({
        data: Object.keys(query).every((resource) =>
          resources.includes(resource as keyof Permissions),
        ),
      }) as ReturnType<typeof useHasPermissions>,
  );
}

/** The batteries the coverage summary says fit a server. */
let fitting: { name: string; servers: string[]; tools: number }[] = [];

/**
 * The page's query string, which the router mock writes and `useSearchParams`
 * reads back, so a filter survives the navigation it causes as it would live.
 */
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
  vi.mocked(usePathname).mockReturnValue("/openappa/batteries");
  url = new URLSearchParams();
  vi.mocked(useRouter).mockReturnValue({
    replace: vi.fn(navigate),
    push: vi.fn(navigate),
  } as unknown as ReturnType<typeof useRouter>);
  vi.mocked(useSearchParams).mockImplementation(
    () => useUrl() as ReturnType<typeof useSearchParams>,
  );
  grantEverything();
  freshSynced = false;
  fitting = [];
  batteries = [githubBattery([install()])];
  declarations = emptyDeclarations({ batteries: [declaredGithub()] });
  server.use(
    http.get(`${baseUrl}/api/openappa/batteries`, () =>
      HttpResponse.json(batteries),
    ),
    http.get(`${baseUrl}/api/openappa/policy-declarations`, () =>
      HttpResponse.json(declarations),
    ),
    http.get(`${baseUrl}/api/internal_mcp_catalog`, () =>
      HttpResponse.json([
        { id: catalogId, name: "Code" },
        { id: otherCatalogId, name: "Docs" },
        { id: freshCatalogId, name: "Fresh" },
        { id: bareCatalogId, name: "Bare" },
      ]),
    ),
    http.get(`${baseUrl}/api/openappa/battery-matches`, ({ request }) => {
      const picked = new URL(request.url).searchParams.get("catalogId");
      return HttpResponse.json({
        attach:
          picked === freshCatalogId && !freshSynced ? "unsynced" : "ready",
        matches: [],
      });
    }),
    // Which entries are installed comes from the registry's issue index.
    http.get(`${baseUrl}/api/internal_mcp_catalog/registry/issue-index`, () =>
      HttpResponse.json({
        catalogItems: [],
        servers: [
          { id: freshServerId, catalogId: freshCatalogId },
          { id: "8a7b6c5d-4e3f-4a2b-9c1d-0e9f8a7b6c5d", catalogId },
          {
            id: "5d4c3b2a-1f0e-4d9c-8b7a-6f5e4d3c2b1a",
            catalogId: otherCatalogId,
          },
        ].map((install) => ({
          ...install,
          scope: "org",
          localInstallationStatus: "success",
          updatedAt: "2026-09-22T12:00:00Z",
          canUseCredential: true,
        })),
      }),
    ),
    // Bare is in the catalog but nobody installed it.
    http.get(`${baseUrl}/api/mcp_server`, () =>
      HttpResponse.json(
        [
          { id: freshServerId, name: "Fresh", catalogId: freshCatalogId },
          {
            id: "8a7b6c5d-4e3f-4a2b-9c1d-0e9f8a7b6c5d",
            name: "Code",
            catalogId,
          },
          {
            id: "5d4c3b2a-1f0e-4d9c-8b7a-6f5e4d3c2b1a",
            name: "Docs",
            catalogId: otherCatalogId,
          },
        ].map((install) => ({ ...install, createdAt: "2026-09-22T12:00:00Z" })),
      ),
    ),
    http.get(`${baseUrl}/api/credentials`, () =>
      HttpResponse.json([credential]),
    ),
    // The built-in environment alone, unless a test adds another.
    http.get(`${baseUrl}/api/guardrails-policy/environments`, () =>
      HttpResponse.json([listedEnvironment("default", "Default")]),
    ),
    http.get(`${baseUrl}/api/agents/chat-roster`, () =>
      HttpResponse.json([keeper]),
    ),
    http.get(`${baseUrl}/api/openappa/coverage/summary`, () =>
      HttpResponse.json({
        totals: {
          tools: 0,
          root: 0,
          battery: 0,
          notEnforced: 0,
          notCovered: 0,
          catchAll: 0,
        },
        batteries: { active: [], broken: [], available: fitting },
      }),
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
      <BatteriesPanel />
    </QueryClientProvider>,
  );
}

/**
 * The dialog's title is the battery's name, then its status badge; jsdom
 * joins the two with no space, where a browser separates the flex items.
 */
const dialogName = (name: string) => new RegExp(`^${name}(?![a-z0-9-])`);

/** Open the battery's dialog by clicking its row, as any reader may. */
const entry = async (name: string) => {
  if (!screen.queryByRole("dialog", { name: dialogName(name) })) {
    const rows = await screen.findAllByRole("row");
    const row = rows.find((candidate) =>
      within(candidate).queryByText(name, { exact: true }),
    );
    if (!row) throw new Error(`No row for ${name}`);
    fireEvent.click(row);
  }
  return screen.findByRole("dialog", { name: dialogName(name) });
};

/** Pick a server in the battery's dialog and add it to the list. */
async function attach(battery: string, serverName: string) {
  const user = userEvent.setup();
  await entry(battery);
  await user.click(screen.getByRole("combobox", { name: "MCP server" }));
  await user.click(screen.getByRole("option", { name: serverName }));
  await user.click(await screen.findByRole("button", { name: "Attach" }));
}

/** A GitHub source that owns the policy, as the sync settings report it. */
const githubSyncSource = () =>
  http.get(`${baseUrl}/api/openappa/github-sync`, () =>
    HttpResponse.json({
      enabled: true,
      hasPolicy: true,
      githubWebUrl: "https://github.com",
      source: {
        organizationId: "org-1",
        repo: "acme/policy",
        ref: "main",
        path: "org.appa.toml",
        interval: "1h",
        githubPatId: null,
        githubAppConfigId: null,
        revision: "2d1c0b9a-8f7e-4d6c-9b5a-4f3e2d1c0b9a",
        sourceCommit: "abc123",
        lastSyncedAt: "2026-10-06T12:00:00Z",
        lastSyncError: null,
      },
    }),
  );

/** The configuration agent, which takes each change while Git sync owns the policy. */
const keeper = makeAgent({
  id: "keeper",
  scope: "org",
  builtIn: true,
  builtInAgentConfig: { name: BUILT_IN_AGENT_IDS.OPENAPPA_CONFIG },
  authorId: null,
});

/** The chat link that asks the configuration agent for exactly this change. */
const agentHref = (change: OpenAppaBatteryChange) =>
  `/chat?${new URLSearchParams({
    agentId: keeper.id,
    user_prompt: resolveOpenAppaBatteryPrompt(change),
  })}`;

test("with no installed server to attach to, the attach form leads to MCP Registry", async () => {
  declarations = emptyDeclarations();
  server.use(
    http.get(`${baseUrl}/api/mcp_server`, () => HttpResponse.json([])),
    http.get(`${baseUrl}/api/internal_mcp_catalog/registry/issue-index`, () =>
      HttpResponse.json({ catalogItems: [], servers: [] }),
    ),
  );
  show();
  expect(
    await screen.findByRole("link", { name: "Browse MCP servers" }),
  ).toHaveAttribute("href", "/mcp/registry");
  expect(
    screen.queryByRole("combobox", { name: "Battery" }),
  ).not.toBeInTheDocument();
});

test("an empty policy offers the installed servers to attach to", async () => {
  declarations = emptyDeclarations();
  show();
  const user = userEvent.setup();
  await entry("github");
  await user.click(screen.getByRole("combobox", { name: "MCP server" }));
  expect(
    screen.getAllByRole("option").map((option) => option.textContent),
  ).toEqual(["Code", "Docs", "Fresh"]);
  await user.keyboard("{Escape}");
  expect(
    screen.queryByRole("link", { name: "Browse MCP servers" }),
  ).not.toBeInTheDocument();
});

test("an included entry shows the status the declaration gives it", async () => {
  declarations = emptyDeclarations({
    batteries: [declaredGithub({ status: "active" })],
  });
  show();
  expect(await entry("github")).toHaveTextContent("Enforced");
});

test("clicking a battery's row opens its dialog", async () => {
  show();
  fireEvent.click(await screen.findByText("GitHub rules"));
  expect(
    await screen.findByRole("dialog", { name: dialogName("github") }),
  ).toBeVisible();
});

test("a refused revision is a policy fact: the table shows no notice and each row keeps its own status", async () => {
  declarations = emptyDeclarations({
    rootRevision: 4,
    batteries: [
      declaredGithub({
        status: "missing_credentials",
        served: { status: "active", composed: true },
      }),
    ],
    lastError: "line 4: unknown battery",
    composition: {
      served: {
        kind: "previous",
        rootRevision: 3,
        composedAt: "2026-09-18T12:00:00Z",
        batteries: [
          { name: "github", status: "active", composed: true },
          { name: "jev", status: "active", composed: true },
        ],
      },
      refusal: {
        message: "line 4: unknown battery",
        at: "2026-09-18T13:00:00Z",
        rootRevision: 4,
      },
    },
  });
  show();
  const github = await tableRow("github");
  expect(github).toHaveTextContent("Credential not configured");
  expect(github).not.toHaveTextContent("revision");
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  // A battery the text no longer declares and no package carries has no row.
  expect(screen.queryByText("jev", { exact: true })).not.toBeInTheDocument();
});

/** The table row of a battery, found by its name cell. */
async function tableRow(name: string) {
  const rows = await screen.findAllByRole("row");
  const row = rows.find((candidate) =>
    within(candidate).queryByText(name, { exact: true }),
  );
  if (!row) throw new Error(`No row for ${name}`);
  return row;
}

test("a refusal with no earlier composition reads as configured in the table", async () => {
  declarations = emptyDeclarations({
    batteries: [declaredGithub({ status: "active", served: null })],
    lastError: "line 4: unknown battery",
    composition: {
      served: { kind: "root_only" },
      refusal: {
        message: "line 4: unknown battery",
        at: "2026-09-18T13:00:00Z",
        rootRevision: 3,
      },
    },
  });
  show();
  const row = await tableRow("github");
  expect(row).toHaveTextContent("Configured");
  expect(row).not.toHaveTextContent("Refused by policy");
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

test("binding a credential writes that variable alone", async () => {
  let written: { variable: unknown; body: unknown } | undefined;
  const retained = {
    variable: "APPA_SECOND_TOKEN",
    key: "retained-token",
    source: "binding" as const,
    readers: ["github"],
  };
  declarations = emptyDeclarations({
    batteries: [
      declaredGithub({
        credentials: [...declaredGithub().credentials, retained],
      }),
    ],
  });
  server.use(
    http.put(
      `${baseUrl}/api/openappa/credential-bindings/:variable`,
      async ({ request, params }) => {
        written = { variable: params.variable, body: await request.json() };
        declarations = emptyDeclarations({
          batteries: [
            declaredGithub({
              status: "active",
              credentials: [
                retained,
                {
                  variable: "APPA_PROVIDER_GITHUB_TOKEN",
                  key: "github-token",
                  source: "binding",
                  readers: ["github"],
                },
              ],
            }),
          ],
        });
        return HttpResponse.json(declarations);
      },
    ),
  );
  show();
  const user = userEvent.setup();
  await entry("github");
  await user.click(
    await screen.findByRole("combobox", { name: "APPA_PROVIDER_GITHUB_TOKEN" }),
  );
  await user.click(screen.getByRole("option", { name: "GitHub token" }));
  await waitFor(() =>
    expect(written).toEqual({
      variable: "APPA_PROVIDER_GITHUB_TOKEN",
      body: { key: "github-token" },
    }),
  );
  await waitFor(() =>
    expect(
      screen.getByRole("combobox", { name: "APPA_PROVIDER_GITHUB_TOKEN" }),
    ).toHaveTextContent("GitHub token"),
  );
  expect(
    screen.getByRole("combobox", { name: "APPA_SECOND_TOKEN" }),
  ).toHaveTextContent("retained-token");
});

test("a variable another entry reads is never unset, and the row says so", async () => {
  let written = false;
  declarations = emptyDeclarations({
    batteries: [
      declaredGithub({
        credentials: [
          {
            variable: "APPA_PROVIDER_GITHUB_TOKEN",
            key: "github-token",
            source: "binding",
            readers: ["github", "acme"],
          },
        ],
      }),
    ],
  });
  server.use(
    http.put(`${baseUrl}/api/openappa/credential-bindings/:variable`, () => {
      written = true;
      return HttpResponse.json(declarations);
    }),
  );
  show();
  const user = userEvent.setup();
  await entry("github");
  await user.click(
    await screen.findByRole("combobox", { name: "APPA_PROVIDER_GITHUB_TOKEN" }),
  );
  await user.click(screen.getByRole("option", { name: "Not set" }));
  const row = await entry("github");
  await waitFor(() =>
    expect(within(row).getByRole("alert")).toBeInTheDocument(),
  );
  expect(written).toBe(false);
  expect(
    within(row).getByRole("combobox", { name: "APPA_PROVIDER_GITHUB_TOKEN" }),
  ).toHaveTextContent("GitHub token");
});

test("attaching a second server carries the package hash the entry already names", async () => {
  let body: unknown;
  batteries = [
    {
      ...githubBattery([install({ packageHash: uploadHash })]),
      source: "upload",
      contentHash: "d".repeat(64),
    },
  ];
  declarations = emptyDeclarations({
    batteries: [declaredGithub({ source: "upload", packageHash: uploadHash })],
  });
  server.use(
    http.post(
      `${baseUrl}/api/openappa/battery-installs`,
      async ({ request }) => {
        body = await request.json();
        return HttpResponse.json(declarations.batteries[0]);
      },
    ),
  );
  show();
  await attach("github", "Docs");
  await waitFor(() =>
    expect(body).toEqual({
      batteryName: "github",
      catalogId: otherCatalogId,
      packageHash: uploadHash,
    }),
  );
});

test("attaching a bundled battery that is not included yet names no package", async () => {
  let body: unknown;
  declarations = emptyDeclarations();
  batteries = [githubBattery()];
  server.use(
    http.post(
      `${baseUrl}/api/openappa/battery-installs`,
      async ({ request }) => {
        body = await request.json();
        return HttpResponse.json(declaredGithub());
      },
    ),
  );
  show();
  await attach("github", "Code");
  await waitFor(() =>
    expect(body).toEqual({ batteryName: "github", catalogId }),
  );
});

test("a battery not yet included binds its credential without attaching a server", async () => {
  let written: unknown;
  declarations = emptyDeclarations();
  batteries = [githubBattery()];
  server.use(
    http.put(
      `${baseUrl}/api/openappa/credential-bindings/APPA_PROVIDER_GITHUB_TOKEN`,
      async ({ request }) => {
        written = await request.json();
        declarations = emptyDeclarations({
          credentialBindings: [
            { variable: "APPA_PROVIDER_GITHUB_TOKEN", key: "github-token" },
          ],
        });
        return HttpResponse.json(declarations);
      },
    ),
  );
  show();
  const row = await entry("github");
  const select = within(row).getByRole("combobox", {
    name: "APPA_PROVIDER_GITHUB_TOKEN",
  });
  await waitFor(() => expect(select).toBeEnabled());
  const user = userEvent.setup();
  await user.click(select);
  await user.click(screen.getByRole("option", { name: "GitHub token" }));
  await waitFor(() => expect(written).toEqual({ key: "github-token" }));
  await waitFor(() => expect(select).toHaveTextContent("GitHub token"));
  expect(row).toHaveTextContent("Not attached to a server yet.");
});

test("the credentials section links to where credentials are set up", async () => {
  show();
  const row = await entry("github");
  expect(
    within(row).getByRole("link", { name: /Manage credentials/ }),
  ).toHaveAttribute("href", "/settings/credentials");
});

/** A battery made of annotators alone: it governs the organization, not a server. */
const jevBattery = (installs: Install[] = []): Battery => ({
  name: "jev",
  description: "Jev annotator",
  source: "bundled",
  contentHash: null,
  namespaces: [],
  annotators: ["jev.tool-call"],
  scope: "organization",
  helpers: ["jev-annotator.py"],
  credentials: ["APPA_PROVIDER_JEV_API_KEY"],
  setup: null,
  installs,
});
const declaredJev = (fields: Partial<PolicyBattery> = {}): PolicyBattery =>
  servedAsDeclared({
    entry: "batteries/jev/appa.toml",
    name: "jev",
    source: "bundled",
    packageHash: null,
    status: "missing_credentials",
    scope: "organization",
    composed: true,
    line: 2,
    servers: [],
    credentials: [
      {
        variable: "APPA_PROVIDER_JEV_API_KEY",
        key: null,
        source: null,
        readers: ["jev"],
      },
    ],
    helpers: ["jev-annotator.py"],
    organization: true,
    connections: [],
    ...fields,
  });

test("an organization battery can be included and removed without an installed server", async () => {
  let body: unknown;
  let removed = false;
  declarations = emptyDeclarations();
  batteries = [githubBattery(), jevBattery()];
  server.use(
    http.get(`${baseUrl}/api/mcp_server`, () => HttpResponse.json([])),
    http.get(`${baseUrl}/api/internal_mcp_catalog/registry/issue-index`, () =>
      HttpResponse.json({ catalogItems: [], servers: [] }),
    ),
    http.post(
      `${baseUrl}/api/openappa/battery-installs`,
      async ({ request }) => {
        body = await request.json();
        batteries = [
          githubBattery(),
          jevBattery([
            install({ id: "jev-row", batteryName: "jev", catalogId: null }),
          ]),
        ];
        declarations = emptyDeclarations({ batteries: [declaredJev()] });
        return HttpResponse.json(declarations.batteries[0]);
      },
    ),
    http.delete(`${baseUrl}/api/openappa/battery-includes/jev`, () => {
      removed = true;
      batteries = [githubBattery(), jevBattery()];
      declarations = emptyDeclarations();
      return HttpResponse.json({ success: true });
    }),
  );
  show();
  const user = userEvent.setup();
  await entry("jev");
  expect(
    screen.queryByRole("combobox", { name: "MCP server" }),
  ).not.toBeInTheDocument();
  await user.click(screen.getByRole("switch", { name: "Include in policy" }));
  await waitFor(() => expect(body).toEqual({ batteryName: "jev" }));
  const toggle = screen.getByRole("switch", { name: "Include in policy" });
  await waitFor(() => expect(toggle).toBeEnabled());
  expect(toggle).toBeChecked();
  await user.click(toggle);
  await waitFor(() => expect(removed).toBe(true));
  await waitFor(() => expect(toggle).not.toBeChecked());
});

test("an included battery governing the organization says so and binds its credential", async () => {
  let body: unknown;
  batteries = [
    jevBattery([
      install({ id: "jev-row", batteryName: "jev", catalogId: null }),
    ]),
  ];
  declarations = emptyDeclarations({ batteries: [declaredJev()] });
  server.use(
    http.put(
      `${baseUrl}/api/openappa/credential-bindings/APPA_PROVIDER_JEV_API_KEY`,
      async ({ request }) => {
        body = await request.json();
        return HttpResponse.json(declarations);
      },
    ),
  );
  show();
  const row = await entry("jev");
  expect(
    within(row).getByRole("switch", { name: "Include in policy" }),
  ).toBeChecked();
  const user = userEvent.setup();
  await user.click(
    within(row).getByRole("combobox", { name: "APPA_PROVIDER_JEV_API_KEY" }),
  );
  await user.click(screen.getByRole("option", { name: "GitHub token" }));
  await waitFor(() => expect(body).toEqual({ key: "github-token" }));
});

test("a battery governing the organization that no rule routes to says how to route it", async () => {
  batteries = [
    jevBattery([
      install({ id: "jev-row", batteryName: "jev", catalogId: null }),
    ]),
  ];
  declarations = emptyDeclarations({
    batteries: [declaredJev({ status: "unrouted" })],
  });
  show();
  const row = await entry("jev");
  expect(row).toHaveTextContent("Not used by any rule");
  expect(row).not.toHaveTextContent("Enforced");
  expect(within(row).getByRole("code")).toHaveTextContent(
    'annotator = "jev.tool-call"',
  );
});

test("attaching a server whose tools are not synced yet syncs them first", async () => {
  declarations = emptyDeclarations();
  batteries = [githubBattery()];
  const calls: string[] = [];
  server.use(
    http.post(`${baseUrl}/api/mcp_server/:id/reload-tools`, ({ params }) => {
      calls.push(`sync ${params.id}`);
      freshSynced = true;
      return HttpResponse.json({
        created: 3,
        updated: 0,
        unchanged: 0,
        deleted: 0,
      });
    }),
    http.post(
      `${baseUrl}/api/openappa/battery-installs`,
      async ({ request }) => {
        const body = (await request.json()) as { catalogId?: string };
        calls.push(`attach ${body.catalogId}`);
        return HttpResponse.json(declaredGithub());
      },
    ),
  );
  show();
  const user = userEvent.setup();
  await entry("github");
  await user.click(screen.getByRole("combobox", { name: "MCP server" }));
  await user.click(screen.getByRole("option", { name: "Fresh" }));
  // No separate step: Attach syncs the tools, then attaches.
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Attach" })).toBeEnabled(),
  );
  expect(screen.queryByRole("note")).not.toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Attach" }));
  await waitFor(() =>
    expect(calls).toEqual([
      `sync ${freshServerId}`,
      `attach ${freshCatalogId}`,
    ]),
  );
});

test("a tools sync that fails on Attach attaches nothing and says so, with the sync to try again", async () => {
  declarations = emptyDeclarations();
  batteries = [githubBattery()];
  const writes: string[] = [];
  server.use(
    http.post(`${baseUrl}/api/mcp_server/:id/reload-tools`, () =>
      HttpResponse.json(
        { error: { message: "Connection refused", type: "api_error" } },
        { status: 500 },
      ),
    ),
    http.post(`${baseUrl}/api/openappa/battery-installs`, ({ request }) => {
      writes.push(request.url);
      return HttpResponse.json(declaredGithub());
    }),
  );
  show();
  const user = userEvent.setup();
  await entry("github");
  await user.click(screen.getByRole("combobox", { name: "MCP server" }));
  await user.click(screen.getByRole("option", { name: "Fresh" }));
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Attach" })).toBeEnabled(),
  );
  await user.click(screen.getByRole("button", { name: "Attach" }));
  expect(await screen.findByRole("note")).toHaveTextContent(
    "Could not sync this server's tools",
  );
  expect(screen.getByRole("button", { name: "Attach" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Sync tools" })).toBeVisible();
  expect(writes).toEqual([]);
});

test("under Git sync a tools sync that fails on Save opens no chat, names the server and keeps what was staged", async () => {
  declarations = emptyDeclarations({
    batteries: [declaredGithub({ entry: "batteries/github/appa.toml" })],
    managedInGithub: true,
  });
  server.use(
    githubSyncSource(),
    http.post(`${baseUrl}/api/mcp_server/:id/reload-tools`, () =>
      HttpResponse.json(
        { error: { message: "Connection refused", type: "api_error" } },
        { status: 500 },
      ),
    ),
  );
  show();
  const row = await entry("github");
  const user = userEvent.setup();
  await user.click(within(row).getByRole("combobox", { name: "MCP server" }));
  await user.click(screen.getByRole("option", { name: "Fresh" }));
  await waitFor(() =>
    expect(within(row).getByRole("button", { name: "Attach" })).toBeEnabled(),
  );
  await user.click(within(row).getByRole("button", { name: "Attach" }));
  await user.click(within(row).getByRole("button", { name: "Save" }));
  expect(await within(row).findByRole("alert")).toHaveTextContent(
    "Could not sync the tools of Fresh, so nothing was saved.",
  );
  expect(vi.mocked(useRouter)().push).not.toHaveBeenCalled();
  expect(within(row).getByText("Attached when you save")).toBeVisible();
  expect(within(row).getByRole("button", { name: "Save" })).toBeEnabled();
});

test("without the permission to sync a server's tools, an unsynced server cannot take a battery and says why", async () => {
  vi.mocked(useHasPermissions).mockImplementation(
    (query) =>
      ({
        data: !(
          (query as Record<string, string[] | undefined>)
            .mcpServerInstallation ?? []
        ).includes("create"),
      }) as ReturnType<typeof useHasPermissions>,
  );
  declarations = emptyDeclarations();
  batteries = [githubBattery()];
  show();
  const user = userEvent.setup();
  await entry("github");
  await user.click(screen.getByRole("combobox", { name: "MCP server" }));
  await user.click(screen.getByRole("option", { name: "Fresh" }));
  expect(await screen.findByRole("note")).toHaveTextContent(
    "Sync the server's tools first",
  );
  expect(screen.getByRole("button", { name: "Attach" })).toBeDisabled();
});

test("servers that share a tool prefix across environments are listed apart, each beside its environment's name", async () => {
  const production = "2f1e0d9c-8b7a-4f6e-9d5c-4b3a2f1e0d9c";
  const restricted = "6e5d4c3b-2a19-4087-9f6e-5d4c3b2a1908";
  type PolicyEnvironment =
    archestraApiTypes.GetGuardrailsPolicyEnvironmentsResponses["200"][number];
  const listed = (id: string, name: string): PolicyEnvironment => ({
    id,
    name,
    isDefault: id === "default",
    newServersDefault: id === "default",
    hasOverrides: false,
    revision: 0,
    servers: 1,
    canUpdate: true,
  });
  batteries = [
    githubBattery([
      install(),
      install({ id: "install-2", catalogId: otherCatalogId }),
    ]),
  ];
  declarations = emptyDeclarations({
    batteries: [
      declaredGithub({
        servers: [
          { target: "code", environment: "default", catalogId },
          {
            target: "code",
            environment: production,
            catalogId: otherCatalogId,
          },
          // In an environment the reader may not open.
          {
            target: "code",
            environment: restricted,
            catalogId: freshCatalogId,
          },
        ],
      }),
    ],
  });
  server.use(
    http.get(`${baseUrl}/api/guardrails-policy/environments`, () =>
      HttpResponse.json([
        listed("default", "Default"),
        listed(production, "Production"),
      ]),
    ),
  );
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  show();
  const dialog = await entry("github");
  const serverRow = (name: string) => {
    const row = within(dialog)
      .getAllByRole("listitem")
      .find((item) => within(item).queryByText(name, { exact: true }));
    if (!row) throw new Error(`No server row for ${name}`);
    return row;
  };

  expect(await within(serverRow("Code")).findByText("Default")).toBeVisible();
  expect(within(serverRow("Docs")).getByText("Production")).toBeVisible();
  // No name is shown rather than an id nobody can read.
  const unnamed = serverRow("Fresh");
  expect(unnamed).not.toHaveTextContent(restricted);
  expect(within(unnamed).queryByText("Default")).not.toBeInTheDocument();
  expect(within(unnamed).queryByText("Production")).not.toBeInTheDocument();
  // The tool prefix alone does not tell the three apart.
  expect(errors.mock.calls.flat().join(" ")).not.toContain("same key");
  errors.mockRestore();
});

test("detaching a server deletes that server's install alone", async () => {
  let deleted: string | null = null;
  batteries = [
    githubBattery([
      install(),
      install({ id: "install-2", catalogId: otherCatalogId }),
    ]),
  ];
  declarations = emptyDeclarations({
    batteries: [
      declaredGithub({
        servers: [
          { target: "code", environment: null, catalogId },
          { target: "docs", environment: null, catalogId: otherCatalogId },
        ],
      }),
    ],
  });
  server.use(
    http.delete(
      `${baseUrl}/api/openappa/battery-installs/:id`,
      ({ params }) => {
        deleted = String(params.id);
        batteries = [githubBattery([install()])];
        declarations = emptyDeclarations({ batteries: [declaredGithub()] });
        return HttpResponse.json({ success: true });
      },
    ),
  );
  show();
  const row = await entry("github");
  fireEvent.click(
    await screen.findByRole("button", { name: "Detach github from Docs" }),
  );
  await waitFor(() => expect(deleted).toBe("install-2"));
  await waitFor(() =>
    expect(
      within(row).queryByRole("button", { name: "Detach github from Docs" }),
    ).not.toBeInTheDocument(),
  );
  expect(
    within(row).getByRole("button", { name: "Detach github from Code" }),
  ).toBeVisible();
});

test("a failed readiness lookup for the picked server shows an error with a retry", async () => {
  declarations = emptyDeclarations();
  batteries = [githubBattery()];
  let attempts = 0;
  server.use(
    http.get(`${baseUrl}/api/openappa/battery-matches`, () => {
      attempts += 1;
      return attempts === 1
        ? new HttpResponse(null, { status: 503 })
        : HttpResponse.json({ attach: "ready", matches: [] });
    }),
  );
  show();
  const user = userEvent.setup();
  await entry("github");
  await user.click(screen.getByRole("combobox", { name: "MCP server" }));
  await user.click(screen.getByRole("option", { name: "Code" }));
  expect(await screen.findByRole("alert")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Attach" })).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Attach" })).toBeEnabled(),
  );
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

test("removing an entry takes its include out in one write", async () => {
  const removed: string[] = [];
  batteries = [
    githubBattery([
      install(),
      install({ id: "install-2", catalogId: otherCatalogId }),
    ]),
  ];
  declarations = emptyDeclarations({
    batteries: [
      declaredGithub({
        servers: [
          { target: "code", environment: null, catalogId },
          { target: "docs", environment: null, catalogId: otherCatalogId },
        ],
      }),
    ],
  });
  server.use(
    http.delete(
      `${baseUrl}/api/openappa/battery-includes/:name`,
      ({ params }) => {
        removed.push(String(params.name));
        return HttpResponse.json({ success: true });
      },
    ),
  );
  show();
  fireEvent.click(
    await screen.findByRole("button", { name: "Remove from policy github" }),
  );
  fireEvent.click(await screen.findByRole("button", { name: "Remove" }));
  await waitFor(() => expect(removed).toEqual(["github"]));
});

test("an entry bound to no server this deployment carries is removed the same way", async () => {
  const removed: string[] = [];
  batteries = [githubBattery()];
  declarations = emptyDeclarations({
    batteries: [
      declaredGithub({
        status: "server_missing",
        servers: [{ target: "gone", environment: null, catalogId: null }],
      }),
    ],
  });
  server.use(
    http.delete(
      `${baseUrl}/api/openappa/battery-includes/:name`,
      ({ params }) => {
        removed.push(String(params.name));
        return HttpResponse.json({ success: true });
      },
    ),
  );
  show();
  fireEvent.click(
    await screen.findByRole("button", { name: "Remove from policy github" }),
  );
  fireEvent.click(await screen.findByRole("button", { name: "Remove" }));
  await waitFor(() => expect(removed).toEqual(["github"]));
});

test("a personal-only credential is listed but cannot be bound", async () => {
  server.use(
    http.get(`${baseUrl}/api/credentials`, () =>
      HttpResponse.json([
        credential,
        {
          ...credential,
          id: "cred-2",
          key: "gh-real",
          name: "GH real",
          allowPersonal: true,
          allowOrganization: false,
          personalConfigured: true,
          organizationConfigured: false,
        },
      ]),
    ),
  );
  show();
  const row = await entry("github");
  const user = userEvent.setup();
  await user.click(
    within(row).getByRole("combobox", { name: "APPA_PROVIDER_GITHUB_TOKEN" }),
  );
  const personal = await screen.findByRole("option", { name: "GH real" });
  expect(personal).toHaveAttribute("aria-disabled", "true");
  expect(personal).toHaveTextContent(
    "batteries need an organization credential",
  );
  expect(
    screen.getByRole("option", { name: "GitHub token" }),
  ).not.toHaveAttribute("aria-disabled", "true");
});

test("a binding to a key the loaded credential list does not hold reads as missing", async () => {
  declarations = emptyDeclarations({
    batteries: [
      declaredGithub({
        credentials: [
          {
            variable: "APPA_PROVIDER_GITHUB_TOKEN",
            key: "retired-token",
            source: "binding",
            readers: ["github"],
          },
        ],
      }),
    ],
  });
  show();
  const row = await entry("github");
  const select = within(row).getByRole("combobox", {
    name: "APPA_PROVIDER_GITHUB_TOKEN",
  });
  await waitFor(() => expect(select).toHaveTextContent("retired-token"));
  await userEvent.setup().click(select);
  expect(
    await screen.findByRole("option", { name: "retired-token" }),
  ).toHaveTextContent("No credential has this key");
});

test("a reader who cannot load credentials sees the bound key without a verdict on it", async () => {
  grantOnly();
  declarations = emptyDeclarations({
    batteries: [
      declaredGithub({
        credentials: [
          {
            variable: "APPA_PROVIDER_GITHUB_TOKEN",
            key: "github-token",
            source: "binding",
            readers: ["github"],
          },
        ],
      }),
    ],
  });
  show();
  const row = await entry("github");
  const select = within(row).getByRole("combobox", {
    name: "APPA_PROVIDER_GITHUB_TOKEN",
  });
  expect(select).toBeDisabled();
  await waitFor(() => expect(select).toHaveTextContent("github-token"));
  expect(select).not.toHaveTextContent(
    /No credential has this key|not available/,
  );
});

test("a reader who can read credentials but not bind sees the bound credential by name", async () => {
  grantOnly("credential");
  declarations = emptyDeclarations({
    batteries: [
      declaredGithub({
        credentials: [
          {
            variable: "APPA_PROVIDER_GITHUB_TOKEN",
            key: "github-token",
            source: "binding",
            readers: ["github"],
          },
        ],
      }),
    ],
  });
  show();
  const row = await entry("github");
  const select = within(row).getByRole("combobox", {
    name: "APPA_PROVIDER_GITHUB_TOKEN",
  });
  expect(select).toBeDisabled();
  await waitFor(() => expect(select).toHaveTextContent("GitHub token"));
  expect(
    within(row).getByText(
      "Changing a key takes permission to update guardrails and credentials.",
    ),
  ).toBeVisible();
});

test("under Git sync a manager's attaches and detaches wait for Save, which asks the configuration agent for all of them at once", async () => {
  const writes: string[] = [];
  const record = ({ request }: { request: Request }) => {
    writes.push(`${request.method} ${request.url}`);
    return HttpResponse.json({});
  };
  declarations = emptyDeclarations({
    batteries: [declaredGithub({ entry: "batteries/github/appa.toml" })],
    managedInGithub: true,
  });
  server.use(
    githubSyncSource(),
    http.post(`${baseUrl}/api/openappa/battery-installs`, record),
    http.delete(`${baseUrl}/api/openappa/battery-installs/:id`, record),
    http.delete(`${baseUrl}/api/openappa/battery-includes/:name`, record),
    http.post(`${baseUrl}/api/mcp_server/:id/reload-tools`, record),
  );
  show();
  const battery = {
    name: "github",
    entry: "batteries/github/appa.toml",
    namespaces: ["github"],
  };
  // The row's own Remove from policy goes to the agent, not to a confirmation.
  expect(
    await screen.findByRole("link", { name: "Remove from policy github" }),
  ).toHaveAttribute("href", agentHref({ promptKey: "removeBattery", battery }));
  const row = await entry("github");
  const save = within(row).getByRole("button", { name: "Save" });
  expect(save).toBeDisabled();
  expect(within(row).getByRole("button", { name: "Cancel" })).toBeVisible();

  // Detach stages the change, and Undo takes it back.
  const user = userEvent.setup();
  await user.click(
    await within(row).findByRole("button", { name: "Detach github from Code" }),
  );
  expect(within(row).getByText("Detached when you save")).toBeVisible();
  await user.click(
    within(row).getByRole("button", { name: "Keep github on Code" }),
  );
  expect(within(row).queryByText("Detached when you save")).toBeNull();
  await user.click(
    within(row).getByRole("button", { name: "Detach github from Code" }),
  );

  // Attach stages too, each server in turn: Docs, then Fresh, whose tools
  // are synced on Save.
  for (const name of ["Docs", "Fresh"]) {
    await user.click(within(row).getByRole("combobox", { name: "MCP server" }));
    await user.click(screen.getByRole("option", { name }));
    await waitFor(() =>
      expect(within(row).getByRole("button", { name: "Attach" })).toBeEnabled(),
    );
    await user.click(within(row).getByRole("button", { name: "Attach" }));
  }
  expect(within(row).getAllByText("Attached when you save")).toHaveLength(2);
  expect(writes).toEqual([]);

  await user.click(save);
  await waitFor(() =>
    expect(vi.mocked(useRouter)().push).toHaveBeenCalledWith(
      `/chat?${new URLSearchParams({
        agentId: keeper.id,
        user_prompt:
          resolveOpenAppaBatteryChangesPrompt([
            {
              promptKey: "attachBattery",
              battery,
              server: { id: otherCatalogId, name: "Docs" },
            },
            {
              promptKey: "attachBattery",
              battery,
              server: { id: freshCatalogId, name: "Fresh" },
            },
            {
              promptKey: "detachBattery",
              battery,
              server: { id: catalogId, name: "Code", toolPrefix: "code" },
            },
          ]) ?? "",
      })}`,
    ),
  );
  // Only Fresh's tools were synced; the policy itself is the pull request's.
  expect(writes).toEqual([
    `POST ${baseUrl}/api/mcp_server/${freshServerId}/reload-tools`,
  ]);
});

test("with self-service on, a server's editor without the permission to update guardrails stages attaches and detaches for the servers they may edit only, and Save asks the agent", async () => {
  // Reads everything; may not update guardrails.
  vi.mocked(useHasPermissions).mockImplementation(
    (query) =>
      ({
        data: !(
          (query as Record<string, string[] | undefined>).guardrailsPolicy ?? []
        ).includes("update"),
      }) as ReturnType<typeof useHasPermissions>,
  );
  freshSynced = true;
  declarations = emptyDeclarations({
    batteries: [declaredGithub({ entry: "batteries/github/appa.toml" })],
    managedInGithub: true,
  });
  server.use(
    githubSyncSource(),
    http.get(`${baseUrl}/api/openappa/github-sync/self-service`, () =>
      HttpResponse.json({ enabled: true, closedEnvironments: [] }),
    ),
    // Code and Fresh are theirs to edit; Docs is not.
    http.get(`${baseUrl}/api/internal_mcp_catalog`, () =>
      HttpResponse.json([
        { id: catalogId, name: "Code", effectiveActions: ["read", "update"] },
        { id: otherCatalogId, name: "Docs", effectiveActions: ["read"] },
        {
          id: freshCatalogId,
          name: "Fresh",
          effectiveActions: ["read", "update"],
        },
        { id: bareCatalogId, name: "Bare", effectiveActions: ["read"] },
      ]),
    ),
  );
  show();
  const battery = {
    name: "github",
    entry: "batteries/github/appa.toml",
    namespaces: ["github"],
  };
  // The row's Remove is the policy's, not a server's: no Actions column.
  expect(await screen.findByText("GitHub rules")).toBeVisible();
  expect(
    screen.queryByRole("columnheader", { name: "Actions" }),
  ).not.toBeInTheDocument();
  const row = await entry("github");
  const user = userEvent.setup();
  await user.click(
    await within(row).findByRole("button", { name: "Detach github from Code" }),
  );
  // Attach offers the servers they may edit and the battery does not govern.
  await user.click(within(row).getByRole("combobox", { name: "MCP server" }));
  expect(screen.queryByRole("option", { name: "Docs" })).toBeNull();
  await user.click(screen.getByRole("option", { name: "Fresh" }));
  await waitFor(() =>
    expect(within(row).getByRole("button", { name: "Attach" })).toBeEnabled(),
  );
  await user.click(within(row).getByRole("button", { name: "Attach" }));
  await user.click(within(row).getByRole("button", { name: "Save" }));
  await waitFor(() =>
    expect(vi.mocked(useRouter)().push).toHaveBeenCalledWith(
      `/chat?${new URLSearchParams({
        agentId: keeper.id,
        user_prompt:
          resolveOpenAppaBatteryChangesPrompt(
            [
              {
                promptKey: "attachBattery",
                battery,
                server: { id: freshCatalogId, name: "Fresh" },
              },
              {
                promptKey: "detachBattery",
                battery,
                server: { id: catalogId, name: "Code", toolPrefix: "code" },
              },
            ],
            // They say they edit the servers, not the policy.
            { serverEditor: true },
          ) ?? "",
      })}`,
    ),
  );
});

test("a server's editor stages up to 21 server changes, as many as one save asks the agent for, and is told to save to change more", async () => {
  vi.mocked(useHasPermissions).mockImplementation(
    (query) =>
      ({
        data: !(
          (query as Record<string, string[] | undefined>).guardrailsPolicy ?? []
        ).includes("update"),
      }) as ReturnType<typeof useHasPermissions>,
  );
  declarations = emptyDeclarations({
    batteries: [declaredGithub({ entry: "batteries/github/appa.toml" })],
    managedInGithub: true,
  });
  const many = Array.from({ length: 21 }, (_, index) => ({
    id: `a1b2c3d4-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
    name: `Server ${String(index + 1).padStart(2, "0")}`,
    effectiveActions: ["read", "update"],
  }));
  const installed = [{ id: catalogId, name: "Code" }, ...many].map(
    ({ id, name }, index) => ({
      id: `10000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
      name,
      catalogId: id,
    }),
  );
  server.use(
    githubSyncSource(),
    http.get(`${baseUrl}/api/openappa/github-sync/self-service`, () =>
      HttpResponse.json({ enabled: true, closedEnvironments: [] }),
    ),
    http.get(`${baseUrl}/api/internal_mcp_catalog`, () =>
      HttpResponse.json([
        { id: catalogId, name: "Code", effectiveActions: ["read", "update"] },
        ...many,
      ]),
    ),
    http.get(`${baseUrl}/api/internal_mcp_catalog/registry/issue-index`, () =>
      HttpResponse.json({
        catalogItems: [],
        servers: installed.map((install) => ({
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
        installed.map((install) => ({
          ...install,
          createdAt: "2026-09-22T12:00:00Z",
        })),
      ),
    ),
  );
  show();
  const row = await entry("github");
  const user = userEvent.setup();
  // Detaching Code and attaching twenty servers fills one save.
  await user.click(
    await within(row).findByRole("button", { name: "Detach github from Code" }),
  );
  for (const { name } of many.slice(0, 20)) {
    await user.click(within(row).getByRole("combobox", { name: "MCP server" }));
    await user.click(screen.getByRole("option", { name }));
    await waitFor(() =>
      expect(within(row).getByRole("button", { name: "Attach" })).toBeEnabled(),
    );
    await user.click(within(row).getByRole("button", { name: "Attach" }));
  }
  expect(
    within(row).getByText(
      "One save changes up to 21 servers. Save these changes to change more.",
    ),
  ).toBeVisible();
  await user.click(within(row).getByRole("combobox", { name: "MCP server" }));
  await user.click(screen.getByRole("option", { name: "Server 21" }));
  expect(within(row).getByRole("button", { name: "Attach" })).toBeDisabled();
  // Undoing one makes room again.
  await user.click(
    within(row).getByRole("button", { name: "Keep github on Code" }),
  );
  expect(within(row).queryByText(/One save changes up to/)).toBeNull();
  await waitFor(() =>
    expect(within(row).getByRole("button", { name: "Attach" })).toBeEnabled(),
  );
}, 60_000);

test("with self-service on, a server's editor changes no battery the policy includes as an uploaded package", async () => {
  vi.mocked(useHasPermissions).mockImplementation(
    (query) =>
      ({
        data: !(
          (query as Record<string, string[] | undefined>).guardrailsPolicy ?? []
        ).includes("update"),
      }) as ReturnType<typeof useHasPermissions>,
  );
  batteries = [
    {
      ...githubBattery([install()]),
      source: "upload",
      contentHash: uploadHash,
    },
  ];
  declarations = emptyDeclarations({
    batteries: [
      declaredGithub({
        entry: `batteries/github@sha256-${uploadHash}/appa.toml`,
        source: "upload",
        packageHash: uploadHash,
      }),
    ],
    managedInGithub: true,
  });
  server.use(
    githubSyncSource(),
    http.get(`${baseUrl}/api/openappa/github-sync/self-service`, () =>
      HttpResponse.json({ enabled: true, closedEnvironments: [] }),
    ),
    http.get(`${baseUrl}/api/internal_mcp_catalog`, () =>
      HttpResponse.json([
        { id: catalogId, name: "Code", effectiveActions: ["read", "update"] },
      ]),
    ),
  );
  show();
  const row = await entry("github");
  expect(
    within(row).queryByRole("button", { name: "Detach github from Code" }),
  ).toBeNull();
  expect(
    within(row).queryByRole("combobox", { name: "MCP server" }),
  ).toBeNull();
  expect(within(row).queryByRole("button", { name: "Save" })).toBeNull();
});

test("with self-service off, a reader without the permission to update guardrails changes no battery", async () => {
  vi.mocked(useHasPermissions).mockImplementation(
    (query) =>
      ({
        data: !(
          (query as Record<string, string[] | undefined>).guardrailsPolicy ?? []
        ).includes("update"),
      }) as ReturnType<typeof useHasPermissions>,
  );
  declarations = emptyDeclarations({
    batteries: [declaredGithub({ entry: "batteries/github/appa.toml" })],
    managedInGithub: true,
  });
  server.use(
    githubSyncSource(),
    http.get(`${baseUrl}/api/openappa/github-sync/self-service`, () =>
      HttpResponse.json({ enabled: false, closedEnvironments: [] }),
    ),
    http.get(`${baseUrl}/api/internal_mcp_catalog`, () =>
      HttpResponse.json([
        { id: catalogId, name: "Code", effectiveActions: ["read", "update"] },
      ]),
    ),
  );
  show();
  const row = await entry("github");
  expect(within(row).getByText("Code")).toBeVisible();
  expect(
    within(row).queryByRole("link", { name: /Detach/ }),
  ).not.toBeInTheDocument();
  expect(
    within(row).queryByRole("combobox", { name: "MCP server" }),
  ).not.toBeInTheDocument();
});

test("a battery not yet included under GitHub sync can bind its credential", async () => {
  let written: unknown;
  declarations = emptyDeclarations({ managedInGithub: true });
  batteries = [jevBattery()];
  server.use(
    githubSyncSource(),
    http.put(
      `${baseUrl}/api/openappa/credential-bindings/APPA_PROVIDER_JEV_API_KEY`,
      async ({ request }) => {
        written = await request.json();
        return HttpResponse.json(declarations);
      },
    ),
  );
  show();
  const row = await entry("jev");
  // The switch stages the include, and Save asks the agent for it; the pull
  // request changes the policy.
  const toggle = within(row).getByRole("switch", { name: "Include in policy" });
  await waitFor(() => expect(toggle).toBeEnabled());
  fireEvent.click(toggle);
  expect(toggle).toBeChecked();
  expect(vi.mocked(useRouter)().push).not.toHaveBeenCalled();
  fireEvent.click(within(row).getByRole("button", { name: "Save" }));
  await waitFor(() =>
    expect(vi.mocked(useRouter)().push).toHaveBeenCalledWith(
      agentHref({
        promptKey: "includeBattery",
        battery: {
          name: "jev",
          entry: "batteries/jev/appa.toml",
          namespaces: [],
        },
      }),
    ),
  );
  const select = within(row).getByRole("combobox", {
    name: "APPA_PROVIDER_JEV_API_KEY",
  });
  await waitFor(() => expect(select).toBeEnabled());
  const user = userEvent.setup();
  await user.click(select);
  await user.click(await screen.findByRole("option", { name: "GitHub token" }));
  await waitFor(() => expect(written).toEqual({ key: "github-token" }));
});

test("a key the policy text sets is locked to the repository line", async () => {
  let written = false;
  declarations = emptyDeclarations({
    batteries: [
      declaredGithub({
        credentials: [
          {
            variable: "APPA_PROVIDER_GITHUB_TOKEN",
            key: "github-token",
            source: "policy",
            readers: ["github"],
          },
        ],
      }),
    ],
    managedInGithub: true,
  });
  server.use(
    githubSyncSource(),
    http.put(`${baseUrl}/api/openappa/credential-bindings/:variable`, () => {
      written = true;
      return HttpResponse.json(declarations);
    }),
  );
  show();
  const row = await entry("github");
  const select = within(row).getByRole("combobox", {
    name: "APPA_PROVIDER_GITHUB_TOKEN",
  });
  await waitFor(() => expect(select).toHaveTextContent("GitHub token"));
  expect(select).toBeDisabled();
  expect(row).toHaveTextContent(
    "Set in the policy repository. Remove its line there to manage it here.",
  );
  expect(
    await within(row).findByRole("link", { name: "Remove it by pull request" }),
  ).toHaveAttribute(
    "href",
    agentHref({
      promptKey: "removeCredentialLine",
      battery: { name: "github", entry: "github", namespaces: ["github"] },
      variable: "APPA_PROVIDER_GITHUB_TOKEN",
    }),
  );
  expect(
    await within(row).findByRole("link", { name: /Open the policy file/ }),
  ).toHaveAttribute(
    "href",
    "https://github.com/acme/policy/blob/main/org.appa.toml",
  );
  expect(written).toBe(false);
});

test("a key the policy text sets outside GitHub sync points at the configuration agent", async () => {
  declarations = emptyDeclarations({
    batteries: [
      declaredGithub({
        credentials: [
          {
            variable: "APPA_PROVIDER_GITHUB_TOKEN",
            key: "github-token",
            source: "policy",
            readers: ["github"],
          },
        ],
      }),
    ],
  });
  show();
  const row = await entry("github");
  const select = within(row).getByRole("combobox", {
    name: "APPA_PROVIDER_GITHUB_TOKEN",
  });
  await waitFor(() => expect(select).toHaveTextContent("GitHub token"));
  expect(select).toBeDisabled();
  expect(row).toHaveTextContent(
    "Set by a [credentials] line in the policy text. Ask the configuration agent to remove it to manage it here.",
  );
  expect(row).not.toHaveTextContent("policy repository");
});

test("without the permission to manage guardrails the controls are read-only", async () => {
  grantOnly();
  show();
  expect(await screen.findByText("GitHub rules")).toBeVisible();
  expect(
    screen.queryByRole("columnheader", { name: "Actions" }),
  ).not.toBeInTheDocument();
  expect(
    screen.queryByRole("button", { name: /^(Edit|View) github$/ }),
  ).not.toBeInTheDocument();
  const row = await entry("github");
  expect(
    within(row).getByRole("combobox", { name: "APPA_PROVIDER_GITHUB_TOKEN" }),
  ).toBeDisabled();
  expect(
    within(row).queryByRole("button", { name: /Detach|Attach/ }),
  ).not.toBeInTheDocument();
  expect(
    within(row).queryByRole("combobox", { name: "MCP server" }),
  ).not.toBeInTheDocument();
  // No dead end: the reader can still open the battery's source.
  expect(
    within(row).getByRole("link", { name: "View source" }),
  ).toBeInTheDocument();
});

test("an included battery links to its source on the Policy page; one not included yet shows what it checks and opens its source in a dialog of its own", async () => {
  const user = userEvent.setup();
  let reads = 0;
  declarations = emptyDeclarations({
    batteries: [declaredGithub({ entry: "batteries/github/appa.toml" })],
  });
  batteries = [githubBattery([install()]), jevBattery()];
  server.use(
    http.get(`${baseUrl}/api/openappa/batteries/jev/source`, () => {
      reads += 1;
      return HttpResponse.json({
        entry: "batteries/jev/appa.toml",
        name: "jev",
        kind: "battery",
        content: '[[policy.annotator]]\nname = "jev.tool-call"\n',
      });
    }),
  );
  show();
  const github = await entry("github");
  expect(
    within(github).getByRole("link", { name: "View source" }),
  ).toHaveAttribute(
    "href",
    "/openappa/policy?entry=batteries%2Fgithub%2Fappa.toml",
  );
  // The Policy page shows an included battery; the dialog previews nothing.
  expect(
    within(github).queryByRole("region", { name: "What it checks" }),
  ).toBeNull();
  fireEvent.keyDown(document.activeElement ?? document.body, {
    key: "Escape",
  });
  const jev = await entry("jev");
  expect(within(jev).queryByRole("link", { name: "View source" })).toBeNull();
  const checks = within(jev).getByRole("region", { name: "What it checks" });
  const fact = (label: string) =>
    within(checks).getByText(label).nextElementSibling?.textContent;
  expect(fact("Applies to")).toBe("Every tool call in the organization");
  expect(fact("Namespaces")).toBe("None");
  expect(fact("Annotators")).toBe("jev.tool-call");
  expect(fact("Credentials")).toBe("APPA_PROVIDER_JEV_API_KEY");
  // The source is read only when it is asked for.
  expect(reads).toBe(0);
  await user.click(
    within(checks).getByRole("button", { name: "Preview source" }),
  );
  // It opens in a dialog of its own, in the Policy page's editor.
  const source = await screen.findByRole("dialog", { name: "jev source" });
  expect(
    await within(source).findByText(/name = "jev.tool-call"/),
  ).toBeVisible();
  expect(reads).toBe(1);
  // The battery's dialog shows none of it.
  expect(within(jev).queryByText(/name = "jev.tool-call"/)).toBeNull();
  // The footer's button, not the corner's X.
  await user.click(within(source).getByText("Close", { selector: "button" }));
  await waitFor(() =>
    expect(screen.queryByRole("dialog", { name: "jev source" })).toBeNull(),
  );
  // Closing the source leaves the battery's dialog open.
  expect(screen.getByRole("dialog", { name: dialogName("jev") })).toBeVisible();
});

test("a reader without the permission to manage guardrails previews a battery that is not included, and a failed read offers a retry", async () => {
  const user = userEvent.setup();
  let failing = true;
  grantOnly();
  declarations = emptyDeclarations();
  batteries = [githubBattery()];
  server.use(
    http.get(`${baseUrl}/api/openappa/batteries/github/source`, () =>
      failing
        ? HttpResponse.json(
            { error: { message: "boom", type: "api_internal_server_error" } },
            { status: 500 },
          )
        : HttpResponse.json({
            entry: "batteries/github/appa.toml",
            name: "github",
            kind: "battery",
            content: '[[policy.tool]]\nname = "mcp/github/get_me"\n',
          }),
    ),
  );
  show();
  const checks = within(await entry("github")).getByRole("region", {
    name: "What it checks",
  });
  expect(
    within(checks).getByText("Tool calls on the servers it is attached to"),
  ).toBeVisible();
  await user.click(
    within(checks).getByRole("button", { name: "Preview source" }),
  );
  const source = await screen.findByRole("dialog", { name: "github source" });
  expect(
    await within(source).findByText("Could not load the battery's source"),
  ).toBeVisible();
  failing = false;
  await user.click(within(source).getByRole("button", { name: /retry/i }));
  expect(
    await within(source).findByText(/name = "mcp\/github\/get_me"/),
  ).toBeVisible();
});

test("an alias no entry declares is a warning beside the filters that leads to its line in the policy", async () => {
  declarations = emptyDeclarations({
    repositoryFiles: [],
    unusedAliases: [{ namespace: "stripe", servers: ["billing"], line: 9 }],
  });
  show();
  expect(
    await screen.findByRole("link", {
      name: "One alias in the policy names a battery it does not include: stripe.",
    }),
  ).toHaveAttribute("href", "/openappa/policy?line=9");
  expect(
    screen.queryByRole("button", { name: /stripe/i }),
  ).not.toBeInTheDocument();
});

test("search matches battery descriptions and clears the result set", async () => {
  declarations = emptyDeclarations();
  batteries = [
    githubBattery(),
    {
      ...githubBattery(),
      name: "docs",
      description: "Knowledge rules",
      namespaces: ["reference"],
    },
  ];
  show();
  const search = await screen.findByPlaceholderText(/Search batteries by name/);
  await userEvent.setup().type(search, "knowledge");
  expect(
    screen.getByRole("row", { name: /docs Knowledge rules/ }),
  ).toBeVisible();
  await waitFor(() =>
    expect(
      screen.queryByRole("row", { name: /github GitHub rules/ }),
    ).not.toBeInTheDocument(),
  );
  await userEvent.setup().clear(search);
  expect(
    await screen.findByRole("row", { name: /github GitHub rules/ }),
  ).toBeVisible();
});

test("the status filter narrows the battery table", async () => {
  declarations = emptyDeclarations({
    batteries: [declaredGithub({ status: "active" })],
  });
  show();
  const user = userEvent.setup();
  await screen.findByRole("row", { name: /github GitHub rules/ });
  await user.click(screen.getByRole("combobox", { name: "Filter by status" }));
  await user.click(screen.getByRole("option", { name: "Needs attention" }));
  expect(screen.getByText("No batteries match your filters")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Clear filters" }));
  expect(
    screen.getByRole("row", { name: /github GitHub rules/ }),
  ).toBeVisible();
});

test("Needs attention covers every problem status and keeps the group in the URL", async () => {
  declarations = emptyDeclarations({
    batteries: [
      declaredGithub(),
      { ...declaredGithub({ status: "server_missing" }), name: "bare" },
      { ...declaredGithub({ status: "naming_conflict" }), name: "twin" },
      { ...declaredGithub({ status: "active" }), name: "live" },
      { ...declaredGithub({ status: "unrouted" }), name: "idle" },
    ],
  });
  batteries = [
    githubBattery([install()]),
    { ...githubBattery(), name: "bare", description: "Bare rules" },
    { ...githubBattery(), name: "twin", description: "Twin rules" },
    { ...githubBattery(), name: "live", description: "Live rules" },
    { ...githubBattery(), name: "idle", description: "Idle rules" },
    { ...githubBattery(), name: "docs", description: "Knowledge rules" },
  ];
  show();
  const user = userEvent.setup();
  await screen.findByRole("row", { name: /docs Knowledge rules/ });
  expect(await tableRow("github")).toHaveTextContent(
    "Credential not configured",
  );
  expect(await tableRow("bare")).toHaveTextContent("Server not configured");
  expect(await tableRow("twin")).toHaveTextContent("Server conflict");
  // An organization battery no rule routes to is still configured.
  expect(await tableRow("idle")).toHaveTextContent("Configured");
  expect(await tableRow("docs")).toHaveTextContent("Not configured");
  await user.click(screen.getByRole("combobox", { name: "Filter by status" }));
  await user.click(screen.getByRole("option", { name: "Needs attention" }));
  expect(url.get("status")).toBe("attention");
  for (const name of [/github GitHub rules/, /bare Bare rules/, /twin Twin/])
    expect(screen.getByRole("row", { name })).toBeVisible();
  for (const name of [/live Live rules/, /idle Idle rules/, /docs Knowledge/])
    expect(screen.queryByRole("row", { name })).not.toBeInTheDocument();
});

test("a problem status says on hover what it means", async () => {
  declarations = emptyDeclarations({ batteries: [declaredGithub()] });
  show();
  const user = userEvent.setup();
  await user.hover(
    within(await tableRow("github")).getByText("Credential not configured"),
  );
  expect(await screen.findByRole("tooltip")).toHaveTextContent(
    "Choose a credential for this battery.",
  );
});

test("filters in the URL apply on load, so a reload or a link keeps them", async () => {
  url = new URLSearchParams("status=configured&search=github");
  declarations = emptyDeclarations({
    batteries: [declaredGithub({ status: "active" })],
  });
  batteries = [
    githubBattery([install()]),
    { ...githubBattery(), name: "docs", description: "Knowledge rules" },
  ];
  show();
  expect(
    await screen.findByRole("row", { name: /github GitHub rules/ }),
  ).toBeVisible();
  expect(
    screen.queryByRole("row", { name: /docs Knowledge rules/ }),
  ).not.toBeInTheDocument();
  expect(
    screen.getByRole("combobox", { name: "Filter by status" }),
  ).toHaveTextContent("Configured");
  expect(screen.getByPlaceholderText(/Search batteries by name/)).toHaveValue(
    "github",
  );
});

test("an unknown status in the URL shows every battery", async () => {
  url = new URLSearchParams("status=bogus");
  show();
  expect(
    await screen.findByRole("row", { name: /github GitHub rules/ }),
  ).toBeVisible();
  expect(
    screen.queryByRole("button", { name: "Clear filters" }),
  ).not.toBeInTheDocument();
});

test("pagination shows the next page and search returns to the first", async () => {
  declarations = emptyDeclarations();
  batteries = Array.from({ length: 12 }, (_, index) => ({
    ...githubBattery(),
    name: `battery-${String(index + 1).padStart(2, "0")}`,
    description: `Rules ${index + 1}`,
  }));
  show();
  expect(
    await screen.findByRole("row", { name: /battery-01 Rules 1/ }),
  ).toBeVisible();
  expect(
    screen.queryByRole("row", { name: /battery-12 Rules 12/ }),
  ).not.toBeInTheDocument();
  await userEvent
    .setup()
    .click(screen.getAllByRole("button", { name: "Go to next page" })[0]);
  expect(
    screen.getByRole("row", { name: /battery-12 Rules 12/ }),
  ).toBeVisible();
  await userEvent
    .setup()
    .type(
      screen.getByPlaceholderText(/Search batteries by name/),
      "battery-01",
    );
  expect(
    await screen.findByRole("row", { name: /battery-01 Rules 1/ }),
  ).toBeVisible();
  expect(
    screen.getAllByRole("button", { name: "Go to previous page" })[0],
  ).toBeDisabled();
});

test("one environment leaves nothing to choose", async () => {
  show();
  await tableRow("github");
  expect(
    screen.queryByRole("combobox", { name: "Environment" }),
  ).not.toBeInTheDocument();
});

test("choosing an environment keeps it in the URL and shows each battery as that environment has it", async () => {
  const named = (name: string) => ({ ...githubBattery(), name });
  batteries = [
    githubBattery(),
    named("linear"),
    named("notion"),
    named("sentry"),
  ];
  declarations = emptyDeclarations({
    batteries: [
      // Production connects it for itself, with every credential.
      declaredGithub({ connections: [productionConnection()] }),
      // Only Production connects it, and it has no credential yet.
      declaredGithub({
        name: "linear",
        entry: "batteries/linear/appa.toml",
        organization: false,
        servers: [],
        connections: [
          productionConnection({
            ready: false,
            status: "missing_credentials",
            credentials: [{ variable: GITHUB_TOKEN, key: null }],
            servers: [],
          }),
        ],
      }),
      // The organization's connection rules a server of Production.
      declaredGithub({
        name: "notion",
        entry: "batteries/notion/appa.toml",
        status: "active",
        servers: [
          {
            target: "docs",
            environment: production,
            catalogId: otherCatalogId,
          },
        ],
      }),
    ],
  });
  withProduction({ open: false });
  show();

  // The built-in environment reads the organization's policy: a battery
  // only another environment connects is not included there.
  expect(await tableRow("linear")).toHaveTextContent("Not configured");
  expect(await tableRow("github")).toHaveTextContent(
    "Credential not configured",
  );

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
  const waiting = within(await tableRow("linear")).getByText(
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
  // Removing a battery from the organization's policy is not offered here.
  expect(
    screen.queryByRole("button", { name: "Remove from policy github" }),
  ).not.toBeInTheDocument();

  // The status filter reads the environment's status too.
  await user.click(screen.getByRole("combobox", { name: "Filter by status" }));
  await user.click(screen.getByRole("option", { name: "Needs attention" }));
  await waitFor(() =>
    expect(screen.queryByText("notion")).not.toBeInTheDocument(),
  );
  expect(await tableRow("linear")).toBeVisible();
});

test("the organization's view of a battery names the environments with their own connection and the keys they read", async () => {
  declarations = emptyDeclarations({
    batteries: [
      declaredGithub({
        connections: [
          productionConnection({
            credentials: [{ variable: GITHUB_TOKEN, key: "production-token" }],
          }),
        ],
      }),
    ],
  });
  withProduction({ open: false });
  show();
  const dialog = await entry("github");
  const section = await within(dialog).findByRole("region", {
    name: "Environments with their own connection",
  });
  expect(await within(section).findByText("Production")).toBeVisible();
  expect(within(section).getByText("production-token")).toBeVisible();
  // The organization's connection has no card to choose between.
  expect(
    within(dialog).queryByRole("region", { name: "Connection" }),
  ).not.toBeInTheDocument();
});

test("an environment that follows the organization shows its credential unchanged and attaches its own servers through the organization's policy", async () => {
  let body: unknown;
  declarations = emptyDeclarations({
    batteries: [
      declaredGithub({
        status: "active",
        servers: [{ target: "code", environment: "default", catalogId }],
        credentials: [
          {
            variable: GITHUB_TOKEN,
            key: "github-token",
            source: "binding",
            readers: ["github"],
          },
        ],
      }),
    ],
  });
  withProduction();
  server.use(
    http.post(
      `${baseUrl}/api/openappa/battery-installs`,
      async ({ request }) => {
        body = await request.json();
        return HttpResponse.json(declarations.batteries[0]);
      },
    ),
  );
  show();
  const dialog = await entry("github");
  const follow = await within(dialog).findByRole("radio", {
    name: "Follow Default",
  });
  expect(follow).toBeChecked();
  expect(follow).toHaveAccessibleDescription(
    "Lookups use the organization's credential, github-token. Nothing to set up.",
  );
  expect(
    within(dialog).getByRole("radio", { name: "Production's own" }),
  ).toHaveAccessibleDescription(
    "Lookups use a credential you choose. Only servers in Production use it.",
  );
  // The organization's key is read here, and changed where it is chosen.
  expect(
    within(dialog).getByRole("combobox", { name: GITHUB_TOKEN }),
  ).toBeDisabled();
  expect(dialog).toHaveTextContent(
    "These are the organization's credentials. Switch to Default to change them.",
  );
  // Only Production's servers are listed and offered.
  expect(dialog).toHaveTextContent(
    "Not attached to a server in Production yet.",
  );
  const user = userEvent.setup();
  await user.click(
    within(dialog).getByRole("combobox", { name: "MCP server" }),
  );
  expect(screen.queryByRole("option", { name: "Code" })).toBeNull();
  await user.click(screen.getByRole("option", { name: "Docs" }));
  await user.click(await screen.findByRole("button", { name: "Attach" }));
  await waitFor(() =>
    expect(body).toEqual({ batteryName: "github", catalogId: otherCatalogId }),
  );
});

test("an environment's own connection binds its credential for that environment and attaches its servers in its own policy", async () => {
  let body: unknown;
  let bound: unknown;
  let organizationBound = false;
  declarations = emptyDeclarations({
    batteries: [
      declaredGithub({
        status: "active",
        servers: [{ target: "code", environment: "default", catalogId }],
      }),
    ],
  });
  withProduction();
  server.use(
    http.put(`${baseUrl}/api/openappa/credential-bindings/:variable`, () => {
      organizationBound = true;
      return HttpResponse.json(declarations);
    }),
    http.put(
      `${baseUrl}/api/openappa/environments/:environment/credential-bindings/:variable`,
      async ({ request, params }) => {
        bound = { ...params, body: await request.json() };
        declarations = {
          ...declarations,
          environmentCredentialBindings: [
            {
              environment: production,
              variable: GITHUB_TOKEN,
              key: "github-token",
            },
          ],
        };
        return HttpResponse.json(declarations);
      },
    ),
    http.post(
      `${baseUrl}/api/openappa/battery-installs`,
      async ({ request }) => {
        body = await request.json();
        return HttpResponse.json(declarations.batteries[0]);
      },
    ),
  );
  show();
  const dialog = await entry("github");
  const user = userEvent.setup();
  await user.click(
    await within(dialog).findByRole("radio", { name: "Production's own" }),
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
  await waitFor(() =>
    expect(
      within(dialog).getByRole("combobox", { name: GITHUB_TOKEN }),
    ).toHaveTextContent("GitHub token"),
  );
  // A key chosen on the way to a server is not said to be left behind.
  expect(dialog).not.toHaveTextContent("is not in use");

  await user.click(
    within(dialog).getByRole("combobox", { name: "MCP server" }),
  );
  await user.click(screen.getByRole("option", { name: "Docs" }));
  await user.click(await screen.findByRole("button", { name: "Attach" }));
  await waitFor(() =>
    expect(body).toEqual({
      batteryName: "github",
      catalogId: otherCatalogId,
      connection: "own",
    }),
  );
  expect(organizationBound).toBe(false);
});

test("whoever may change an environment's connection chooses its credential among the ones they may use, without use of every credential", async () => {
  let bound: unknown;
  // Everything but use of every credential: they may use one credential alone.
  vi.mocked(useHasPermissions).mockImplementation(
    (query) =>
      ({
        data: !(
          "credential" in query &&
          (query.credential as string[]).includes("use")
        ),
      }) as ReturnType<typeof useHasPermissions>,
  );
  vi.mocked(useScopedCapabilities).mockReturnValue({
    data: [{ resource: "credential", action: "use", scope: "cred-1" }],
  } as ReturnType<typeof useScopedCapabilities>);
  declarations = emptyDeclarations({
    batteries: [
      declaredGithub({
        status: "active",
        servers: [{ target: "code", environment: "default", catalogId }],
      }),
    ],
  });
  withProduction();
  server.use(
    http.get(`${baseUrl}/api/credentials`, () =>
      HttpResponse.json([
        credential,
        {
          ...credential,
          id: "cred-2",
          key: "github-other",
          name: "Other token",
        },
      ]),
    ),
    http.put(
      `${baseUrl}/api/openappa/environments/:environment/credential-bindings/:variable`,
      async ({ request, params }) => {
        bound = { ...params, body: await request.json() };
        return HttpResponse.json(declarations);
      },
    ),
  );
  show();
  const dialog = await entry("github");
  const user = userEvent.setup();
  await user.click(
    await within(dialog).findByRole("radio", { name: "Production's own" }),
  );
  const select = await within(dialog).findByRole("combobox", {
    name: GITHUB_TOKEN,
  });
  expect(select).toBeEnabled();
  await user.click(select);
  // The credential they may not use is listed, and cannot be picked.
  expect(screen.getByRole("option", { name: /Other token/ })).toHaveAttribute(
    "aria-disabled",
    "true",
  );
  expect(
    screen.getByText(
      "You can't use this credential · ask its owner to share it with you",
    ),
  ).toBeVisible();
  await user.click(screen.getByRole("option", { name: /GitHub token/ }));
  await waitFor(() =>
    expect(bound).toEqual({
      environment: production,
      variable: GITHUB_TOKEN,
      body: { key: "github-token" },
    }),
  );
});

test("an environment with servers on its own connection follows the organization again only once they are detached, and a credential left behind can be removed", async () => {
  let deleted: string | null = null;
  let unbound: unknown;
  const saved = [
    { environment: production, variable: GITHUB_TOKEN, key: "github-token" },
  ];
  batteries = [
    githubBattery([
      install(),
      install({ id: "install-2", catalogId: otherCatalogId }),
    ]),
  ];
  declarations = emptyDeclarations({
    batteries: [
      declaredGithub({
        status: "active",
        servers: [
          { target: "code", environment: "default", catalogId },
          {
            target: "docs",
            environment: production,
            catalogId: otherCatalogId,
          },
        ],
        connections: [productionConnection()],
      }),
    ],
    environmentCredentialBindings: saved,
  });
  withProduction();
  server.use(
    http.delete(
      `${baseUrl}/api/openappa/battery-installs/:id`,
      ({ params }) => {
        deleted = String(params.id);
        // The battery's entry leaves Production's policy with its last server.
        batteries = [githubBattery([install()])];
        declarations = emptyDeclarations({
          batteries: [
            declaredGithub({
              status: "active",
              servers: [{ target: "code", environment: "default", catalogId }],
            }),
          ],
          environmentCredentialBindings: saved,
        });
        return HttpResponse.json({ success: true });
      },
    ),
    http.put(
      `${baseUrl}/api/openappa/environments/:environment/credential-bindings/:variable`,
      async ({ request, params }) => {
        unbound = { ...params, body: await request.json() };
        declarations = { ...declarations, environmentCredentialBindings: [] };
        return HttpResponse.json(declarations);
      },
    ),
  );
  show();
  const dialog = await entry("github");
  expect(
    await within(dialog).findByRole("radio", { name: "Production's own" }),
  ).toBeChecked();
  const follow = within(dialog).getByRole("radio", { name: "Follow Default" });
  expect(follow).toBeDisabled();
  expect(follow).toHaveAccessibleDescription(
    "Detach Production's servers first to follow Default again.",
  );
  // Production's own key, and its own server alone.
  expect(
    await within(dialog).findByRole("combobox", { name: GITHUB_TOKEN }),
  ).toHaveTextContent("GitHub token");
  expect(
    within(dialog).queryByRole("button", { name: "Detach github from Code" }),
  ).not.toBeInTheDocument();

  const user = userEvent.setup();
  await user.click(
    within(dialog).getByRole("button", { name: "Detach github from Docs" }),
  );
  await waitFor(() => expect(deleted).toBe("install-2"));
  expect(
    await within(dialog).findByText(
      "GitHub no longer rules any server in Production. Its credential stays saved for Production and is not in use.",
    ),
  ).toBeVisible();
  await waitFor(() =>
    expect(
      within(dialog).getByRole("radio", { name: "Follow Default" }),
    ).toBeChecked(),
  );

  await user.click(
    within(dialog).getByRole("button", {
      name: "Remove the credential saved for Production",
    }),
  );
  await waitFor(() =>
    expect(unbound).toEqual({
      environment: production,
      variable: GITHUB_TOKEN,
      body: { key: null },
    }),
  );
  await waitFor(() => expect(dialog).not.toHaveTextContent("is not in use"));
});

test("an environment cannot follow a battery the organization does not include, and without the right to change its policy the connection is read-only", async () => {
  declarations = emptyDeclarations({
    batteries: [
      declaredGithub({
        organization: false,
        servers: [],
        connections: [
          {
            ...productionConnection({ servers: [] }),
            environment: "another-environment",
          },
        ],
      }),
    ],
  });
  withProduction();
  const view = show();
  let dialog = await entry("github");
  const follow = await within(dialog).findByRole("radio", {
    name: "Follow Default",
  });
  expect(follow).toBeDisabled();
  expect(follow).toHaveAccessibleDescription(
    "Default does not include this battery.",
  );
  // Its own connection is the one way to have it, so it is the one offered.
  expect(
    within(dialog).getByRole("radio", { name: "Production's own" }),
  ).toBeChecked();
  expect(
    await within(dialog).findByRole("combobox", { name: "MCP server" }),
  ).toBeEnabled();
  view.unmount();

  // Someone who may not change Production's policy reads it alone.
  withProduction({ fields: { canUpdate: false } });
  show();
  dialog = await entry("github");
  const own = await within(dialog).findByRole("radio", {
    name: "Production's own",
  });
  expect(own).toBeDisabled();
  expect(own).not.toBeChecked();
  expect(dialog).toHaveTextContent(
    "Changing Production's connection takes permission to update its Guardrails policy.",
  );
  // Nothing is followed, so no credential is shown as read.
  expect(
    within(dialog).queryByRole("combobox", { name: GITHUB_TOKEN }),
  ).not.toBeInTheDocument();
  expect(
    within(dialog).queryByRole("combobox", { name: "MCP server" }),
  ).not.toBeInTheDocument();
});

test("under Git sync an attach under an environment's own connection asks the configuration agent to write it in that environment's own policy", async () => {
  const writes: string[] = [];
  declarations = emptyDeclarations({
    batteries: [
      declaredGithub({
        entry: "batteries/github/appa.toml",
        status: "active",
        servers: [{ target: "code", environment: "default", catalogId }],
      }),
    ],
    managedInGithub: true,
  });
  withProduction();
  server.use(
    githubSyncSource(),
    http.post(`${baseUrl}/api/openappa/battery-installs`, ({ request }) => {
      writes.push(`${request.method} ${request.url}`);
      return HttpResponse.json({});
    }),
  );
  show();
  const dialog = await entry("github");
  const user = userEvent.setup();
  await user.click(
    await within(dialog).findByRole("radio", { name: "Production's own" }),
  );
  await user.click(
    within(dialog).getByRole("combobox", { name: "MCP server" }),
  );
  await user.click(screen.getByRole("option", { name: "Docs" }));
  await waitFor(() =>
    expect(
      within(dialog).getByRole("button", { name: "Attach" }),
    ).toBeEnabled(),
  );
  await user.click(within(dialog).getByRole("button", { name: "Attach" }));
  expect(within(dialog).getByText("Attached when you save")).toBeVisible();
  await user.click(within(dialog).getByRole("button", { name: "Save" }));
  await waitFor(() =>
    expect(vi.mocked(useRouter)().push).toHaveBeenCalledWith(
      `/chat?${new URLSearchParams({
        agentId: keeper.id,
        user_prompt:
          resolveOpenAppaBatteryChangesPrompt([
            {
              promptKey: "attachBattery",
              battery: {
                name: "github",
                entry: "batteries/github/appa.toml",
                namespaces: ["github"],
              },
              server: { id: otherCatalogId, name: "Docs" },
              environment: { id: production, name: "Production" },
            },
          ]) ?? "",
      })}`,
    ),
  );
  expect(writes).toEqual([]);
});
