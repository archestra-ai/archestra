import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useHasPermissions } from "@/lib/auth/auth.query";
import {
  useDefaultModelRuntimeDependents,
  useIsGlobalAdmin,
  useOrganization,
  useUpdateAgentSettings,
  useUpdateIntegrationSettings,
  useUpdateSecuritySettings,
} from "@/lib/organization.query";
import NextAgentSettingsPage from "./page";

vi.mock("@/lib/navigation");
vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/organization.query");
vi.mock("@/components/site-announcement-slot", () => ({
  SiteAnnouncementSlot: () => null,
}));
vi.mock("@/lib/hooks/use-app-name", () => ({ useAppName: () => "Spark" }));

let autoRouters: { id: string; label: string; description?: string }[] = [];
vi.mock("@/lib/hooks/use-organization-default-model", () => ({
  useOrganizationDefaultModel: () => ({ autoRouters }),
}));
vi.mock("@/lib/llm-provider-api-keys.query", () => ({
  useAvailableLlmProviderApiKeys: () => ({
    data: [
      { id: "key-1", name: "OpenAI org", provider: "openai", scope: "org" },
      { id: "key-2", name: "Gemini org", provider: "gemini", scope: "org" },
    ],
  }),
}));
vi.mock("@/lib/llm-models.query", () => ({
  useLlmModels: ({ apiKeyId }: { apiKeyId?: string }) => ({
    isPending: false,
    isPlaceholderData: false,
    data:
      apiKeyId === "key-1"
        ? [
            {
              id: "gpt-5",
              dbId: "gpt-5",
              provider: "openai",
              displayName: "GPT-5",
            },
          ]
        : [{ id: "gemini-pro", dbId: "gemini-pro", provider: "gemini" }],
  }),
}));
// The pickers have their own tests; here each is a plain control.
vi.mock("@/components/llm-provider-api-key-dropdown", () => ({
  LlmProviderApiKeyDropdown: ({
    availableKeys,
    selectedApiKeyId,
    onSelectKey,
    autoRouters,
  }: {
    availableKeys: { id: string; name: string }[];
    selectedApiKeyId: string | null;
    onSelectKey: (id: string) => void;
    autoRouters: { id: string; label: string; onSelect: () => void }[];
  }) => (
    <div>
      <span>Key: {selectedApiKeyId ?? "none"}</span>
      {availableKeys.map((key) => (
        <button key={key.id} type="button" onClick={() => onSelectKey(key.id)}>
          Use {key.name}
        </button>
      ))}
      {autoRouters.map((router) => (
        <button key={router.id} type="button" onClick={router.onSelect}>
          Use {router.label}
        </button>
      ))}
    </div>
  ),
}));
vi.mock("@/components/llm-model-select", () => ({
  LlmModelSearchableSelect: ({
    value,
    onValueChange,
    options,
  }: {
    value: string;
    onValueChange: (value: string) => void;
    options: { value: string; model: string }[];
  }) => (
    <select
      aria-label="Default model"
      value={value}
      onChange={(event) => onValueChange(event.target.value)}
    >
      <option value="">None</option>
      {options.map((option) => (
        <option key={option.value} value={option.value}>
          {option.model}
        </option>
      ))}
    </select>
  ),
}));
vi.mock("@/components/model-tier-pickers", () => ({
  ModelTierPickers: () => <p>Fast and smart models</p>,
}));
vi.mock("@/components/kit-agent-select", () => ({
  KitAgentSelect: ({
    value,
    onValueChange,
  }: {
    value: string;
    onValueChange: (value: string) => void;
  }) => (
    <div>
      <span>Agent: {value}</span>
      <button type="button" onClick={() => onValueChange("agent-9")}>
        Pick Sales agent
      </button>
    </div>
  ),
}));
vi.mock("@/app/settings/agents/_parts/default-model-blocked-badge", () => ({
  DefaultModelBlockedBadge: () => null,
}));

const updateAgent = vi.fn();
const updateSecurity = vi.fn();
const updateChannels = vi.fn();
let organization: Record<string, unknown>;

function setup({ canEdit = true, globalAdmin = true } = {}) {
  vi.mocked(useHasPermissions).mockReturnValue({
    data: canEdit,
    isPending: false,
  } as ReturnType<typeof useHasPermissions>);
  vi.mocked(useIsGlobalAdmin).mockReturnValue({
    isGlobalAdmin: globalAdmin,
    isLoading: false,
  });
  vi.mocked(useOrganization).mockReturnValue({
    data: organization,
  } as unknown as ReturnType<typeof useOrganization>);
  render(
    <QueryClientProvider client={new QueryClient()}>
      <NextAgentSettingsPage />
    </QueryClientProvider>,
  );
}

