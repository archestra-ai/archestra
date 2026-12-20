import { archestraApiClient, archestraApiSdk } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DreamerSettings } from "@/app/dreamer/_parts/dreamer.query";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { usePathname, useRouter } from "@/lib/navigation";
import { useOrganization } from "@/lib/organization.query";
import NextDreamerSettingsPage from "./page";

vi.mock("sonner");
vi.mock("@/lib/navigation");
vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/organization.query");

let put: ReturnType<typeof vi.spyOn>;
let post: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.mocked(usePathname).mockReturnValue("/next/dreamer/settings");
  vi.mocked(useRouter).mockReturnValue({ push: vi.fn() } as never);
  vi.mocked(useOrganization).mockReturnValue({
    data: { embeddingChatApiKeyId: null, embeddingModel: null },
  } as never);
  vi.mocked(useHasPermissions).mockReturnValue({ data: false } as never);
  vi.spyOn(archestraApiClient, "get").mockImplementation((async ({
    url,
  }: {
    url: string;
  }) => {
    if (!(url in RESPONSES)) throw new Error(`Unexpected GET ${url}`);
    return { data: RESPONSES[url], error: undefined };
  }) as never);
  put = vi.spyOn(archestraApiClient, "put").mockImplementation((async ({
    body,
  }: {
    body: object;
  }) => ({
    data: { ...SETTINGS, ...body },
    error: undefined,
  })) as never);
  put.mockClear();
  post = vi.spyOn(archestraApiClient, "post").mockImplementation((async () => ({
    data: { success: true },
    error: undefined,
  })) as never);
  post.mockClear();
});

afterEach(cleanup);

describe("Nocturne settings", () => {
  it("saves the settings as loaded, with the fields changed", async () => {
    renderPage();
    fireEvent.change(
      await screen.findByLabelText(/Prompts a session needs for a record/),
      { target: { value: "7" } },
    );
    expect(await screen.findByText("1 unsaved change")).toBeVisible();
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
            grouperLlmApiKeyId: null,
            grouperModelId: null,
            minerBatch: false,
            thresholds: { ...THRESHOLDS, minPrompts: 7 },
          },
        }),
      ),
    );
  });

  it("lists each stage with its key and model", async () => {
    renderPage();
    for (const stage of ["Miner", "Grouper", "Curator"]) {
      expect(
        await screen.findByRole("combobox", { name: `${stage} model` }),
      ).toBeInTheDocument();
    }
    // Nothing changed: no save bar.
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
  });

  it("says why a threshold outside its limits can't be saved", async () => {
    renderPage();
    fireEvent.change(
      await screen.findByLabelText(/Prompts a session needs for a record/),
      { target: { value: "1001" } },
    );
    expect(
      await screen.findByText("Enter a whole number from 0 to 1000."),
    ).toBeVisible();
    expect(screen.getByText("Fix the thresholds to save.")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(put).not.toHaveBeenCalled();
  });

  it("shows Not set for the embedding model", async () => {
    renderPage();
    expect(await screen.findByText("Not set")).toBeVisible();
  });

  describe("for an admin", () => {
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
      renderPage();
      fireEvent.change(await screen.findByLabelText(/Repositories/), {
        target: { value: "github.com/acme/app\n" },
      });
      fireEvent.change(
        screen.getByLabelText(/Prompts a session needs for a record/),
        { target: { value: "7" } },
      );
      fireEvent.click(screen.getByRole("button", { name: "Save" }));

      await waitFor(() =>
        expect(savedUrls()).toEqual(["/api/dreamer/settings", ACCESS_URL]),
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
      renderPage();
      fireEvent.change(await screen.findByLabelText(/Repositories/), {
        target: { value: "github.com/acme/app" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      await waitFor(() => expect(savedUrls()).toEqual([ACCESS_URL]));
    });

    it("deletes all runs data only once the phrase is typed", async () => {
      const user = userEvent.setup();
      renderPage();
      await user.click(await screen.findByRole("button", { name: "Delete" }));
      await user.click(
        screen.getByRole("checkbox", { name: "Delete records too" }),
      );
      const confirm = screen.getByRole("button", {
        name: "Delete all runs data",
      });
      await user.type(screen.getByLabelText(/to confirm/), "I am an engineer");
      await user.click(confirm);
      expect(
        screen.getByText('Type "I am AI Engineer" to delete.'),
      ).toBeVisible();
      expect(post).not.toHaveBeenCalled();

      await user.clear(screen.getByLabelText(/to confirm/));
      await user.type(screen.getByLabelText(/to confirm/), "I am AI Engineer");
      await user.click(confirm);
      await waitFor(() =>
        expect(post).toHaveBeenCalledWith({
          url: "/api/dreamer/clean",
          body: { records: true },
        }),
      );
    });
  });
});

// === helpers ===

function renderPage() {
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <NextDreamerSettingsPage />
    </QueryClientProvider>,
  );
}

const MINER_KEY_ID = "6f1c2a4e-1b2d-4c3e-8f4a-5b6c7d8e9f01";
const MINER_MODEL_ID = "0a9b8c7d-6e5f-4a3b-9c2d-1e0f2a3b4c5d";
const GITHUB_APP_ID = "9d8c7b6a-5f4e-4d3c-8b2a-1f0e9d8c7b6a";
const ACCESS_URL = "/api/dreamer/settings/repo-access";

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
  grouperLlmApiKeyId: null,
  grouperModelId: null,
  minerBatch: false,
  thresholds: THRESHOLDS,
  defaultThresholds: THRESHOLDS,
  updatedAt: null,
};

const RESPONSES: Record<string, unknown> = {
  "/api/dreamer/settings": SETTINGS,
  "/api/llm-provider-api-keys/available": [
    { id: MINER_KEY_ID, name: "Shared key", provider: "openai", scope: "org" },
  ],
  "/api/llm-models/available": [],
  [ACCESS_URL]: { githubAppConfigId: null, repoAllowlist: [] },
};
