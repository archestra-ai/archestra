import { archestraApiClient } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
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
  it,
  vi,
} from "vitest";
import { useHasPermissions, useSession } from "@/lib/auth/auth.query";
import { useEnterpriseFeature } from "@/lib/config/config.query";
import { usePathname } from "@/lib/navigation";
import { makeOrganization } from "@/mocks/data/organization";
import NextLlmSettingsPage from "./page";

vi.mock("@/lib/navigation");
vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/config/config.query");
vi.mock("sonner");
vi.mock("@/components/site-announcement-slot", () => ({
  SiteAnnouncementSlot: () => null,
}));

Element.prototype.scrollIntoView = vi.fn();

const API = "http://localhost:9000";
const server = setupServer();
let organization = makeOrganization();
let securityPatches: Record<string, unknown>[];
let integrationPatches: Record<string, unknown>[];
let autoRoutingPuts: unknown[];
let archivePatches: unknown[];
let archive: Record<string, unknown>;
let canEdit = true;

beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterAll(() => {
  server.close();
  archestraApiClient.setConfig({ baseUrl: "" });
});
afterEach(() => server.resetHandlers());
beforeEach(() => {
  vi.clearAllMocks();
  archestraApiClient.setConfig({ baseUrl: API });
  organization = makeOrganization({
    allowUnauthenticatedLlmProxyRequests: false,
    blockUnpricedModels: false,
    keepMediaInLogs: false,
    modelProviderOverrides: null,
  });
  securityPatches = [];
  integrationPatches = [];
  autoRoutingPuts = [];
  archivePatches = [];
  archive = {
    blobProviderId: null,
    afterDays: 30,
    lastRunAt: null,
    lastRunStatus: null,
    lastRunError: null,
    archived: { interactions: 0, mcpToolCalls: 0 },
  };
  canEdit = true;
  vi.mocked(usePathname).mockReturnValue("/next/settings/llm");
  vi.mocked(useSession).mockReturnValue({
    data: { user: { id: "user-1" } },
  } as ReturnType<typeof useSession>);
  vi.mocked(useEnterpriseFeature).mockReturnValue(true);
  vi.mocked(useHasPermissions).mockImplementation(
    (permissions) =>
      ({
        data:
          permissions.organizationSettings?.includes("update") ||
          permissions.llmProxy?.includes("update")
            ? canEdit
            : true,
        isPending: false,
      }) as ReturnType<typeof useHasPermissions>,
  );
  server.use(
    http.get(`${API}/api/organization`, () => HttpResponse.json(organization)),
    http.get(`${API}/api/blob-providers`, () => HttpResponse.json([])),
    http.get(`${API}/api/organization/log-archive`, () =>
      HttpResponse.json(archive),
    ),
    http.patch(`${API}/api/organization/log-archive`, async ({ request }) => {
      const body = (await request.json()) as { blobProviderId: string };
      archivePatches.push(body);
      archive = { ...archive, ...body };
      return HttpResponse.json(archive);
    }),
    http.get(`${API}/api/auto-routing/state`, () =>
      HttpResponse.json({
        enabled: false,
        eligibleApiKeyIds: [],
        decisionProviders: [],
        defaultDecisionModel: "",
      }),
    ),
    http.put(`${API}/api/auto-routing/state`, async ({ request }) => {
      const body = (await request.json()) as { enabled: boolean };
      autoRoutingPuts.push(body);
      return HttpResponse.json({
        enabled: body.enabled,
        eligibleApiKeyIds: [],
        decisionProviders: [],
        defaultDecisionModel: "",
      });
    }),
    http.patch(
      `${API}/api/organization/security-settings`,
      async ({ request }) => {
        const patch = (await request.json()) as Record<string, unknown>;
        securityPatches.push(patch);
        organization = { ...organization, ...patch };
        return HttpResponse.json(organization);
      },
    ),
    http.patch(
      `${API}/api/organization/integration-settings`,
      async ({ request }) => {
        const patch = (await request.json()) as Record<string, unknown>;
        integrationPatches.push(patch);
        organization = { ...organization, ...patch };
        return HttpResponse.json(organization);
      },
    ),
  );
});

function renderPage() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <NextLlmSettingsPage />
    </QueryClientProvider>,
  );
}

const save = async () =>
  userEvent.click(await screen.findByRole("button", { name: "Save" }));

/** Opens a provider's name in place, as an admin does with its pencil. */
const openRename = async (label: string) => {
  await userEvent.click(
    screen.getByRole("button", { name: `Rename ${label}` }),
  );
  return screen.getByRole("textbox", { name: `${label} display name` });
};

