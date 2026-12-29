import {
  archestraApiClient,
  type McpRuntimeTierSettingsInput,
  resolveMcpRuntimeTiers,
} from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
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
// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import {
  useEnterpriseFeature,
  useFeature,
  useSmallTeamTier,
} from "@/lib/config/config.query";
// SPDX-SnippetEnd
import { usePathname } from "@/lib/navigation";
import { makeOrganization } from "@/mocks/data/organization";
import NextMcpSettingsPage from "./page";

vi.mock("@/lib/navigation");
vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/config/config.query");
vi.mock("sonner");
vi.mock("@/components/site-announcement-slot", () => ({
  SiteAnnouncementSlot: () => null,
}));

const API = "http://localhost:9000";
const server = setupServer();
let organization = makeOrganization();
let patches: Record<string, unknown>[];
let tiers: McpRuntimeTierSettingsInput["tiers"];
let tierBodies: unknown[];
let refuseTierSave: string | null;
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
    onlineMcpCatalogEnabled: true,
    defaultPersonalAgentAccessAllTools: true,
    mcpIdleHibernationEnabled: false,
  });
  patches = [];
  tierBodies = [];
  refuseTierSave = null;
  tiers = [tier("Small", 0.5), tier("Large", 2)];
  canEdit = true;
  vi.mocked(usePathname).mockReturnValue("/next/settings/mcp");
  vi.mocked(useSession).mockReturnValue({
    data: { user: { id: "user-1" } },
  } as ReturnType<typeof useSession>);
  vi.mocked(useHasPermissions).mockImplementation(
    () =>
      ({ data: canEdit, isPending: false }) as ReturnType<
        typeof useHasPermissions
      >,
  );
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  vi.mocked(useEnterpriseFeature).mockReturnValue(true);
  vi.mocked(useSmallTeamTier).mockReturnValue(
    undefined as ReturnType<typeof useSmallTeamTier>,
  );
  // SPDX-SnippetEnd
  vi.mocked(useFeature).mockReturnValue(undefined as never);
  server.use(
    http.get(`${API}/api/organization`, () => HttpResponse.json(organization)),
    http.patch(`${API}/api/organization/mcp-settings`, async ({ request }) => {
      const patch = (await request.json()) as Record<string, unknown>;
      patches.push(patch);
      organization = { ...organization, ...patch };
      return HttpResponse.json(organization);
    }),
    http.get(`${API}/api/organization/mcp-runtime-tiers`, () =>
      HttpResponse.json(resolveMcpRuntimeTiers({ tiers })),
    ),
    http.patch(
      `${API}/api/organization/mcp-runtime-tiers`,
      async ({ request }) => {
        const body = (await request.json()) as { tiers: typeof tiers };
        tierBodies.push(body);
        if (refuseTierSave) {
          return HttpResponse.json(
            { error: { message: refuseTierSave, type: "api_conflict_error" } },
            { status: 409 },
          );
        }
        tiers = body.tiers;
        return HttpResponse.json(resolveMcpRuntimeTiers({ tiers }));
      },
    ),
  );
});

function tier(name: string, cpuRequest: number) {
  return {
    name,
    cpuRequest,
    cpuLimit: null,
    memoryRequestMiB: null,
    memoryLimitMiB: null,
  };
}

function renderPage() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <NextMcpSettingsPage />
    </QueryClientProvider>,
  );
}

