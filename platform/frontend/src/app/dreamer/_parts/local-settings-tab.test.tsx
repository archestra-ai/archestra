import { archestraApiClient } from "@archestra/shared";
import type { DreamerLocalSettings } from "@archestra/shared/dreamer";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { LocalModeProvider } from "@/lib/local-mode.context";
import { SettingsTab } from "./settings-tab";

const SETTINGS: DreamerLocalSettings = {
  minerModel: "example/miner",
  grouperModel: null,
  curatorModel: "example/curator",
  repos: ["/home/you/code/widgets"],
  windowDays: 30,
  sessionsDir: null,
  thresholds: { minPrompts: 3, minMinutes: 5, insightSessions: 2 },
  hasKey: true,
};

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
    vi.spyOn(archestraApiClient, "get").mockImplementation((async ({
      url,
    }: {
      url: string;
    }) => {
      gets.push(url);
      if (url !== "/api/dreamer/settings") {
        throw new Error(`Unexpected GET ${url}`);
      }
      return { data: SETTINGS, error: undefined };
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

  it("reads only its own settings: no organization, LLM key, model or GitHub", async () => {
    renderTab();
    await screen.findByLabelText("OpenRouter key");
    expect(gets).toEqual(["/api/dreamer/settings"]);
  });

  it("shows that a key is saved, never the key", async () => {
    renderTab();
    const key = await screen.findByLabelText("OpenRouter key");
    expect(key).toHaveValue("");
    expect(key).toHaveAttribute("type", "password");
    expect(screen.getByText("A key is saved.")).toBeInTheDocument();
  });

  it("keeps the saved key when the key field is left empty", async () => {
    renderTab();
    fireEvent.change(await screen.findByLabelText("Grouper model"), {
      target: { value: " example/grouper " },
    });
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
    fireEvent.change(key, { target: { value: "new-key" } });
    fireEvent.change(screen.getByLabelText("Repository folders"), {
      target: { value: "/a\n\n  /b  \n" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(put).toHaveBeenCalledTimes(1));
    expect(put.mock.calls[0][0]).toMatchObject({
      url: "/api/dreamer/settings",
      body: { key: "new-key", repos: ["/a", "/b"] },
    });
    await waitFor(() => expect(key).toHaveValue(""));
  });

  it("cannot save a session window under one day", async () => {
    renderTab();
    fireEvent.change(
      await screen.findByLabelText("Days of sessions a run reads"),
      {
        target: { value: "0" },
      },
    );
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  });
});
