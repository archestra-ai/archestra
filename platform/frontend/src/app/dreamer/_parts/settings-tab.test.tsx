import { archestraApiClient } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useOrganization } from "@/lib/organization.query";
import type { DreamerSettings } from "./dreamer.query";
import { SettingsTab } from "./settings-tab";

vi.mock("sonner");
vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/organization.query");

const MINER_KEY_ID = "6f1c2a4e-1b2d-4c3e-8f4a-5b6c7d8e9f01";
const MINER_MODEL_ID = "0a9b8c7d-6e5f-4a3b-9c2d-1e0f2a3b4c5d";

const EMBEDDING_KEY_ID = "3c2b1a0f-9e8d-4c7b-8a6f-5e4d3c2b1a09";

const THRESHOLDS = {
  minPrompts: 3,
  minMinutes: 5,
  insightSessions: 2,
  teamPeople: 3,
};

const SETTINGS: DreamerSettings = {
  minerLlmApiKeyId: MINER_KEY_ID,
  minerModelId: MINER_MODEL_ID,
  runLlmApiKeyId: null,
  runModelId: null,
  grouperModelId: null,
  minerBatch: false,
  thresholds: THRESHOLDS,
  defaultThresholds: THRESHOLDS,
  updatedAt: null,
};

/** The Miner's key, of the provider a test gives it. */
const minerKey = (provider: string) => ({
  id: MINER_KEY_ID,
  name: "Shared key",
  provider,
  scope: "org",
});

/** The server: the dreamer settings, the Miner's key, and no models. */
const GET_RESPONSES: Record<string, unknown> = {
  "/api/dreamer/settings": SETTINGS,
  "/api/llm-provider-api-keys/available": [
    minerKey("openrouter"),
    { id: EMBEDDING_KEY_ID, name: "Embedding key", provider: "openai" },
  ],
  "/api/llm-models/available": [],
  "/api/dreamer/settings/repo-access": {
    githubAppConfigId: null,
    repoAllowlist: [],
  },
};

function renderTab() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <SettingsTab />
    </QueryClientProvider>,
  );
}