function mutation(mutateAsync: ReturnType<typeof vi.fn>) {
  return { mutateAsync, isPending: false } as never;
}

beforeEach(() => {
  vi.clearAllMocks();
  autoRouters = [];
  organization = {
    defaultModelId: "gpt-5",
    defaultLlmApiKeyId: "key-1",
    defaultAgentId: null,
    playwrightMcpEnabled: true,
    messagingChannelOverrides: null,
  };
  for (const fn of [updateAgent, updateSecurity, updateChannels]) {
    fn.mockResolvedValue({});
  }
  vi.mocked(useUpdateAgentSettings).mockReturnValue(mutation(updateAgent));
  vi.mocked(useUpdateSecuritySettings).mockReturnValue(
    mutation(updateSecurity),
  );
  vi.mocked(useUpdateIntegrationSettings).mockReturnValue(
    mutation(updateChannels),
  );
  vi.mocked(useDefaultModelRuntimeDependents).mockReturnValue({
    data: { agents: [], hiddenBlockingCount: 0 },
  } as never);
});

describe("NextAgentSettingsPage", () => {
  it("shows the saved default model, agent and browser", () => {
    setup();
    expect(screen.getByText("Key: key-1")).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Default model" })).toHaveValue(
      "gpt-5",
    );
    expect(screen.getByText("Fast and smart models")).toBeInTheDocument();
    expect(screen.getByText("Agent: __personal__")).toBeInTheDocument();
    expect(
      screen.getByRole("switch", {
        name: "Agents can use the built-in browser",
      }),
    ).toBeChecked();
  });

  it("refuses to save a key without a model, then saves the pair", async () => {
    const user = userEvent.setup();
    setup();
    await user.click(screen.getByRole("button", { name: "Use Gemini org" }));
    expect(
      screen.getByText("Choose a model for the default key."),
    ).toBeVisible();
    await user.selectOptions(
      screen.getByRole("combobox", { name: "Default model" }),
      "gemini-pro",
    );
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(updateAgent).toHaveBeenCalledWith({
      defaultModelId: "gemini-pro",
      defaultLlmApiKeyId: "key-2",
      defaultFastModelId: null,
      defaultSmartModelId: null,
    });
  });

  it("clears the default model", async () => {
    const user = userEvent.setup();
    setup();
    await user.click(screen.getByRole("button", { name: "Clear default" }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(updateAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        defaultModelId: null,
        defaultLlmApiKeyId: null,
      }),
    );
  });

  it("saves an auto router without touching the model", async () => {
    autoRouters = [{ id: "router-1", label: "Auto (cost)" }];
    const user = userEvent.setup();
    setup();
    await user.click(screen.getByRole("button", { name: "Use Auto (cost)" }));
    expect(
      screen.queryByRole("combobox", { name: "Default model" }),
    ).toBeNull();
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(updateAgent).toHaveBeenCalledWith({
      defaultAutoRouterId: "router-1",
    });
  });

  it("saves the default agent, browser and channels from one save bar", async () => {
    const user = userEvent.setup();
    setup();
    await user.click(screen.getByRole("button", { name: "Pick Sales agent" }));
    await user.click(
      screen.getByRole("switch", {
        name: "Agents can use the built-in browser",
      }),
    );
    const channels = screen.getByRole("region", { name: "Messaging channels" });
    await user.click(
      within(channels).getByRole("button", { name: "Remove Slack" }),
    );
    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(updateAgent).toHaveBeenCalledWith({ defaultAgentId: "agent-9" });
    expect(updateSecurity).toHaveBeenCalledWith({
      playwrightMcpEnabled: false,
    });
    const overrides = updateChannels.mock.calls[0][0].messagingChannelOverrides;
    expect(JSON.stringify(overrides)).toContain("slack");
  });

  it("lets only a platform admin change the built-in browser", () => {
    setup({ globalAdmin: false });
    expect(
      screen.getByRole("switch", {
        name: "Agents can use the built-in browser",
      }),
    ).toBeDisabled();
  });

  it("locks everything for a role that can't change settings", () => {
    setup({ canEdit: false });
    expect(
      screen.getByText(/can't change organization settings/),
    ).toBeVisible();
    expect(screen.queryByRole("button", { name: "Remove Slack" })).toBeNull();
  });
});
