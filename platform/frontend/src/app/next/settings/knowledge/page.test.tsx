// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise

import { archestraApiClient } from "@archestra/shared";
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
import { usePathname } from "@/lib/navigation";
import { makeOrganization } from "@/mocks/data/organization";
import NextKnowledgeSettingsPage from "./page";

vi.mock("@/lib/navigation");
vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/config/config.query");
vi.mock("sonner");
vi.mock("@/components/site-announcement-slot", () => ({
  SiteAnnouncementSlot: () => null,
}));
vi.mock("@/components/small-team-tier-banner", () => ({
  SmallTeamTierBanner: () => null,
}));
vi.mock("@/lib/integration-overrides", () => ({
  useModelProviderCatalog: () => ({
    enterprisePlanName: "Enterprise",
    label: (provider: string) => provider,
  }),
}));

// The key and model lists: their data, not their requests, matter here.
const KEYS = [
  { id: "key-openai", name: "OpenAI org", provider: "openai", scope: "org" },
  { id: "key-cohere", name: "Cohere org", provider: "cohere", scope: "org" },
];
vi.mock("@/lib/llm-provider-api-keys.query", () => ({
  useAvailableLlmProviderApiKeys: () => ({
    data: KEYS,
    isPending: false,
    isLoadingError: false,
  }),
  useCreateLlmProviderApiKey: () => ({
    mutateAsync: vi.fn(),
    isPending: false,
  }),
}));
vi.mock("@/lib/llm-models.query", () => ({
  useLlmModels: () => ({
    data: [
      { id: "rerank-v3", provider: "cohere", displayName: "rerank-v3" },
      { id: "gpt-4o", provider: "openai", displayName: "GPT-4o" },
    ],
    isPending: false,
  }),
  useEmbeddingModels: () => ({
    data: [
      {
        id: "text-embedding-3-small",
        provider: "openai",
        displayName: "text-embedding-3-small",
        embeddingDimensions: 1536,
      },
    ],
    isPending: false,
  }),
  useModelsWithApiKeys: () => ({
    data: [
      {
        id: "text-embedding-3-small",
        modelId: "text-embedding-3-small",
        provider: "openai",
        embeddingDimensions: 1536,
        inputModalities: ["text", "image"],
        embeddingClientImageCapable: true,
        apiKeys: [{ id: "key-openai", provider: "openai" }],
      },
    ],
    isPending: false,
    isLoadingError: false,
    refetch: vi.fn(),
  }),
}));