describe("SettingsTab", () => {
  let put: ReturnType<typeof vi.spyOn>;

  let responses: Record<string, unknown>;

  beforeEach(() => {
    responses = { ...GET_RESPONSES };
    vi.mocked(useHasPermissions).mockReturnValue({ data: false } as never);
    vi.spyOn(archestraApiClient, "get").mockImplementation((async ({
      url,
    }: {
      url: string;
    }) => {
      if (!(url in responses)) throw new Error(`Unexpected GET ${url}`);
      return { data: responses[url], error: undefined };
    }) as never);
    put = vi.spyOn(archestraApiClient, "put").mockImplementation((async ({
      body,
    }: {
      body: object;
    }) => ({
      data: { ...SETTINGS, ...body },
      error: undefined,
    })) as never);
  });

  it("saves the settings as loaded, with the fields changed", async () => {
    renderTab();
    const minPrompts = await screen.findByLabelText(
      "Prompts a session needs for a record",
    );

    fireEvent.change(minPrompts, { target: { value: "7" } });
    fireEvent.click(screen.getByLabelText("Batch"));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(put).toHaveBeenCalledWith(
        expect.objectContaining({
          url: "/api/dreamer/settings",
          body: {
            minerLlmApiKeyId: MINER_KEY_ID,
            minerModelId: MINER_MODEL_ID,
            runLlmApiKeyId: null,
            runModelId: null,
            grouperModelId: null,
            minerBatch: true,
            thresholds: { ...THRESHOLDS, minPrompts: 7 },
          },
        }),
      ),
    );
  });

  it("lists each stage with its key and model", async () => {
    renderTab();
    await screen.findByLabelText("Miner model");

    for (const name of ["Stage", "Key", "Model"]) {
      expect(screen.getByRole("columnheader", { name })).toBeInTheDocument();
    }
    for (const label of ["Miner key", "Curator key", "Grouper model"]) {
      expect(screen.getByLabelText(label)).toBeInTheDocument();
    }
    // The Curator runs on the organization's default key: no model to pick.
    expect(screen.queryByLabelText("Curator model")).not.toBeInTheDocument();
  });

  it("does not batch the Miner on a key other than OpenRouter's", async () => {
    responses["/api/llm-provider-api-keys/available"] = [minerKey("anthropic")];
    renderTab();
    const batch = await screen.findByLabelText("Batch");
    await waitFor(() => expect(batch).toBeDisabled());
    expect(screen.queryByRole("note")).not.toBeInTheDocument();
  });

  it("notes the batch retention only while batching is on", async () => {
    renderTab();
    const batch = await screen.findByLabelText("Batch");
    // The Miner's key is loaded: the switch is enabled by its provider.
    await waitFor(() =>
      expect(screen.getByLabelText("Miner key")).toHaveTextContent(
        "Shared key",
      ),
    );
    expect(batch).toBeEnabled();
    expect(screen.queryByRole("note")).not.toBeInTheDocument();

    fireEvent.click(batch);
    expect(screen.getByRole("note")).toBeInTheDocument();
    fireEvent.click(batch);
    expect(screen.queryByRole("note")).not.toBeInTheDocument();
  });

  it("does not save a threshold outside its limits or left empty", async () => {
    renderTab();
    const minPrompts = await screen.findByLabelText(
      "Prompts a session needs for a record",
    );
    const save = screen.getByRole("button", { name: "Save" });

    for (const value of ["1001", ""]) {
      fireEvent.change(minPrompts, { target: { value } });
      expect(save).toBeDisabled();
    }
    fireEvent.change(minPrompts, { target: { value: "1000" } });
    expect(save).toBeEnabled();
  });

  it("shows the knowledge base's embedding model and key", async () => {
    vi.mocked(useOrganization).mockReturnValue({
      data: {
        embeddingChatApiKeyId: EMBEDDING_KEY_ID,
        embeddingModel: "text-embedding-3-small",
      },
    } as never);
    renderTab();

    const row = (await screen.findByText("Embeddings")).closest("tr");
    expect(row).toHaveTextContent("text-embedding-3-small");
    await waitFor(() => expect(row).toHaveTextContent("Embedding key"));
    expect(row).not.toHaveTextContent("Not set");
    // Without the settings permission there is nowhere to link to.
    expect(
      screen.queryByRole("link", { name: "Change in knowledge base settings" }),
    ).not.toBeInTheDocument();
  });

  it("shows Not set and links to the knowledge base settings", async () => {
    vi.mocked(useOrganization).mockReturnValue({
      data: { embeddingChatApiKeyId: null, embeddingModel: null },
    } as never);
    vi.mocked(useHasPermissions).mockImplementation(
      (permissions) =>
        ({
          data: permissions.organizationSettings?.includes("read") ?? false,
        }) as never,
    );
    renderTab();

    const row = (await screen.findByText("Embeddings")).closest("tr");
    expect(row).toHaveTextContent("Not set");
    expect(
      screen.getByRole("link", { name: "Change in knowledge base settings" }),
    ).toHaveAttribute("href", "/settings/knowledge");
  });

  it("keeps a deny-all repository list when an admin saves it untouched", async () => {
    vi.mocked(useHasPermissions).mockReturnValue({ data: true } as never);
    renderTab();
    await screen.findByLabelText("Repositories");

    fireEvent.click(screen.getAllByRole("button", { name: "Save" })[1]);

    await waitFor(() =>
      expect(put).toHaveBeenCalledWith(
        expect.objectContaining({
          url: "/api/dreamer/settings/repo-access",
          body: { githubAppConfigId: null, repoAllowlist: [] },
        }),
      ),
    );
  });
});
