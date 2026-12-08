import { archestraApiClient } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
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

vi.mock("@/lib/auth/auth.query");
vi.mock("next/navigation", () => ({
  useRouter: () => ({ prefetch: vi.fn(), push: vi.fn(), replace: vi.fn() }),
}));
vi.mock("@/lib/organization.query");
// The live status comes over the WebSocket feed; this is its answer.
vi.mock("@/lib/mcp/mcp-server.query", () => ({
  useMcpDeploymentStatuses: () => ({
    statuses: {
      "server-default": { state: "running", message: "", error: null },
      "server-staging": { state: "pending", message: "", error: null },
      // Its Deployment is gone, though the install row remains.
      "server-removed": {
        state: "not_created",
        message: "Deployment not created",
        error: null,
      },
    },
    state: "ready",
  }),
}));

import { useHasPermissions } from "@/lib/auth/auth.query";
import {
  useDefaultEnvironment,
  useOrganization,
} from "@/lib/organization.query";
import { PlaywrightEnvironmentBrowsersSection } from "./playwright-environment-browsers-section";

const API_ORIGIN = "http://localhost:9000";
const STAGING_ID = "11111111-1111-4111-8111-111111111111";
const QA_ID = "22222222-2222-4222-8222-222222222222";

const server = setupServer();

beforeAll(() => server.listen({ onUnhandledRequest: "error" }));

beforeEach(() => {
  archestraApiClient.setConfig({ baseUrl: API_ORIGIN });
  answerOrganization({ isPending: false, isError: false });
  vi.mocked(useDefaultEnvironment).mockReturnValue({
    name: "Production",
    namespace: null,
    description: null,
    networkPolicy: {
      egressMode: "restricted",
      domainPreset: "none",
      allowedDomains: ["example.com"],
      allowedCidrs: [],
    },
    validationRegex: null,
    trustedImageRegistries: null,
  });
  server.use(
    http.get(`${API_ORIGIN}/api/environments/playwright-browsers`, () =>
      HttpResponse.json([
        { environmentId: null, serverId: "server-default" },
        { environmentId: STAGING_ID, serverId: "server-staging" },
        { environmentId: QA_ID, serverId: null },
      ]),
    ),
    http.get(`${API_ORIGIN}/api/environments`, () =>
      HttpResponse.json({
        environments: [
          environment({
            id: STAGING_ID,
            name: "staging",
            networkPolicy: {
              egressMode: "unrestricted",
              domainPreset: "none",
              allowedDomains: [],
              allowedCidrs: [],
            },
          }),
          // No policy of its own: it runs under the default environment's.
          environment({ id: QA_ID, name: "qa", networkPolicy: null }),
        ],
        defaultAssignedCatalogCount: 0,
        resourceDefaults: {
          mcpRegistry: null,
          app: null,
          agent: null,
          mcpGateway: null,
          knowledgeSource: null,
        },
      }),
    ),
  );
});

afterEach(() => {
  server.resetHandlers();
  server.events.removeAllListeners();
  vi.clearAllMocks();
});

afterAll(() => {
  server.close();
  archestraApiClient.setConfig({ baseUrl: "" });
});

