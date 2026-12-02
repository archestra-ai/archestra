import { E2eTestId } from "@archestra/shared";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ComponentProps, useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LlmProviderApiKey } from "@/lib/llm-provider-api-keys.query";
import { useOrganization } from "@/lib/organization.query";
import { LlmProviderApiKeyDropdown } from "./llm-provider-api-key-dropdown";

global.ResizeObserver = class ResizeObserver {
  observe = vi.fn();
  unobserve = vi.fn();
  disconnect = vi.fn();
};
Element.prototype.scrollIntoView = vi.fn();

vi.mock("@/lib/organization.query");

beforeEach(() => {
  vi.mocked(useOrganization).mockReturnValue({
    data: undefined,
  } as unknown as ReturnType<typeof useOrganization>);
});

describe("LlmProviderApiKeyDropdown", () => {
  it("lists keys without legacy scope or team indicators", async () => {
    const user = userEvent.setup();
    const onSelectKey = vi.fn();
    renderDropdown({
      availableKeys: [
        {
          id: "personal-key",
          name: "First key",
          provider: "openai",
          scope: "personal",
        },
        {
          id: "team-key",
          name: "Second key",
          provider: "openai",
          scope: "team",
          teamName: "Engineering",
        },
        { id: "org-key", name: "Third key", provider: "openai", scope: "org" },
      ] as LlmProviderApiKey[],
      selectedApiKeyId: null,
      onSelectKey,
      triggerVariant: "button",
    });
    await user.click(screen.getByRole("button"));
    const options = screen.getAllByRole("option");
    expect(options).toHaveLength(3);
    for (const option of options) {
      expect(within(option).queryByRole("img")).not.toBeInTheDocument();
      expect(option).not.toHaveTextContent(
        /Personal|Team|Organization|Engineering/,
      );
    }
    await user.click(screen.getByRole("option", { name: "Second key" }));
    expect(onSelectKey).toHaveBeenCalledWith("team-key");
  });

  it("renders chat selector test ids and provider groups", async () => {
    const user = userEvent.setup();

    renderDropdown({
      availableKeys: [
        {
          id: "key-1",
          name: "OpenAI key",
          provider: "openai",
          scope: "personal",
          teamName: null,
        } as LlmProviderApiKey,
      ],
      selectedApiKeyId: "key-1",
      onSelectKey: () => {},
      showChatTestIds: true,
    });

    await user.click(screen.getByTestId(E2eTestId.ChatApiKeySelectorTrigger));

    expect(
      screen.getByTestId(E2eTestId.ChatApiKeySelectorSearchInput),
    ).toBeInTheDocument();
    expect(screen.getByText("OpenAI")).toBeInTheDocument();
    expect(screen.getByText("OpenAI key")).toBeInTheDocument();
  });

  it("highlights only one row when keys share the same name", async () => {
    const user = userEvent.setup();

    renderDropdown({
      availableKeys: [
        {
          id: "key-1",
          name: "Anthropic",
          provider: "anthropic",
          scope: "personal",
          teamName: null,
        },
        {
          id: "key-2",
          name: "Anthropic",
          provider: "anthropic",
          scope: "personal",
          teamName: null,
        },
      ] as LlmProviderApiKey[],
      selectedApiKeyId: "key-2",
      onSelectKey: () => {},
      triggerVariant: "button",
    });

    await user.click(screen.getByRole("button", { name: /anthropic/i }));

    const options = screen.getAllByRole("option");
    expect(options).toHaveLength(2);
    expect(
      options.filter(
        (option) => option.getAttribute("aria-selected") === "true",
      ),
    ).toHaveLength(1);
  });

  it("filters keys by name via search", async () => {
    const user = userEvent.setup();

    renderDropdown({
      availableKeys: [
        {
          id: "key-1",
          name: "Prod key",
          provider: "anthropic",
          scope: "personal",
          teamName: null,
        },
        {
          id: "key-2",
          name: "Staging key",
          provider: "openai",
          scope: "personal",
          teamName: null,
        },
      ] as LlmProviderApiKey[],
      selectedApiKeyId: null,
      onSelectKey: () => {},
      triggerVariant: "button",
      showChatTestIds: true,
    });

    await user.click(
      screen.getByRole("button", { name: /select provider key/i }),
    );
    await user.type(
      screen.getByTestId(E2eTestId.ChatApiKeySelectorSearchInput),
      "Staging",
    );

    const options = screen.getAllByRole("option");
    expect(options).toHaveLength(1);
    expect(options[0]).toHaveTextContent("Staging key");
  });

  it("allows only compatible providers while retaining an invalid selected key", async () => {
    const user = userEvent.setup();
    const onSelectKey = vi.fn();

    renderDropdown({
      availableKeys: [
        {
          id: "openai-key",
          name: "OpenAI key",
          provider: "openai",
          scope: "personal",
        },
        {
          id: "gemini-key",
          name: "Gemini key",
          provider: "gemini",
          scope: "personal",
        },
        {
          id: "anthropic-key",
          name: "Anthropic key",
          provider: "anthropic",
          scope: "personal",
        },
      ] as LlmProviderApiKey[],
      selectedApiKeyId: "gemini-key",
      onSelectKey,
      providerFilter: (provider) => provider === "openai",
      triggerVariant: "button",
    });

    await user.click(screen.getByRole("button", { name: /gemini key/i }));

    const gemini = screen.getByRole("option", { name: /gemini key/i });
    expect(gemini).toHaveAttribute("aria-disabled", "true");
    expect(screen.queryByRole("option", { name: /anthropic key/i })).toBeNull();
    await user.click(gemini);
    expect(onSelectKey).not.toHaveBeenCalled();
    await user.click(screen.getByRole("option", { name: /openai key/i }));
    expect(onSelectKey).toHaveBeenCalledWith("openai-key");
  });

  it("offers provider-key creation inside the selector", async () => {
    const user = userEvent.setup();
    const onAddApiKey = vi.fn();

    renderDropdown({
      availableKeys: [],
      selectedApiKeyId: null,
      onSelectKey: () => {},
      onAddApiKey,
      triggerVariant: "button",
    });

    await user.click(
      screen.getByRole("button", { name: /select provider key/i }),
    );
    await user.click(screen.getByRole("option", { name: "Add provider key" }));

    expect(onAddApiKey).toHaveBeenCalledOnce();
  });

  it("places provider-key creation at the top of the API keys section", async () => {
    const user = userEvent.setup();

    renderDropdown({
      availableKeys: [
        {
          id: "chatgpt-subscription",
          name: "ChatGPT Subscription",
          provider: "openai",
          scope: "personal",
          subscriptionKind: "chatgpt",
        },
        {
          id: "openai-key",
          name: "OpenAI production",
          provider: "openai",
          scope: "org",
        },
      ] as LlmProviderApiKey[],
      selectedApiKeyId: null,
      onSelectKey: () => {},
      onAddApiKey: () => {},
      triggerVariant: "button",
    });

    await user.click(
      screen.getByRole("button", { name: /select provider key/i }),
    );

    const options = screen.getAllByRole("option");
    expect(options.map((option) => option.textContent)).toEqual([
      expect.stringContaining("ChatGPT Subscription"),
      "Add provider key",
      expect.stringContaining("OpenAI production"),
    ]);
  });

  it("separates personal subscriptions from API keys", async () => {
    const user = userEvent.setup();

    renderDropdown({
      availableKeys: [
        {
          id: "chatgpt-subscription",
          name: "ChatGPT Subscription",
          provider: "openai",
          scope: "personal",
          subscriptionKind: "chatgpt",
        },
        {
          id: "github-copilot",
          name: "GitHub Copilot",
          provider: "github-copilot",
          scope: "personal",
        },
        {
          id: "x-premium-subscription",
          name: "SuperGrok",
          provider: "xai",
          scope: "personal",
          subscriptionKind: "x-premium",
        },
        {
          id: "openai-key",
          name: "OpenAI production",
          provider: "openai",
          scope: "org",
          subscriptionKind: null,
        },
        {
          id: "xai-key",
          name: "xAI production",
          provider: "xai",
          scope: "org",
        },
      ] as LlmProviderApiKey[],
      selectedApiKeyId: "chatgpt-subscription",
      onSelectKey: () => {},
      triggerVariant: "button",
    });

    expect(screen.getByRole("button")).toHaveTextContent("Per-user");

    await user.click(screen.getByRole("button"));

    expect(screen.getByText("Personal subscriptions")).toBeInTheDocument();
    expect(
      screen.getByText("Each user connects their own account"),
    ).toBeInTheDocument();
    expect(screen.getByText("Provider keys")).toBeInTheDocument();
    expect(screen.getAllByText("Per-user")).toHaveLength(4);
    expect(
      screen.getByRole("option", { name: /supergrok/i }),
    ).toHaveTextContent("Per-user");
    expect(
      screen.getByRole("option", { name: /openai production/i }),
    ).not.toHaveTextContent("Per-user");
    expect(
      screen.getByRole("option", { name: /xai production/i }),
    ).not.toHaveTextContent("Per-user");
  });

  it("groups an unconnected SuperGrok entry under personal subscriptions", async () => {
    const user = userEvent.setup();

    renderDropdown({
      availableKeys: [
        {
          id: "connect-subscription-x-premium",
          name: "SuperGrok",
          provider: "xai",
          scope: "personal",
          subscriptionKind: "x-premium",
          connectRequired: true,
        },
      ],
      selectedApiKeyId: null,
      onSelectKey: () => {},
      triggerVariant: "button",
    });

    await user.click(
      screen.getByRole("button", { name: /select provider key/i }),
    );

    expect(screen.getByText("Personal subscriptions")).toBeInTheDocument();
    expect(
      screen.getByRole("option", { name: /supergrok.*connect/i }),
    ).toBeInTheDocument();
    expect(screen.queryByText("Provider keys")).not.toBeInTheDocument();
  });

  it("labels unconnected subscription options as connect actions", async () => {
    const user = userEvent.setup();

    renderDropdown({
      availableKeys: [
        {
          id: "connect-subscription-github-copilot",
          name: "GitHub Copilot",
          provider: "github-copilot",
          scope: "personal",
          connectRequired: true,
        },
      ],
      selectedApiKeyId: null,
      onSelectKey: () => {},
      triggerVariant: "button",
    });

    await user.click(
      screen.getByRole("button", { name: /select provider key/i }),
    );

    expect(
      screen.getByRole("option", { name: /github copilot.*connect/i }),
    ).toBeInTheDocument();
  });

  describe("a provider the organization turned off", () => {
    const keys = [
      { id: "openai-key", name: "OpenAI key", provider: "openai" },
      { id: "vllm-key", name: "Local server", provider: "vllm" },
    ] as LlmProviderApiKey[];

    beforeEach(() => {
      vi.mocked(useOrganization).mockReturnValue({
        data: { modelProviderOverrides: { vllm: { hidden: true } } },
      } as unknown as ReturnType<typeof useOrganization>);
    });

    it("leaves a picker: its keys are not offered as a new choice", async () => {
      const user = userEvent.setup();
      renderDropdown({
        availableKeys: keys,
        selectedApiKeyId: "openai-key",
        onSelectKey: () => {},
        triggerVariant: "select",
      });
      await user.click(screen.getByRole("button"));

      expect(screen.getByRole("option", { name: "OpenAI key" })).toBeVisible();
      expect(
        screen.queryByRole("option", { name: "Local server" }),
      ).not.toBeInTheDocument();
    });

    it("keeps a key that is already selected listed, so it can be seen and changed", async () => {
      const user = userEvent.setup();
      renderDropdown({
        availableKeys: keys,
        selectedApiKeyId: "vllm-key",
        onSelectKey: () => {},
        triggerVariant: "select",
      });
      await user.click(screen.getByRole("button", { name: /Local server/ }));

      expect(
        screen.getByRole("option", { name: "Local server" }),
      ).toBeVisible();
    });

    it("stays in a filter bar, whose rows may still come from it", async () => {
      const user = userEvent.setup();
      renderDropdown({
        availableKeys: keys,
        selectedApiKeyId: null,
        onSelectKey: () => {},
        triggerVariant: "select",
        allOptionLabel: "All provider API keys",
        allOptionSelected: true,
        onSelectAllOption: () => {},
      });
      await user.click(screen.getByRole("button"));

      expect(
        screen.getByRole("option", { name: "Local server" }),
      ).toBeVisible();
    });
  });

  it("uses one name for provider keys in the trigger, the search box, the group heading and a search that finds nothing", async () => {
    const user = userEvent.setup();
    renderDropdown({
      availableKeys: [
        { id: "openai-key", name: "OpenAI key", provider: "openai" },
      ] as LlmProviderApiKey[],
      selectedApiKeyId: null,
      onSelectKey: () => {},
      triggerVariant: "select",
    });
    const trigger = screen.getByRole("button", {
      name: "Select provider key...",
    });
    await user.click(trigger);

    expect(
      screen.getByPlaceholderText("Search provider keys..."),
    ).toBeVisible();
    expect(screen.getByText("Provider keys")).toBeVisible();
    expect(screen.queryByText("API keys")).not.toBeInTheDocument();

    await user.type(
      screen.getByPlaceholderText("Search provider keys..."),
      "no such key",
    );
    expect(screen.getByText("No provider keys found.")).toBeVisible();
    expect(screen.queryByText(/credentials/i)).not.toBeInTheDocument();
  });

  it("supports selecting organization default", async () => {
    const user = userEvent.setup();
    const onSelectOrganizationDefault = vi.fn();

    renderDropdown({
      availableKeys: [],
      selectedApiKeyId: null,
      onSelectKey: () => {},
      triggerVariant: "button",
      allowOrganizationDefault: true,
      organizationDefaultSelected: true,
      onSelectOrganizationDefault,
    });

    await user.click(
      screen.getByRole("button", { name: /organization default/i }),
    );
    await user.click(
      screen.getByRole("option", { name: /organization default/i }),
    );

    expect(onSelectOrganizationDefault).toHaveBeenCalledTimes(1);
  });

  it("offers one option per auto router and names the selected one on the trigger", async () => {
    const user = userEvent.setup();
    const onSelectAuto = vi.fn();
    const onSelectSupport = vi.fn();
    renderDropdown({
      availableKeys: [],
      selectedApiKeyId: null,
      onSelectKey: vi.fn(),
      triggerVariant: "button",
      autoRouters: [
        {
          id: "router-a",
          label: "Auto",
          description: "Haiku, Sonnet, Opus",
          selected: false,
          onSelect: onSelectAuto,
        },
        {
          id: "router-b",
          label: "Auto · support",
          description: "Flash, Pro, Ultra",
          selected: true,
          onSelect: onSelectSupport,
        },
      ],
    });

    await user.click(screen.getByRole("button", { name: "Auto · support" }));
    expect(screen.getAllByRole("option")).toHaveLength(2);
    await user.click(
      screen.getByRole("option", { name: /^Auto\s*Haiku, Sonnet, Opus/ }),
    );

    expect(onSelectAuto).toHaveBeenCalledTimes(1);
    expect(onSelectSupport).not.toHaveBeenCalled();
  });
});

function renderDropdown(
  props: Omit<
    ComponentProps<typeof LlmProviderApiKeyDropdown>,
    "open" | "onOpenChange"
  >,
) {
  function ControlledDropdown() {
    const [open, setOpen] = useState(false);
    return (
      <LlmProviderApiKeyDropdown
        {...props}
        open={open}
        onOpenChange={setOpen}
      />
    );
  }

  return render(<ControlledDropdown />);
}
