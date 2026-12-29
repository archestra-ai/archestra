import { archestraApiClient, archestraApiSdk } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useOrganization } from "@/lib/organization.query";
import type { NocturneSettings } from "./nocturne.query";
import { SettingsTab } from "./settings-tab";

vi.mock("sonner");
vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/organization.query");

const MINER_KEY_ID = "6f1c2a4e-1b2d-4c3e-8f4a-5b6c7d8e9f01";
const MINER_MODEL_ID = "0a9b8c7d-6e5f-4a3b-9c2d-1e0f2a3b4c5d";

const EMBEDDING_KEY_ID = "3c2b1a0f-9e8d-4c7b-8a6f-5e4d3c2b1a09";

const GROUPER_MODEL_ID = "7e6d5c4b-3a2f-4e1d-9c0b-8a7f6e5d4c3b";

const GITHUB_APP_ID = "9d8c7b6a-5f4e-4d3c-8b2a-1f0e9d8c7b6a";

const THRESHOLDS = {
  minPrompts: 3,
  minMinutes: 5,
  insightSessions: 2,
  teamPeople: 3,
};

const SETTINGS: NocturneSettings = {
  minerLlmApiKeyId: MINER_KEY_ID,
  minerModelId: MINER_MODEL_ID,
  runLlmApiKeyId: null,
  runModelId: null,
  grouperLlmApiKeyId: null,
  grouperModelId: null,
  minerBatch: false,
  instructions: null,
  decision: null,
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

/** The server: the nocturne settings, the Miner's key, and no models. */
const GET_RESPONSES: Record<string, unknown> = {
  "/api/nocturne/settings": SETTINGS,
  "/api/llm-provider-api-keys/available": [
    minerKey("openrouter"),
    { id: EMBEDDING_KEY_ID, name: "Embedding key", provider: "openai" },
  ],
  "/api/llm-models/available": [],
  "/api/nocturne/settings/repo-access": {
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
    // Spying again on a spied method keeps its earlier calls.
    put.mockClear();
  });

  it("saves the settings as loaded, with the fields changed", async () => {
    renderTab();
    const minPrompts = await screen.findByLabelText(
      "Prompts a session needs for a record",
    );

    fireEvent.change(minPrompts, { target: { value: "7" } });
    fireEvent.click(await screen.findByLabelText("Batch Miner calls"));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(put).toHaveBeenCalledWith(
        expect.objectContaining({
          url: "/api/nocturne/settings",
          body: {
            minerLlmApiKeyId: MINER_KEY_ID,
            minerModelId: MINER_MODEL_ID,
            runLlmApiKeyId: null,
            runModelId: null,
            grouperLlmApiKeyId: null,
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

    expect(
      screen
        .getAllByLabelText(/ (key|model)$/)
        .map((el) => el.getAttribute("aria-label")),
    ).toEqual([
      "Miner key",
      "Miner model",
      "Grouper key",
      "Grouper model",
      "Curator key",
      "Curator model",
    ]);
    // The Curator runs on the organization's default key: no model to pick.
    expect(screen.getByLabelText("Curator model")).toBeDisabled();
  });

  it("saves a key and a model of the Grouper's own", async () => {
    responses["/api/llm-models/available"] = [
      {
        id: "grouper-model",
        dbId: GROUPER_MODEL_ID,
        displayName: "Grouper model one",
        provider: "openrouter",
      },
    ];
    renderTab();
    const key = await screen.findByLabelText("Grouper key");
    // The Curator has no key of its own, so both run on the default one.
    expect(key).toHaveTextContent("Organization default");

    fireEvent.click(key);
    fireEvent.click(await screen.findByRole("option", { name: /Shared key/ }));
    expect(key).toHaveTextContent("Shared key");
    const save = screen.getByRole("button", { name: "Save" });
    // A key of its own needs a model of its own.
    expect(save).toBeDisabled();

    const model = screen.getByLabelText("Grouper model");
    await waitFor(() => expect(model).toBeEnabled());
    fireEvent.click(model);
    fireEvent.click(await screen.findByText("Grouper model one"));
    fireEvent.click(save);

    await waitFor(() =>
      expect(put).toHaveBeenCalledWith(
        expect.objectContaining({
          body: expect.objectContaining({
            grouperLlmApiKeyId: MINER_KEY_ID,
            grouperModelId: GROUPER_MODEL_ID,
            runLlmApiKeyId: null,
          }),
        }),
      ),
    );
  });

  it("shows the Curator's key and model for a Grouper that runs on them, and keeps them when the Curator's change", async () => {
    responses["/api/llm-models/available"] = [
      {
        id: "curator-model",
        dbId: GROUPER_MODEL_ID,
        displayName: "Curator model one",
        provider: "openrouter",
      },
    ];
    responses["/api/nocturne/settings"] = {
      ...SETTINGS,
      runLlmApiKeyId: MINER_KEY_ID,
      runModelId: GROUPER_MODEL_ID,
    };
    renderTab();
    const model = await screen.findByLabelText("Grouper model");
    await waitFor(() => expect(model).toHaveTextContent("Curator model one"));
    expect(screen.getByLabelText("Grouper key")).toHaveTextContent(
      "Shared key",
    );

    fireEvent.click(screen.getByLabelText("Curator key"));
    fireEvent.click(
      await screen.findByRole("option", { name: /Organization default/ }),
    );
    expect(model).toHaveTextContent("Curator model one");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(put).toHaveBeenCalledWith(
        expect.objectContaining({
          body: expect.objectContaining({
            runLlmApiKeyId: null,
            runModelId: null,
            grouperLlmApiKeyId: MINER_KEY_ID,
            grouperModelId: GROUPER_MODEL_ID,
          }),
        }),
      ),
    );
  });

  it("offers Save and Cancel only once something changed", async () => {
    renderTab();
    const minPrompts = await screen.findByLabelText(
      "Prompts a session needs for a record",
    );
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();

    fireEvent.change(minPrompts, { target: { value: "7" } });
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(minPrompts).toHaveValue(THRESHOLDS.minPrompts);
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
  });

  it("offers batching only with an OpenRouter key", async () => {
    responses["/api/llm-provider-api-keys/available"] = [minerKey("anthropic")];
    renderTab();
    await waitFor(() =>
      expect(screen.getByLabelText("Miner key")).toHaveTextContent(
        "Shared key",
      ),
    );
    expect(screen.queryByLabelText("Batch Miner calls")).toBeNull();
  });

  it("lets batching be switched off on a key that cannot batch", async () => {
    responses["/api/llm-provider-api-keys/available"] = [minerKey("anthropic")];
    responses["/api/nocturne/settings"] = { ...SETTINGS, minerBatch: true };
    renderTab();
    const batch = await screen.findByLabelText("Batch Miner calls");
    expect(screen.getByText(/OpenRouter keeps batch inputs/)).toBeVisible();

    fireEvent.click(batch);
    expect(screen.queryByLabelText("Batch Miner calls")).toBeNull();
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
  });

  it("does not save a threshold outside its limits or left empty", async () => {
    renderTab();
    const minPrompts = await screen.findByLabelText(
      "Prompts a session needs for a record",
    );
    const save = () => screen.getByRole("button", { name: "Save" });

    for (const value of ["1001", ""]) {
      fireEvent.change(minPrompts, { target: { value } });
      expect(save()).toBeDisabled();
    }
    fireEvent.change(minPrompts, { target: { value: "1000" } });
    expect(save()).toBeEnabled();
  });

  it("shows the knowledge base's embedding model", async () => {
    vi.mocked(useOrganization).mockReturnValue({
      data: {
        embeddingChatApiKeyId: EMBEDDING_KEY_ID,
        embeddingModel: "text-embedding-3-small",
      },
    } as never);
    renderTab();

    expect(await screen.findByText("text-embedding-3-small")).toBeVisible();
    expect(screen.queryByText("Not set")).toBeNull();
    // Without the settings permission there is nowhere to link to.
    expect(
      screen.queryByRole("link", { name: "Change the embedding model" }),
    ).toBeNull();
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

    expect(await screen.findByText("Not set")).toBeVisible();
    expect(
      screen.getByRole("link", { name: "Change the embedding model" }),
    ).toHaveAttribute("href", "/settings/knowledge");
  });

  describe("for an admin", () => {
    const ACCESS_URL = "/api/nocturne/settings/repo-access";

    beforeEach(() => {
      vi.mocked(useHasPermissions).mockReturnValue({ data: true } as never);
      vi.spyOn(archestraApiSdk, "listGithubAppConfigs").mockResolvedValue({
        data: [{ id: GITHUB_APP_ID, name: "Reader app" }],
      } as never);
      vi.spyOn(archestraApiSdk, "listGithubPats").mockResolvedValue({
        data: [],
      } as never);
    });

    const savedUrls = () =>
      put.mock.calls.map((call: unknown[]) => (call[0] as { url: string }).url);

    it("saves the settings and the repository access with one button", async () => {
      renderTab();
      fireEvent.change(await screen.findByLabelText("Repositories"), {
        target: { value: "github.com/acme/app\n" },
      });
      fireEvent.change(
        screen.getByLabelText("Prompts a session needs for a record"),
        { target: { value: "7" } },
      );
      fireEvent.click(screen.getByRole("button", { name: "Save" }));

      await waitFor(() =>
        expect(savedUrls()).toEqual(["/api/nocturne/settings", ACCESS_URL]),
      );
      expect(put).toHaveBeenLastCalledWith(
        expect.objectContaining({
          body: {
            githubAppConfigId: null,
            repoAllowlist: ["github.com/acme/app"],
          },
        }),
      );
    });

    it("sends only the part that changed", async () => {
      renderTab();
      const repos = await screen.findByLabelText("Repositories");
      fireEvent.change(repos, { target: { value: "github.com/acme/app" } });
      fireEvent.click(screen.getByRole("button", { name: "Save" }));

      await waitFor(() => expect(savedUrls()).toEqual([ACCESS_URL]));
    });

    it("keeps a deny-all repository list when only the App changes", async () => {
      renderTab();
      fireEvent.click(await screen.findByLabelText("GitHub App or token"));
      fireEvent.click(await screen.findByText("Reader app"));
      fireEvent.click(screen.getByRole("button", { name: "Save" }));

      await waitFor(() =>
        expect(put).toHaveBeenCalledWith(
          expect.objectContaining({
            url: ACCESS_URL,
            body: { githubAppConfigId: GITHUB_APP_ID, repoAllowlist: [] },
          }),
        ),
      );
    });
  });
});