const API = "http://localhost:9000";
const server = setupServer();
let organization = makeOrganization();
let knowledgePatches: Record<string, unknown>[];
let integrationPatches: Record<string, unknown>[];
let drops: number;
let embeddingTests: Record<string, unknown>[];
let knowledgeFailure: { status: number; body: Record<string, unknown> } | null;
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
    embeddingChatApiKeyId: null,
    embeddingModel: null,
    rerankerChatApiKeyId: null,
    rerankerModel: null,
    ocrChatApiKeyId: null,
    ocrModel: null,
    kbBm25K1: null,
    kbBm25B: null,
    kbContextualRetrievalMode: null,
    knowledgeConnectorOverrides: null,
  });
  knowledgePatches = [];
  integrationPatches = [];
  drops = 0;
  embeddingTests = [];
  knowledgeFailure = null;
  canEdit = true;
  vi.mocked(usePathname).mockReturnValue("/next/settings/knowledge");
  vi.mocked(useSession).mockReturnValue({
    data: { user: { id: "user-1" } },
  } as unknown as ReturnType<typeof useSession>);
  vi.mocked(useHasPermissions).mockImplementation(
    () =>
      ({ data: canEdit, isPending: false }) as ReturnType<
        typeof useHasPermissions
      >,
  );
  server.use(
    http.get(`${API}/api/organization`, () => HttpResponse.json(organization)),
    http.get(
      `${API}/api/organization/knowledge-settings/keyword-ranking-status`,
      () =>
        HttpResponse.json({
          status: "ready",
          refreshing: false,
          lastRefreshFailed: false,
          lastRefreshedAt: new Date().toISOString(),
          nextRefreshAt: null,
        }),
    ),
    http.patch(
      `${API}/api/organization/knowledge-settings`,
      async ({ request }) => {
        knowledgePatches.push(
          (await request.json()) as Record<string, unknown>,
        );
        if (knowledgeFailure)
          return HttpResponse.json(knowledgeFailure.body, {
            status: knowledgeFailure.status,
          });
        organization = { ...organization, ...knowledgePatches.at(-1) };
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
    http.post(
      `${API}/api/organization/knowledge-settings/drop-embedding`,
      () => {
        drops += 1;
        organization = {
          ...organization,
          embeddingChatApiKeyId: null,
          embeddingModel: null,
        };
        return HttpResponse.json(organization);
      },
    ),
    http.post(
      `${API}/api/organization/knowledge-settings/test-embedding`,
      async ({ request }) => {
        embeddingTests.push((await request.json()) as Record<string, unknown>);
        return HttpResponse.json({ success: true });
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
      <NextKnowledgeSettingsPage />
    </QueryClientProvider>,
  );
}

const section = (name: string) => screen.getByRole("region", { name });

describe("Settings → Knowledge", () => {
  it("saves an edited factor alone, with the untouched one as the default", async () => {
    const user = userEvent.setup();
    renderPage();
    const keyword = await screen.findByRole("region", {
      name: "Keyword ranking",
    });
    expect(
      within(keyword).getByText(
        "Term saturation 1.2, length normalization 0.75",
      ),
    ).toBeVisible();
    await user.click(within(keyword).getByRole("button", { name: "Edit" }));
    const k1 = within(keyword).getByRole("spinbutton", {
      name: "Term saturation",
    });
    await user.clear(k1);
    await user.type(k1, "1.5");

    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(knowledgePatches).toEqual([{ kbBm25K1: 1.5, kbBm25B: null }]),
    );
    expect(integrationPatches).toEqual([]);
  });

  it("holds the save while a factor is out of range, and says why", async () => {
    const user = userEvent.setup();
    renderPage();
    const keyword = await screen.findByRole("region", {
      name: "Keyword ranking",
    });
    await user.click(within(keyword).getByRole("button", { name: "Edit" }));
    const b = within(keyword).getByRole("spinbutton", {
      name: "Length normalization",
    });
    await user.clear(b);
    await user.type(b, "5");
    expect(
      within(keyword).getByText(/Enter a value from 0 to 1/),
    ).toBeVisible();
    expect(
      screen.getByText("Fix the keyword ranking values to save."),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    expect(knowledgePatches).toEqual([]);
  });

  it("shows a saved embedding as locked, tests it, and drops the index after confirming", async () => {
    organization = {
      ...organization,
      embeddingChatApiKeyId: "key-openai",
      embeddingModel: "text-embedding-3-small",
    };
    const user = userEvent.setup();
    renderPage();
    const embedding = await screen.findByRole("region", {
      name: "Embedding model",
    });
    expect(within(embedding).getByText(/Locked/)).toBeVisible();
    expect(within(embedding).getByText("OpenAI org")).toBeVisible();
    expect(
      within(embedding).queryByRole("combobox", { name: "Embedding key" }),
    ).toBeNull();

    await user.click(
      within(embedding).getByRole("button", { name: "Test connection" }),
    );
    await waitFor(() =>
      expect(embeddingTests).toEqual([
        {
          embeddingChatApiKeyId: "key-openai",
          embeddingModel: "text-embedding-3-small",
        },
      ]),
    );
    expect(await within(embedding).findByText("Connected")).toBeVisible();

    await user.click(
      within(embedding).getByRole("button", { name: "Drop index" }),
    );
    const dialog = await screen.findByRole("dialog");
    expect(drops).toBe(0);
    await user.click(
      within(dialog).getByRole("button", { name: "Drop index" }),
    );
    await waitFor(() => expect(drops).toBe(1));
    expect(
      await within(section("Embedding model")).findByRole("combobox", {
        name: "Embedding key",
      }),
    ).toBeVisible();
  });

  it("clears reranking back to one line and saves only that section", async () => {
    organization = {
      ...organization,
      rerankerChatApiKeyId: "key-cohere",
      rerankerModel: "rerank-v3",
    };
    const user = userEvent.setup();
    renderPage();
    const reranking = await screen.findByRole("region", { name: "Reranking" });
    await user.click(
      within(reranking).getByRole("button", { name: "Clear reranking" }),
    );
    expect(
      within(section("Reranking")).getByRole("button", {
        name: "Set up reranking",
      }),
    ).toBeVisible();

    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(knowledgePatches).toEqual([
        {
          rerankerChatApiKeyId: null,
          rerankerModel: null,
          kbBm25K1: null,
          kbBm25B: null,
        },
      ]),
    );
  });

  it("shows a failed reranker check on its section and keeps the edit", async () => {
    organization = {
      ...organization,
      rerankerChatApiKeyId: "key-cohere",
      rerankerModel: "rerank-v3",
      ocrChatApiKeyId: "key-openai",
      ocrModel: "gpt-4o",
    };
    knowledgeFailure = {
      status: 400,
      body: {
        error: {
          message: "The reranker key was refused.",
          type: "api_validation_error",
          internal_code: "reranker_validation_failed",
        },
      },
    };
    const user = userEvent.setup();
    renderPage();
    const ocr = await screen.findByRole("region", { name: "Document OCR" });
    await user.click(within(ocr).getByRole("button", { name: "Clear OCR" }));
    await user.click(screen.getByRole("button", { name: "Save" }));

    const reranking = section("Reranking");
    expect(
      await within(reranking).findByText("The reranker key was refused."),
    ).toBeVisible();
    expect(within(reranking).getByText("Couldn't connect")).toBeVisible();
    expect(screen.getByRole("button", { name: "Save" })).toBeVisible();
  });

  it("saves the offered connector types on their own", async () => {
    const user = userEvent.setup();
    renderPage();
    const connectors = await screen.findByRole("region", {
      name: "Available connectors",
    });
    await user.click(
      within(connectors).getByRole("switch", { name: "Offer GitHub" }),
    );
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(integrationPatches).toHaveLength(1));
    expect(
      (
        integrationPatches[0].knowledgeConnectorOverrides as Record<
          string,
          { hidden?: boolean }
        >
      ).github,
    ).toEqual({ hidden: true });
    expect(knowledgePatches).toEqual([]);
  });

  it("is read-only without permission to change organization settings", async () => {
    canEdit = false;
    renderPage();
    expect(
      await screen.findByText("Your role can't change organization settings."),
    ).toBeVisible();
    await screen.findByRole("region", { name: "Available connectors" });
    expect(
      within(section("Available connectors")).getByRole("switch", {
        name: "Offer GitHub",
      }),
    ).toBeDisabled();
    expect(
      within(section("Reranking")).queryByRole("button", {
        name: "Set up reranking",
      }),
    ).toBeNull();
    expect(
      within(section("Keyword ranking")).queryByRole("button", {
        name: "Edit",
      }),
    ).toBeNull();
  });
});
