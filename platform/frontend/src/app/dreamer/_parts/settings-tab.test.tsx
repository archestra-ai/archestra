import { archestraApiClient } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useHasPermissions } from "@/lib/auth/auth.query";
import type { DreamerSettings } from "./dreamer.query";
import { SettingsTab } from "./settings-tab";

vi.mock("sonner");
vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/organization.query");

const SETTINGS: DreamerSettings = {
  minerLlmApiKeyId: "key-miner",
  minerModelId: "model-miner",
  runLlmApiKeyId: null,
  runModelId: null,
  grouperModelId: null,
  minerBatch: false,
  thresholds: {
    minPrompts: 3,
    minMinutes: 5,
    insightSessions: 2,
    teamPeople: 3,
  },
  defaultThresholds: {
    minPrompts: 3,
    minMinutes: 5,
    insightSessions: 2,
    teamPeople: 3,
  },
  updatedAt: null,
};

/** The server: the dreamer settings, and no LLM keys or models. */
const GET_RESPONSES: Record<string, unknown> = {
  "/api/dreamer/settings": SETTINGS,
  "/api/llm-provider-api-keys/available": [],
  "/api/llm-models/available": [],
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

  beforeEach(() => {
    vi.mocked(useHasPermissions).mockReturnValue({ data: false } as never);
    vi.spyOn(archestraApiClient, "get").mockImplementation((async ({
      url,
    }: {
      url: string;
    }) => {
      if (!(url in GET_RESPONSES)) throw new Error(`Unexpected GET ${url}`);
      return { data: GET_RESPONSES[url], error: undefined };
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
    fireEvent.click(screen.getByLabelText("Batch the Miner"));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(put).toHaveBeenCalledWith(
        expect.objectContaining({
          url: "/api/dreamer/settings",
          body: {
            minerLlmApiKeyId: "key-miner",
            minerModelId: "model-miner",
            runLlmApiKeyId: null,
            runModelId: null,
            grouperModelId: null,
            minerBatch: true,
            thresholds: {
              minPrompts: 7,
              minMinutes: 5,
              insightSessions: 2,
              teamPeople: 3,
            },
          },
        }),
      ),
    );
  });

  it("does not save a threshold below its minimum or left empty", async () => {
    renderTab();
    const teamPeople = await screen.findByLabelText(
      "People a team change needs",
    );
    const save = screen.getByRole("button", { name: "Save" });

    fireEvent.change(teamPeople, { target: { value: "1" } });
    expect(save).toBeDisabled();

    fireEvent.change(teamPeople, { target: { value: "" } });
    expect(save).toBeDisabled();

    fireEvent.change(teamPeople, { target: { value: "2" } });
    expect(save).toBeEnabled();
  });
});
