import { archestraApiClient } from "@archestra/shared";
import type { NocturneLocalSettings } from "@archestra/shared/nocturne";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { LocalModeProvider } from "@/lib/local-mode.context";
import { SettingsTab } from "./settings-tab";

const SETTINGS: NocturneLocalSettings = {
  minerModel: "example/miner",
  grouperModel: null,
  curatorModel: "example/curator",
  repos: ["/home/you/code/widgets"],
  windowDays: 30,
  sessionsDir: null,
  thresholds: { minPrompts: 3, minMinutes: 5, insightSessions: 2 },
  defaultThresholds: { minPrompts: 2, minMinutes: 1, insightSessions: 2 },
  defaultWindowDays: 90,
  decisions: null,
  personalInstructions: null,
  hasKey: true,
  hasDecisionKey: false,
};

const MODELS = [
  { id: "example/curator", name: "Curator" },
  { id: "example/grouper", name: "Grouper" },
  { id: "example/miner", name: "Miner" },
];

let settings: NocturneLocalSettings = SETTINGS;

function renderTab() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <LocalModeProvider>
        <SettingsTab />
      </LocalModeProvider>
    </QueryClientProvider>,
  );
}

describe("SettingsTab in the local app", () => {
  let gets: string[];
  let put: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.restoreAllMocks();
    gets = [];
    settings = SETTINGS;
    vi.spyOn(archestraApiClient, "get").mockImplementation((async ({
      url,
    }: {
      url: string;
    }) => {
      gets.push(url);
      if (url === "/api/nocturne/models") {
        return { data: MODELS, error: undefined };
      }
      if (url !== "/api/nocturne/settings") {
        throw new Error(`Unexpected GET ${url}`);
      }
      return { data: settings, error: undefined };
    }) as never);
    put = vi.spyOn(archestraApiClient, "put").mockImplementation((async ({
      body,
    }: {
      body: object;
    }) => ({
      data: { ...SETTINGS, ...body, key: undefined, hasKey: true },
      error: undefined,
    })) as never);
  });

  it("reads only its own settings, and OpenRouter's models once a model select opens", async () => {
    renderTab();
    await screen.findByLabelText("OpenRouter key");
    expect(gets).toEqual(["/api/nocturne/settings"]);
    fireEvent.click(screen.getByRole("combobox", { name: "Miner model" }));
    await waitFor(() =>
      expect(gets).toEqual(["/api/nocturne/settings", "/api/nocturne/models"]),
    );
  });

  it("shows that a key is saved, never the key, until Replace", async () => {
    renderTab();
    const key = await screen.findByLabelText("OpenRouter key");
    expect(key).toHaveValue("");
    expect(key).toHaveAttribute("type", "password");
    expect(key).toHaveAttribute("readonly");
    expect(
      screen.getByText("Saved on this computer only."),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Replace" }));
    expect(key).not.toHaveAttribute("readonly");
  });

  it("keeps the saved key when no new one is pasted", async () => {
    renderTab();
    fireEvent.click(
      await screen.findByRole("combobox", { name: "Grouper model" }),
    );
    fireEvent.click(
      await screen.findByRole("option", { name: /example\/grouper/ }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(put).toHaveBeenCalledTimes(1));
    const { body } = put.mock.calls[0][0] as { body: Record<string, unknown> };
    expect(body).not.toHaveProperty("key");
    expect(body).toMatchObject({
      minerModel: "example/miner",
      grouperModel: "example/grouper",
      curatorModel: "example/curator",
      repos: ["/home/you/code/widgets"],
      windowDays: 30,
      sessionsDir: null,
    });
  });

  it("sends a new key once and empties the field after saving", async () => {
    renderTab();
    const key = await screen.findByLabelText("OpenRouter key");
    fireEvent.click(screen.getByRole("button", { name: "Replace" }));
    fireEvent.change(key, { target: { value: "new-key" } });
    fireEvent.click(
      screen.getByRole("button", { name: "Remove /home/you/code/widgets" }),
    );
    for (const path of ["/a", "", "  /b  "]) {
      fireEvent.click(screen.getByRole("button", { name: "Add folder" }));
      const rows = screen.getAllByLabelText(/^Repository folder \d+$/);
      fireEvent.change(rows[rows.length - 1], { target: { value: path } });
    }
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(put).toHaveBeenCalledTimes(1));
    expect(put.mock.calls[0][0]).toMatchObject({
      url: "/api/nocturne/settings",
      body: { key: "new-key", repos: ["/a", "/b"] },
    });
    await waitFor(() => expect(key).toHaveValue(""));
  });

  it("asks for no key with a subscription, and saves models left empty", async () => {
    settings = {
      ...SETTINGS,
      modelSource: "claude_subscription",
      hasKey: false,
      minerModel: null,
      curatorModel: null,
    };
    renderTab();
    await screen.findByText(
      "Runs use your Claude subscription through Claude Code on this computer. No key is needed.",
    );
    expect(screen.queryByLabelText("OpenRouter key")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(put).toHaveBeenCalledTimes(1));
    const { body } = put.mock.calls[0][0] as { body: Record<string, unknown> };
    expect(body).not.toHaveProperty("key");
    expect(body).toMatchObject({
      minerModel: null,
      grouperModel: null,
      curatorModel: null,
    });
  });

  it("cannot save a session window under one day", async () => {
    renderTab();
    fireEvent.change(await screen.findByLabelText("Days of sessions to read"), {
      target: { value: "0" },
    });
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    expect(screen.getByText("Default: 90")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Reset" }));
    expect(screen.getByLabelText("Days of sessions to read")).toHaveValue(30);
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
  });
});