describe("Settings → MCP", () => {
  it("saves only the settings that changed, naming them in the save bar", async () => {
    const user = userEvent.setup();
    renderPage();
    const catalog = await screen.findByRole("switch", {
      name: "Online catalog",
    });
    expect(catalog).toBeChecked();
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();

    await user.click(catalog);
    await user.click(
      screen.getByRole("combobox", { name: "Personal tool mode" }),
    );
    await user.click(await screen.findByRole("option", { name: /Custom/ }));
    expect(
      screen.getByText("Personal tool mode, Online catalog"),
    ).toBeVisible();

    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(patches).toEqual([
        {
          onlineMcpCatalogEnabled: false,
          defaultPersonalAgentAccessAllTools: false,
        },
      ]),
    );
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Save" })).toBeNull(),
    );
  });

  it("puts the saved values back on Discard", async () => {
    const user = userEvent.setup();
    renderPage();
    const hibernation = await screen.findByRole("switch", {
      name: "Idle hibernation",
    });
    await user.click(hibernation);
    expect(hibernation).toBeChecked();
    await user.click(screen.getByRole("button", { name: "Discard" }));
    expect(hibernation).not.toBeChecked();
    expect(patches).toEqual([]);
  });

  it("does not offer idle hibernation on Docker", async () => {
    vi.mocked(useFeature).mockImplementation(((name: string) =>
      name === "orchestratorBackend" ? "docker" : undefined) as never);
    renderPage();
    await screen.findByRole("switch", { name: "Online catalog" });
    expect(
      screen.queryByRole("switch", { name: "Idle hibernation" }),
    ).not.toBeInTheDocument();
  });

  it("makes idle hibernation inert without an enterprise licence, leaving the rest editable", async () => {
    vi.mocked(useEnterpriseFeature).mockReturnValue(false);
    renderPage();
    expect(
      await screen.findByRole("switch", { name: "Idle hibernation" }),
    ).toBeDisabled();
    expect(
      screen.getByRole("switch", { name: "Online catalog" }),
    ).toBeEnabled();
  });

  it("shows the settings read-only, without tier actions, to someone who can't change them", async () => {
    canEdit = false;
    renderPage();
    expect(
      await screen.findByText("Your role can't change organization settings."),
    ).toBeVisible();
    expect(
      screen.getByRole("switch", { name: "Online catalog" }),
    ).toBeDisabled();
    await screen.findByText("Small");
    expect(
      screen.queryByRole("button", { name: "Create tier" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Actions for Small" }),
    ).not.toBeInTheDocument();
  });
});

describe("Settings → MCP runtime tiers", () => {
  it("deletes a tier, keeping the others as stored", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(
      await screen.findByRole("button", { name: "Actions for Small" }),
    );
    await user.click(screen.getByRole("menuitem", { name: /Delete/ }));
    const dialog = screen.getByRole("dialog", { name: "Delete tier Small?" });
    await user.click(
      within(dialog).getByRole("button", { name: "Delete tier" }),
    );
    await waitFor(() =>
      expect(tierBodies).toEqual([{ tiers: [tier("Large", 2)] }]),
    );
    await waitFor(() =>
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
    );
  });

  it("keeps the confirm open with the reason when the tier is in use", async () => {
    refuseTierSave = "Tier Small is used by 2 MCP servers";
    const user = userEvent.setup();
    renderPage();
    await user.click(
      await screen.findByRole("button", { name: "Actions for Small" }),
    );
    await user.click(screen.getByRole("menuitem", { name: /Delete/ }));
    const dialog = screen.getByRole("dialog", { name: "Delete tier Small?" });
    await user.click(
      within(dialog).getByRole("button", { name: "Delete tier" }),
    );
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "Tier Small is used by 2 MCP servers",
    );
  });

  it("refuses to delete the last tier and says why", async () => {
    tiers = [tier("Only", 1)];
    const user = userEvent.setup();
    renderPage();
    await user.click(
      await screen.findByRole("button", { name: "Actions for Only" }),
    );
    const remove = screen.getByRole("menuitem", { name: /Delete/ });
    expect(remove).toHaveAttribute("aria-disabled", "true");
    expect(remove).toHaveTextContent("Keep at least one tier");
  });

  it("opens the tier dialog to create one", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(
      await screen.findByRole("button", { name: "Create tier" }),
    );
    expect(
      screen.getByRole("dialog", { name: "Create tier" }),
    ).toBeInTheDocument();
  });
});
