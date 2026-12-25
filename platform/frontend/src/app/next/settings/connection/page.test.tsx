import { defaultRuntimeHandoffInstructions } from "@archestra/shared";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useAgentOptionsByIds } from "@/lib/agent-options.query";
import { useHasPermissions, useSession } from "@/lib/auth/auth.query";
import { useFeature } from "@/lib/config/config.query";
import { useLlmProviderApiKeys } from "@/lib/llm-provider-api-keys.query";
import {
  useAppearanceSettings,
  useOrganization,
  useUpdateConnectionSettings,
} from "@/lib/organization.query";
import NextConnectionSettingsPage from "./page";

vi.mock("@/lib/navigation");
vi.mock("@/lib/agent.query");
vi.mock("@/lib/agent-options.query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/agent-options.query")>()),
  useAgentOptionsByIds: vi.fn(),
}));
vi.mock("@/lib/config/config.query");
vi.mock("@/lib/llm-provider-api-keys.query");
vi.mock("@/lib/organization.query");
vi.mock("@/lib/integration-overrides", () => ({
  useModelProviderCatalog: () => ({
    label: (provider: string) => provider,
    visibleIds: [],
  }),
}));
vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/llm-models.query", () => ({
  useLlmModelIdsByKey: () => ({ data: [], isPending: false }),
}));
vi.mock("@/components/site-announcement-slot", () => ({
  SiteAnnouncementSlot: () => null,
}));
// The gateway picker searches the server; it has its own behaviour.
vi.mock("@/components/kit-agent-select", () => ({
  KitAgentSelect: ({ "aria-label": label }: { "aria-label": string }) => (
    <div aria-label={label} />
  ),
}));

Element.prototype.scrollIntoView = vi.fn();

const mutate = vi.fn();
const APP_NAME = "Acme";

function organization(extra: Record<string, unknown> = {}) {
  vi.mocked(useOrganization).mockReturnValue({
    data: {
      connectionDefaultMcpGatewayId: null,
      connectionDefaultClientId: null,
      connectionShownClientIds: null,
      connectionBaseUrls: null,
      connectionClientProviderKeys: null,
      connectionSkillsEnabled: true,
      connectionLlmProxyEnabled: true,
      connectionPluginsEnabled: true,
      ...extra,
    },
  } as ReturnType<typeof useOrganization>);
}

beforeEach(() => {
  vi.clearAllMocks();
  organization();
  vi.mocked(useFeature).mockReturnValue(undefined as never);
  vi.mocked(useHasPermissions).mockReturnValue({
    data: true,
    isPending: false,
  } as ReturnType<typeof useHasPermissions>);
  vi.mocked(useAppearanceSettings).mockReturnValue({
    data: { appName: APP_NAME },
  } as unknown as ReturnType<typeof useAppearanceSettings>);
  vi.mocked(useSession).mockReturnValue({
    data: { user: { id: "admin" } },
  } as ReturnType<typeof useSession>);
  vi.mocked(useAgentOptionsByIds).mockReturnValue({
    data: [],
  } as unknown as ReturnType<typeof useAgentOptionsByIds>);
  vi.mocked(useLlmProviderApiKeys).mockReturnValue({
    data: [],
  } as unknown as ReturnType<typeof useLlmProviderApiKeys>);
  vi.mocked(useUpdateConnectionSettings).mockReturnValue({
    mutate,
    isPending: false,
  } as unknown as ReturnType<typeof useUpdateConnectionSettings>);
});