describe("Settings → LLM", () => {
  it("saves each changed setting to its own endpoint, and nothing else", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(
      await screen.findByRole("switch", { name: "Block unpriced models" }),
    );
    await user.click(
      screen.getByRole("switch", { name: "Keep media in logs" }),
    );
    await user.click(
      await screen.findByRole("switch", { name: "Auto routing" }),
    );
    expect(
      screen.getByText("Unpriced models, Auto routing, Media in logs"),
    ).toBeVisible();

    await save();
    await waitFor(() =>
      expect(securityPatches).toEqual([
        { blockUnpricedModels: true, keepMediaInLogs: true },
      ]),
    );
    await waitFor(() => expect(autoRoutingPuts).toEqual([{ enabled: true }]));
    expect(integrationPatches).toEqual([]);
    expect(archivePatches).toEqual([]);
  });

  it("puts the saved values back on Discard", async () => {
    const user = userEvent.setup();
    renderPage();
    const keyless = await screen.findByRole("switch", {
      name: "Requests without a virtual key",
    });
    await user.click(keyless);
    expect(keyless).toBeChecked();
    await user.click(screen.getByRole("button", { name: "Discard" }));
    expect(keyless).not.toBeChecked();
    expect(securityPatches).toEqual([]);
  });

  it("stops archiving old logs as a null provider", async () => {
    archive = { ...archive, blobProviderId: "bucket-1" };
    const user = userEvent.setup();
    renderPage();
    await user.click(
      await screen.findByRole("combobox", {
        name: "Blob provider for archived logs",
      }),
    );
    await user.click(
      await screen.findByRole("option", { name: "Don't archive" }),
    );
    await save();
    await waitFor(() =>
      expect(archivePatches).toEqual([{ blobProviderId: null }]),
    );
  });

  it("says when the last archive run failed, with the error under the row", async () => {
    archive = {
      ...archive,
      blobProviderId: "bucket-1",
      lastRunAt: "2026-12-05T10:22:23.000Z",
      lastRunStatus: "failed",
      lastRunError: "canceling statement due to statement timeout",
    };
    const user = userEvent.setup();
    renderPage();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      /The last run failed/,
    );
    expect(screen.queryByText(/statement timeout/)).not.toBeInTheDocument();
    await user.click(
      screen.getByRole("button", { name: "Show error details" }),
    );
    expect(screen.getByText(/statement timeout/).tagName).toBe("PRE");
  });

  it("is read-only for someone who can't change settings", async () => {
    canEdit = false;
    renderPage();
    expect(
      await screen.findByRole("switch", { name: "Block unpriced models" }),
    ).toBeDisabled();
    expect(
      screen.getByText("Your role can't change organization settings."),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Rename OpenAI API keys" }),
    ).toBeDisabled();
  });
});

describe("Settings → LLM model providers", () => {
  it("turns off GitHub Copilot's personal plan alone", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(
      await screen.findByRole("switch", {
        name: "Offer GitHub Copilot personal subscription",
      }),
    );
    await save();
    await waitFor(() =>
      expect(integrationPatches).toEqual([
        {
          modelProviderOverrides: {
            "github-copilot": { plans: { personal: { hidden: true } } },
          },
        },
      ]),
    );
  });

  it("stores both Copilot plans off as the provider off", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(
      await screen.findByRole("switch", {
        name: "Offer GitHub Copilot personal subscription",
      }),
    );
    await user.click(
      screen.getByRole("switch", {
        name: "Offer GitHub Copilot Organization enterprise plan",
      }),
    );
    await save();
    await waitFor(() =>
      expect(integrationPatches).toEqual([
        { modelProviderOverrides: { "github-copilot": { hidden: true } } },
      ]),
    );
  });

  it("renames a provider in place and saves the name", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByTestId("model-provider-row-github-copilot-enterprise");
    const input = await openRename(
      "GitHub Copilot Organization enterprise plan",
    );
    expect(input).toHaveAttribute("placeholder", "GitHub Copilot Organization");
    await user.clear(input);
    await user.type(input, "Copilot for Teams{Enter}");
    expect(
      screen.getByTestId("model-provider-row-github-copilot-enterprise"),
    ).toHaveTextContent("Copilot for Teams");
    expect(
      screen.getByTestId("model-provider-row-github-copilot-enterprise"),
    ).toHaveTextContent("renamed from GitHub Copilot Organization");
    await save();
    await waitFor(() =>
      expect(integrationPatches).toEqual([
        {
          modelProviderOverrides: {
            "github-copilot": {
              plans: { enterprise: { displayName: "Copilot for Teams" } },
            },
          },
        },
      ]),
    );
  });

  it("throws a rename away on Escape, and keeps it when the field loses focus", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByTestId("model-provider-row-openai");
    let input = await openRename("OpenAI API keys");
    await user.type(input, "Ignored{Escape}");
    expect(
      screen.getByTestId("model-provider-row-openai"),
    ).not.toHaveTextContent("Ignored");
    input = await openRename("OpenAI API keys");
    await user.clear(input);
    await user.type(input, "Our OpenAI");
    await user.tab();
    expect(screen.getByTestId("model-provider-row-openai")).toHaveTextContent(
      "Our OpenAI",
    );
  });

  it("resets a renamed provider to its own name", async () => {
    organization = makeOrganization({
      modelProviderOverrides: { openai: { displayName: "Our OpenAI" } },
    });
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("Our OpenAI");
    await openRename("OpenAI API keys");
    await user.click(screen.getByRole("button", { name: "Reset to OpenAI" }));
    await save();
    await waitFor(() =>
      expect(integrationPatches).toEqual([{ modelProviderOverrides: null }]),
    );
  });

  it("finds a plan by its plan name", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByTestId("model-provider-row-openai");
    await user.type(
      screen.getByRole("searchbox", { name: "Search providers" }),
      "enterprise",
    );
    expect(screen.queryByTestId("model-provider-row-openai")).toBeNull();
    expect(
      screen.getByTestId("model-provider-row-github-copilot-enterprise"),
    ).toBeInTheDocument();
  });
});