describe("PlaywrightEnvironmentBrowsersSection", () => {
  it("lists one browser per environment with its status and effective egress", async () => {
    grantEnvironmentUpdate(true);
    renderSection();

    const defaultRow = await findRow("Production");
    expect(defaultRow).toHaveTextContent("Running");
    expect(defaultRow).toHaveTextContent("Allowlist");

    const stagingRow = await findRow("staging");
    expect(stagingRow).toHaveTextContent("Starting");
    expect(stagingRow).toHaveTextContent("Public internet");

    const qaRow = await findRow("qa");
    expect(qaRow).toHaveTextContent("—");
    expect(qaRow).toHaveTextContent("Allowlist");

    // Header row + three environments.
    expect(screen.getAllByRole("row")).toHaveLength(4);
  });

  it("links an environment editor to each environment's egress policy", async () => {
    grantEnvironmentUpdate(true);
    renderSection();

    expect(
      within(await findRow("Production")).getByRole("link", {
        name: "Open Network Egress Policy for Production",
      }),
    ).toHaveAttribute(
      "href",
      "/settings/environments?edit=default&section=egress",
    );
    expect(
      within(await findRow("staging")).getByRole("link", {
        name: "Open Network Egress Policy for staging",
      }),
    ).toHaveAttribute(
      "href",
      `/settings/environments?edit=${STAGING_ID}&section=egress`,
    );
  });

  it("shows a browser whose deployment is gone as not deployed, never running", async () => {
    server.use(
      http.get(`${API_ORIGIN}/api/environments/playwright-browsers`, () =>
        HttpResponse.json([
          { environmentId: null, serverId: "server-default" },
          { environmentId: STAGING_ID, serverId: "server-removed" },
        ]),
      ),
    );
    grantEnvironmentUpdate(true);
    renderSection();

    const stagingRow = await findRow("staging");
    expect(stagingRow).toHaveTextContent("Not deployed");
    expect(stagingRow).not.toHaveTextContent("Running");
  });

  it("says the list could not load instead of showing only Default when the environments fail", async () => {
    server.use(
      http.get(`${API_ORIGIN}/api/environments`, () =>
        HttpResponse.json(
          {
            error: {
              message: "unavailable",
              type: "api_internal_server_error",
            },
          },
          { status: 500 },
        ),
      ),
    );
    grantEnvironmentUpdate(true);
    renderSection();

    expect(await screen.findByText("Couldn't load the browsers")).toBeVisible();
    expect(
      screen.queryByText("Production", { selector: "span.font-medium" }),
    ).toBeNull();
  });

  it("shows no policy until the organization, which holds Default's, has loaded", async () => {
    answerOrganization({ isPending: true, isError: false });
    grantEnvironmentUpdate(true);
    renderSection();

    // Long enough for both list requests to have answered.
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(
      screen.queryByText("qa", { selector: "span.font-medium" }),
    ).toBeNull();
    expect(screen.queryByText("Built-in")).toBeNull();
  });

  it("shows no rows while the environment list has not been requested yet", async () => {
    // The environment list waits for the read permission; the browser list
    // and the organization have already answered.
    vi.mocked(useHasPermissions).mockImplementation(((permissions: {
      environment?: string[];
    }) => ({
      data: !!permissions.environment?.includes("update"),
      isPending: false,
    })) as unknown as typeof useHasPermissions);
    renderSection();

    // Long enough for the browser list to have answered.
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(
      screen.queryByText("Production", { selector: "span.font-medium" }),
    ).toBeNull();
  });

  it("says the list could not load when the organization fails", async () => {
    answerOrganization({ isPending: false, isError: true });
    grantEnvironmentUpdate(true);
    renderSection();

    expect(await screen.findByText("Couldn't load the browsers")).toBeVisible();
    expect(screen.queryByText("Built-in")).toBeNull();
  });

  it("shows nothing, and asks the server for nothing, when the viewer cannot change environments", async () => {
    const requests: string[] = [];
    server.events.on("request:start", ({ request }) => {
      requests.push(new URL(request.url).pathname);
    });
    grantEnvironmentUpdate(false);
    const { container } = renderSection();

    // Long enough for an enabled query to have sent its request.
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(container).toBeEmptyDOMElement();
    expect(requests).toEqual([]);
  });
});

/** The organization query's state; Default's policy comes from its answer. */
function answerOrganization(state: { isPending: boolean; isError: boolean }) {
  vi.mocked(useOrganization).mockReturnValue(
    state as unknown as ReturnType<typeof useOrganization>,
  );
}

/** Reading environments is not enough: the built-in Member role has it. */
function grantEnvironmentUpdate(allowed: boolean) {
  vi.mocked(useHasPermissions).mockImplementation(((permissions: {
    environment?: string[];
  }) => ({
    data: permissions.environment?.includes("update") ? allowed : true,
    isPending: false,
  })) as unknown as typeof useHasPermissions);
}

function renderSection() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <PlaywrightEnvironmentBrowsersSection />
    </QueryClientProvider>,
  );
}

async function findRow(name: string) {
  const cell = await screen.findByText(name, { selector: "span.font-medium" });
  const row = cell.closest("tr");
  if (!row) throw new Error(`no row for ${name}`);
  return row;
}

function environment(fields: {
  id: string;
  name: string;
  networkPolicy: {
    egressMode: "off" | "restricted" | "unrestricted";
    domainPreset: "none";
    allowedDomains: string[];
    allowedCidrs: string[];
  } | null;
}) {
  return {
    organizationId: "org-1",
    description: null,
    namespace: null,
    validationRegex: null,
    trustedImageRegistries: null,
    sortOrder: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    assignedCatalogCount: 0,
    labels: [],
    ...fields,
  };
}