describe("NextConnectionSettingsPage", () => {
  it("hides the Connect page, discards, then saves", async () => {
    const user = userEvent.setup();
    render(<NextConnectionSettingsPage />);
    const toggle = () =>
      screen.getByRole("switch", { name: "Hide Connect page" });
    expect(toggle()).not.toBeChecked();
    await user.click(toggle());
    await user.click(screen.getByRole("button", { name: "Discard" }));
    expect(toggle()).not.toBeChecked();
    await user.click(toggle());
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(mutate.mock.lastCall?.[0].connectionPageHidden).toBe(true);
  });

  it("reorders the agents with the handle and saves the order", async () => {
    const user = userEvent.setup();
    render(<NextConnectionSettingsPage />);
    const [first, second] = agentOrder();
    within(agentList())
      .getAllByRole("button", { name: /^Reorder / })[1]
      .focus();
    await user.keyboard("{ArrowUp}");
    expect(agentOrder().slice(0, 2)).toEqual([second, first]);
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(mutate.mock.lastCall?.[0].connectionClientOrder.slice(0, 2)).toEqual(
      ["cursor", "claude-code"],
    );
  });

  it("has no keys to open for an agent that takes none", async () => {
    const user = userEvent.setup();
    render(<NextConnectionSettingsPage />);
    expect(within(agentList()).getByText("No keys needed")).toBeVisible();
    await user.click(within(agentList()).getByText("Antigravity"));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("removes an agent and adds it back at the end", async () => {
    const user = userEvent.setup();
    render(<NextConnectionSettingsPage />);
    await user.click(
      screen.getByRole("button", { name: "Remove Codex CLI from Connect" }),
    );
    expect(agentOrder()).not.toContain("Codex CLI");
    await user.click(screen.getByRole("button", { name: "Add agent" }));
    await user.click(screen.getByRole("menuitem", { name: /Codex CLI/ }));
    expect(agentOrder().at(-1)).toBe("Codex CLI");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(mutate.mock.lastCall?.[0].connectionClientOrder.at(-1)).toBe(
      "codex",
    );
  });

  it("turns instructions off keeping the text, and refuses empty ones", async () => {
    const user = userEvent.setup();
    render(<NextConnectionSettingsPage />);
    const editor = () =>
      screen.getByRole("textbox", {
        name: "Instructions for connected agents",
      });
    const toggle = screen.getByRole("switch", {
      name: "Add to every connected agent's system prompt",
    });
    expect(editor()).toHaveValue(defaultRuntimeHandoffInstructions(APP_NAME));
    await user.clear(editor());
    await user.type(editor(), "Offer overnight work.");
    await user.click(toggle);
    expect(
      screen.queryByRole("textbox", {
        name: "Instructions for connected agents",
      }),
    ).toBeNull();
    await user.click(toggle);
    expect(editor()).toHaveValue("Offer overnight work.");
    await user.clear(editor());
    expect(
      screen.getByText("Enter instructions, or turn them off."),
    ).toBeVisible();
    await user.click(toggle);
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(mutate).toHaveBeenLastCalledWith(
      expect.objectContaining({
        connectionRuntimeHandoffEnabled: false,
        connectionRuntimeHandoffInstructions: null,
      }),
    );
  });

  it("saves only the feature that changed", async () => {
    const user = userEvent.setup();
    render(<NextConnectionSettingsPage />);
    await user.click(screen.getByRole("switch", { name: "Skills" }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(mutate).toHaveBeenCalledWith(
      expect.objectContaining({ connectionSkillsEnabled: false }),
    );
    expect(mutate).toHaveBeenCalledWith(
      expect.not.objectContaining({
        connectionLlmProxyEnabled: expect.anything(),
        connectionPluginsEnabled: expect.anything(),
      }),
    );
  });

  it("offers plugins even while the deployment flag is off", () => {
    vi.mocked(useFeature).mockReturnValue(false as never);
    render(<NextConnectionSettingsPage />);
    expect(screen.getByRole("switch", { name: "Plugins" })).toBeVisible();
  });
});

function agentList() {
  return screen.getByRole("region", { name: "Agents users can connect" });
}

function agentOrder() {
  return within(agentList())
    .getAllByRole("button", { name: /^Reorder / })
    .map((handle) =>
      handle
        .getAttribute("aria-label")
        ?.replace(/^Reorder (.+?)(, position \d+)?$/, "$1"),
    );
}
