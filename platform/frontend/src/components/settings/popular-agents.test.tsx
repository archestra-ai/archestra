import { archestraApiClient, PopularAgentIdSchema } from "@archestra/shared";
import {
  dehydrate,
  hydrate,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { useState } from "react";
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
import {
  AGENT_CATALOG_TEMPLATE_NAMES,
  AgentCatalog,
} from "@/components/agent-pages/agent-catalog";
import {
  type AgentRuntimeConfig,
  defaultAgentRuntime,
} from "@/components/agent-runtime-fields";
import {
  AgentRuntimePicker,
  type AgentRuntimeSelection,
} from "@/components/agent-runtime-picker";
import {
  useHasPermissions,
  useMissingPermissions,
  useSession,
} from "@/lib/auth/auth.query";
import { useFeature } from "@/lib/config/config.query";
import { useAppIconLogo, useAppName } from "@/lib/hooks/use-app-name";
import { organizationKeys } from "@/lib/organization.query";
import { makeOrganization, teamsSeed } from "@/mocks/data/organization";
import { IntegrationAvailabilitySection } from "./integration-availability-section";

vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/config/config.query");
vi.mock("@/lib/hooks/use-app-name");
vi.mock("sonner");
// The list's Permissions button reads the URL for its deep link.
vi.mock("@/lib/navigation", () => ({
  usePathname: () => "/settings/agents/runtimes",
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

const origin = "http://localhost:9000";
const server = setupServer();
let organization = makeOrganization();
let writes: unknown[] = [];

beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterEach(() => server.resetHandlers());
afterAll(() => {
  server.close();
  archestraApiClient.setConfig({ baseUrl: "" });
});
beforeEach(() => {
  vi.clearAllMocks();
  Element.prototype.scrollIntoView = vi.fn();
  organization = makeOrganization();
  writes = [];
  archestraApiClient.setConfig({ baseUrl: origin });
  vi.mocked(useSession).mockReturnValue({
    data: { user: { id: "test-user" } },
  } as ReturnType<typeof useSession>);
  vi.mocked(useHasPermissions).mockReturnValue({
    data: true,
    isPending: false,
  } as ReturnType<typeof useHasPermissions>);
  vi.mocked(useMissingPermissions).mockReturnValue({});
  vi.mocked(useFeature).mockReturnValue(undefined);
  vi.mocked(useAppName).mockReturnValue("Test Platform");
  vi.mocked(useAppIconLogo).mockReturnValue("/logo-icon.svg");
  server.use(
    http.get(`${origin}/api/agent-runtime-templates`, () =>
      HttpResponse.json([]),
    ),
    http.get(`${origin}/api/agent-runtime-templates/built-ins`, () =>
      HttpResponse.json([]),
    ),
    http.get(`${origin}/api/agent-runtime-templates/access`, () =>
      HttpResponse.json({
        runtimes: PopularAgentIdSchema.options.map((id) => ({
          id,
          canUse: true,
          canConfigure: true,
        })),
        canConfigureAny: true,
      }),
    ),
    http.get(`${origin}/api/teams`, () => HttpResponse.json(teamsSeed)),
    http.get(`${origin}/api/organization`, () =>
      HttpResponse.json(organization),
    ),
    http.patch(
      `${origin}/api/organization/integration-settings`,
      async ({ request }) => {
        const payload = (await request.json()) as Partial<typeof organization>;
        writes.push(payload);
        organization = { ...organization, ...payload };
        return HttpResponse.json(organization);
      },
    ),
  );
});

function renderFlow({
  cached = false,
  runtimeId = "chat",
}: {
  cached?: boolean;
  runtimeId?: AgentRuntimeSelection;
} = {}) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  if (cached)
    queryClient.setQueryData(organizationKeys.details(), organization);
  const view = render(
    <QueryClientProvider client={queryClient}>
      <IntegrationAvailabilitySection
        catalogKey="popularAgentOverrides"
        catalog={PopularAgentIdSchema.options}
        title="Popular agent settings"
        options={PopularAgentIdSchema.options.map((id) => ({
          value: id,
          label: AGENT_CATALOG_TEMPLATE_NAMES[id],
        }))}
        placeholder="Select popular agents…"
        emptyMessage="No agents found."
        savedMessage="Popular agents updated"
      />
      <AgentCatalog
        canCreateAgent
        runtimeAvailable
        onStartFromScratch={vi.fn()}
        onStartFromImage={vi.fn()}
        onAddExternalAgent={vi.fn()}
        onSelect={vi.fn()}
      />
      <RuntimeFlow initialId={runtimeId} />
    </QueryClientProvider>,
  );
  return { ...view, queryClient };
}

function RuntimeFlow({ initialId }: { initialId: AgentRuntimeSelection }) {
  const [selectedId, setSelectedId] = useState(initialId);
  const [runtime, setRuntime] = useState<AgentRuntimeConfig | null>(
    initialId === "chat"
      ? null
      : {
          ...defaultAgentRuntime(),
          image: "registry.example.com/existing:1",
          command: ["archestra-codex"],
          environment: [{ key: "KEEP_SETTING", value: "kept" }],
        },
  );
  return (
    <>
      <AgentRuntimePicker
        selectedId={selectedId}
        value={runtime}
        onSelect={(id, next) => {
          setSelectedId(id);
          setRuntime(next);
        }}
        onChange={setRuntime}
        modelBlock={<div>Model settings</div>}
        modelSummary="Model settings"
      />
      <output data-testid="runtime-state">{JSON.stringify(runtime)}</output>
    </>
  );
}

async function remove(name: string) {
  await userEvent.click(screen.getByRole("button", { name: `Remove ${name}` }));
}

function picker() {
  return within(screen.getByRole("list", { name: "Agent Runtimes" }));
}

function savedOverrides(ids: string[]) {
  return Object.fromEntries(
    PopularAgentIdSchema.options.map((id) => [
      id,
      ids.includes(id) ? { position: ids.indexOf(id) } : { hidden: true },
    ]),
  );
}

async function ready() {
  // Runtime cards appear once the reader's runtime access is known.
  await screen.findByRole("button", { name: /^Custom image/ });
  await waitFor(() =>
    expect(
      screen.queryByRole("status", { name: "Loading Agent Runtimes" }),
    ).not.toBeInTheDocument(),
  );
}

describe("popular agent configuration", () => {
  it("preserves sparse saved positions in the creation catalog and runtime picker", async () => {
    organization.popularAgentOverrides = { codex: { position: 3 } };
    renderFlow();
    await screen.findByRole("button", { name: /Claude Code / });
    const section = screen
      .getByRole("heading", { name: "Choose an agent" })
      .closest("section");
    if (!section) throw new Error("Missing catalog section");
    expect(within(section).getAllByRole("button")[1]).toHaveTextContent(
      "Codex",
    );
    expect(screen.getAllByRole("radio")[1]).toHaveAccessibleName("Codex");
  });

  it("revalidates restored settings without relying on a catalog elsewhere on the page", async () => {
    const previousClient = new QueryClient();
    previousClient.setQueryData(organizationKeys.details(), organization);
    const snapshot = dehydrate(previousClient);
    organization = {
      ...organization,
      popularAgentOverrides: savedOverrides(["claude-code", "codex"]),
    };
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    hydrate(queryClient, snapshot);
    render(
      <QueryClientProvider client={queryClient}>
        <IntegrationAvailabilitySection
          catalogKey="popularAgentOverrides"
          catalog={PopularAgentIdSchema.options}
          title="Agent Runtimes"
          options={PopularAgentIdSchema.options.map((id) => ({
            value: id,
            label: AGENT_CATALOG_TEMPLATE_NAMES[id],
          }))}
          placeholder="Select Agent Runtimes…"
          emptyMessage="No agents found."
          savedMessage="Agent Runtimes updated"
        />
      </QueryClientProvider>,
    );
    await waitFor(() =>
      expect(
        picker().getAllByRole("button", { name: /^Remove / }),
      ).toHaveLength(2),
    );
    expect(picker().queryByText("OpenCode")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Save" }),
    ).not.toBeInTheDocument();
    expect(writes).toEqual([]);
  });

  it("withholds cached templates during a fresh read and offers retry after a refresh failure", async () => {
    const responseReady = Promise.withResolvers<void>();
    server.use(
      http.get(
        `${origin}/api/organization`,
        async () => {
          await responseReady.promise;
          return HttpResponse.json(
            { error: { message: "Unavailable" } },
            { status: 500 },
          );
        },
        { once: true },
      ),
    );
    renderFlow({ cached: true });
    try {
      expect(
        screen.queryByRole("button", { name: /Codex / }),
      ).not.toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: /^Test Platform Built into/ }),
      ).toBeInTheDocument();
    } finally {
      responseReady.resolve();
    }
    await waitFor(() =>
      expect(screen.getAllByText("Could not load Agent Runtimes")).toHaveLength(
        2,
      ),
    );
    expect(
      screen.queryByRole("button", { name: /Codex / }),
    ).not.toBeInTheDocument();
    organization.popularAgentOverrides = { codex: { hidden: true } };
    await userEvent.click(screen.getAllByRole("button", { name: "Retry" })[0]);
    await screen.findByRole("button", { name: /Claude Code / });
    expect(
      screen.queryByRole("button", { name: /Codex / }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("radio", { name: "Codex" }),
    ).not.toBeInTheDocument();
  });

  it("waits for saved overrides before allowing edits", async () => {
    organization.popularAgentOverrides = { codex: { hidden: true } };
    const responseReady = Promise.withResolvers<void>();
    server.use(
      http.get(`${origin}/api/organization`, async () => {
        await responseReady.promise;
        return HttpResponse.json(organization);
      }),
    );
    renderFlow();
    try {
      for (const button of screen.getAllByRole("button", {
        name: /^Remove /,
      })) {
        expect(button).toBeDisabled();
      }
      await remove("Claude Code");
      expect(
        screen.queryByRole("button", { name: "Save" }),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: /Claude Code / }),
      ).not.toBeInTheDocument();
      expect(writes).toEqual([]);
    } finally {
      responseReady.resolve();
    }
    await ready();
    await waitFor(() =>
      expect(picker().queryByText("Codex")).not.toBeInTheDocument(),
    );
    await remove("Claude Code");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(writes).toEqual([
        {
          popularAgentOverrides: savedOverrides([
            "opencode",
            "hermes",
            "openclaw",
            "grok",
            "kimi",
            "copilot",
          ]),
        },
      ]),
    );
  });

  it("shows a retry for failed organization reads and applies saved choices on recovery", async () => {
    organization.popularAgentOverrides = { codex: { hidden: true } };
    server.use(
      http.get(
        `${origin}/api/organization`,
        () =>
          HttpResponse.json(
            { error: { message: "Unavailable" } },
            { status: 500 },
          ),
        { once: true },
      ),
    );
    renderFlow();
    await waitFor(() =>
      expect(screen.getAllByText("Could not load Agent Runtimes")).toHaveLength(
        2,
      ),
    );
    expect(
      screen.getByText("Could not load available options"),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /Codex / }),
    ).not.toBeInTheDocument();
    await userEvent.click(screen.getAllByRole("button", { name: "Retry" })[0]);
    await screen.findByRole("button", { name: /Claude Code / });
    expect(screen.queryAllByText("Could not load Agent Runtimes")).toHaveLength(
      0,
    );
    expect(
      screen.queryByRole("button", { name: /Codex / }),
    ).not.toBeInTheDocument();
  });

  it("keeps all templates by default, discards drafts, and saves choices to the catalog", async () => {
    renderFlow();
    await ready();
    for (const name of Object.values(AGENT_CATALOG_TEMPLATE_NAMES)) {
      expect(
        screen.getByRole("button", { name: new RegExp(`${name} `) }),
      ).toBeInTheDocument();
      expect(screen.getByRole("radio", { name })).toBeInTheDocument();
    }
    expect(
      screen.getByRole("button", { name: "Add Agent Runtime" }),
    ).toBeDisabled();
    await remove("Codex");
    expect(
      screen.getByRole("button", { name: "Add Agent Runtime" }),
    ).toBeEnabled();
    expect(screen.getByRole("button", { name: /Codex / })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(picker().getByText("Codex")).toBeInTheDocument();
    expect(writes).toEqual([]);
    await remove("Codex");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: /Codex / }),
      ).not.toBeInTheDocument(),
    );
    expect(writes).toEqual([
      {
        popularAgentOverrides: savedOverrides([
          "claude-code",
          "opencode",
          "hermes",
          "openclaw",
          "grok",
          "kimi",
          "copilot",
        ]),
      },
    ]);
    expect(
      screen.getByRole("button", { name: /Claude Code / }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("radio", { name: "Codex" }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("radio", { name: "Claude Code" }),
    ).toBeInTheDocument();
  });

  it("loads saved choices, leaves only Custom image when every template is hidden, and can restore a template", async () => {
    organization.popularAgentOverrides = Object.fromEntries(
      PopularAgentIdSchema.options.map((id) => [id, { hidden: true }]),
    );
    renderFlow();
    await screen.findByRole("button", {
      name: "Add Agent Runtime",
    });
    await waitFor(() => expect(screen.getAllByRole("radio")).toHaveLength(2));
    expect(
      screen.getByRole("radio", { name: "Test Platform" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("radio", { name: "Custom image" }),
    ).toBeInTheDocument();
    await ready();
    const codingAgents = screen
      .getByRole("heading", { name: "Choose an agent" })
      .closest("section") as HTMLElement;
    expect(
      within(codingAgents)
        .getAllByRole("button")
        .map((button) => button.querySelector(".font-medium")?.textContent),
    ).toEqual(["Test Platform", "Custom image"]);
    expect(
      screen.getByRole("button", { name: /^Test Platform Built into/ }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /Connect via A2A/ }),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Add Agent Runtime" }),
      ).toBeEnabled(),
    );
    await userEvent.click(
      screen.getByRole("button", { name: "Add Agent Runtime" }),
    );
    await userEvent.click(screen.getByRole("button", { name: "Codex" }));
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await ready();
    expect(screen.getByRole("button", { name: /Codex / })).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /^Hermes / }),
    ).not.toBeInTheDocument();
    expect(organization.popularAgentOverrides?.codex).toEqual({ position: 0 });
    expect(screen.getByRole("radio", { name: "Codex" })).toBeInTheDocument();
  });

  it("keeps a hidden existing runtime as a custom image without replacing its configuration", async () => {
    organization.popularAgentOverrides = { codex: { hidden: true } };
    renderFlow({ runtimeId: "codex" });
    await ready();
    expect(
      screen.queryByRole("radio", { name: "Codex" }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "Custom image" })).toBeChecked();
    await userEvent.click(screen.getByRole("button", { name: /^Image/ }));
    expect(screen.getByLabelText("Container image")).toHaveValue(
      "registry.example.com/existing:1",
    );
    expect(
      JSON.parse(screen.getByTestId("runtime-state").textContent ?? "null"),
    ).toMatchObject({
      image: "registry.example.com/existing:1",
      command: ["archestra-codex"],
      environment: [{ key: "KEEP_SETTING", value: "kept" }],
    });
    expect(writes).toEqual([]);
  });
  it("preserves unsaved selections during a refresh and cancels to the latest saved choices", async () => {
    const { queryClient } = renderFlow();
    await ready();
    await remove("Codex");
    organization = {
      ...organization,
      popularAgentOverrides: { hermes: { hidden: true } },
    };
    await act(async () => {
      await queryClient.invalidateQueries({
        queryKey: organizationKeys.details(),
      });
    });
    const selected = picker();
    expect(selected.queryByText("Codex")).not.toBeInTheDocument();
    expect(selected.getByText("Hermes")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(selected.getByText("Codex")).toBeInTheDocument();
    expect(selected.queryByText("Hermes")).not.toBeInTheDocument();
    expect(writes).toEqual([]);
  });

  it("appends a restored choice and saves the resulting order", async () => {
    renderFlow();
    await ready();
    await remove("Codex");
    await userEvent.click(
      screen.getByRole("button", { name: "Add Agent Runtime" }),
    );
    await userEvent.click(screen.getByRole("button", { name: "Codex" }));
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(writes).toEqual([
        {
          popularAgentOverrides: savedOverrides([
            "claude-code",
            "opencode",
            "hermes",
            "openclaw",
            "grok",
            "kimi",
            "copilot",
            "codex",
          ]),
        },
      ]),
    );
    await waitFor(() =>
      expect(
        screen
          .getAllByRole("radio")
          .map((radio) => radio.closest("label")?.textContent),
      ).toEqual([
        "Test Platform",
        "Claude Code",
        "OpenCode",
        "Hermes",
        "OpenClaw",
        "Grok Build",
        "Kimi Code",
        "GitHub Copilot CLI",
        "Codex",
        "Custom image",
      ]),
    );
  });

  it("cancels a reorder, then saves and reloads it in the catalog and runtime picker", async () => {
    const view = renderFlow();
    await ready();
    const reorder = async () => {
      screen.getByRole("button", { name: "Reorder Codex" }).focus();
      await userEvent.keyboard("{ArrowLeft}");
    };
    await reorder();
    expect(picker().getAllByRole("listitem")[0]).toHaveTextContent("Codex");
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(picker().getAllByRole("listitem")[0]).toHaveTextContent(
      "Claude Code",
    );
    expect(writes).toEqual([]);
    await reorder();
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(writes).toEqual([
        {
          popularAgentOverrides: savedOverrides([
            "codex",
            "claude-code",
            "opencode",
            "hermes",
            "openclaw",
            "grok",
            "kimi",
            "copilot",
          ]),
        },
      ]),
    );
    view.unmount();
    renderFlow();
    await ready();
    expect(picker().getAllByRole("listitem")[0]).toHaveTextContent("Codex");
    const section = screen
      .getByRole("heading", { name: "Choose an agent" })
      .closest("section");
    if (!section) throw new Error("Missing catalog section");
    expect(within(section).getAllByRole("button")[1]).toHaveTextContent(
      "Codex",
    );
    expect(screen.getAllByRole("radio")[1]).toHaveAccessibleName("Codex");
  });

  it("keeps the saved catalog and draft when a save fails", async () => {
    server.use(
      http.patch(`${origin}/api/organization/integration-settings`, () =>
        HttpResponse.json(
          { error: { message: "Save failed" } },
          { status: 500 },
        ),
      ),
    );
    renderFlow();
    await ready();
    await remove("Codex");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Save" })).toBeEnabled(),
    );
    expect(screen.getByRole("button", { name: /Codex / })).toBeInTheDocument();
    expect(picker().queryByText("Codex")).not.toBeInTheDocument();
  });

  it("prevents users without settings permission from removing chips", async () => {
    vi.mocked(useHasPermissions).mockReturnValue({
      data: false,
      isPending: false,
    } as ReturnType<typeof useHasPermissions>);
    renderFlow();
    await ready();
    for (const button of screen.getAllByRole("button", {
      name: /^Remove /,
    }))
      expect(button).toBeDisabled();
    expect(
      screen.getByRole("button", { name: "Add Agent Runtime" }),
    ).toBeDisabled();
    expect(writes).toEqual([]);
  });
});
