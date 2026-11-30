import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

let mockOrganization: Record<string, unknown> | null = null;
const mockMutateAsync = vi.fn();

vi.mock("@/lib/navigation");
vi.mock("@/lib/organization.query");
vi.mock("@/lib/auth/auth.query");

import {
  useHasPermissions,
  useMissingPermissions,
} from "@/lib/auth/auth.query";
import {
  useOrganization,
  useUpdateIntegrationSettings,
} from "@/lib/organization.query";
import { ModelProvidersSection } from "./model-providers-section";

beforeEach(() => {
  vi.clearAllMocks();
  mockMutateAsync.mockResolvedValue({});
  mockOrganization = { modelProviderOverrides: null };
  vi.mocked(useHasPermissions).mockReturnValue({
    data: true,
    isPending: false,
  } as ReturnType<typeof useHasPermissions>);
  vi.mocked(useMissingPermissions).mockReturnValue(
    [] as unknown as ReturnType<typeof useMissingPermissions>,
  );
  vi.mocked(useOrganization).mockImplementation(
    () =>
      ({
        data: mockOrganization,
        isPending: false,
      }) as ReturnType<typeof useOrganization>,
  );
  vi.mocked(useUpdateIntegrationSettings).mockReturnValue({
    mutateAsync: mockMutateAsync,
    isPending: false,
  } as unknown as ReturnType<typeof useUpdateIntegrationSettings>);
});

const planSwitch = (plan: "personal subscription" | "enterprise plan") =>
  screen.getByRole("switch", {
    name: `Make ${plan === "enterprise plan" ? "GitHub Copilot Organization" : "GitHub Copilot"} ${plan} available`,
  });
const save = async () =>
  userEvent.click(await screen.findByRole("button", { name: "Save" }));

describe("ModelProvidersSection — GitHub Copilot", () => {
  it("shows one card per plan, each with its own switch", () => {
    render(<ModelProvidersSection />);

    expect(
      screen.getByTestId("model-provider-row-github-copilot-personal"),
    ).toHaveTextContent("Personal subscription");
    expect(
      screen.getByTestId("model-provider-row-github-copilot-enterprise"),
    ).toHaveTextContent("Enterprise plan");
    expect(
      screen.queryByTestId("model-provider-row-github-copilot"),
    ).toBeNull();
  });

  it("turns off personal subscriptions alone", async () => {
    render(<ModelProvidersSection />);

    await userEvent.click(planSwitch("personal subscription"));
    await save();

    expect(mockMutateAsync).toHaveBeenCalledWith({
      modelProviderOverrides: {
        "github-copilot": { plans: { personal: { hidden: true } } },
      },
    });
  });

  it("stores both cards off as GitHub Copilot off", async () => {
    render(<ModelProvidersSection />);

    await userEvent.click(planSwitch("personal subscription"));
    await userEvent.click(planSwitch("enterprise plan"));
    await save();

    expect(mockMutateAsync).toHaveBeenCalledWith({
      modelProviderOverrides: { "github-copilot": { hidden: true } },
    });
  });

  it("shows GitHub Copilot turned off as both cards off, and turns one back on", async () => {
    mockOrganization = {
      modelProviderOverrides: { "github-copilot": { hidden: true } },
    };
    render(<ModelProvidersSection />);

    expect(planSwitch("personal subscription")).not.toBeChecked();
    expect(planSwitch("enterprise plan")).not.toBeChecked();

    await userEvent.click(planSwitch("enterprise plan"));
    await save();

    expect(mockMutateAsync).toHaveBeenCalledWith({
      modelProviderOverrides: {
        "github-copilot": { plans: { personal: { hidden: true } } },
      },
    });
  });

  it("names the enterprise card GitHub Copilot Organization by default", () => {
    render(<ModelProvidersSection />);

    const card = screen.getByTestId(
      "model-provider-row-github-copilot-enterprise",
    );
    expect(card).toHaveTextContent("GitHub Copilot Organization");
    expect(
      screen.getByRole("textbox", {
        name: "GitHub Copilot Organization enterprise plan display name",
      }),
    ).toHaveAttribute("placeholder", "Show as “GitHub Copilot Organization”");
  });

  it("gives each card its own name", async () => {
    render(<ModelProvidersSection />);

    await userEvent.type(
      screen.getByRole("textbox", {
        name: "GitHub Copilot Organization enterprise plan display name",
      }),
      "Copilot for Teams",
    );

    expect(
      screen.getByRole("textbox", {
        name: "GitHub Copilot personal subscription display name",
      }),
    ).toHaveValue("");
    await save();
    expect(mockMutateAsync).toHaveBeenCalledWith({
      modelProviderOverrides: {
        "github-copilot": {
          plans: { enterprise: { displayName: "Copilot for Teams" } },
        },
      },
    });
  });

  it("notes every personal subscription provider, and no other card", () => {
    render(<ModelProvidersSection />);

    expect(
      screen.getByTestId("model-provider-row-microsoft-365-copilot"),
    ).toHaveTextContent("Personal subscription");
    expect(
      screen.getByTestId("model-provider-row-openai"),
    ).not.toHaveTextContent("Personal subscription");
    expect(
      screen.getByTestId("model-provider-row-github-copilot-enterprise"),
    ).not.toHaveTextContent("Personal subscription");
  });

  it("finds a plan card by its plan name", async () => {
    render(<ModelProvidersSection />);

    await userEvent.type(
      screen.getByPlaceholderText("Search providers…"),
      "enterprise",
    );

    // The search applies after typing settles; until then "en" still matches.
    await waitFor(() =>
      expect(screen.queryByTestId("model-provider-row-openai")).toBeNull(),
    );
    expect(
      screen.getByTestId("model-provider-row-github-copilot-enterprise"),
    ).toBeInTheDocument();
    expect(
      screen.queryByTestId("model-provider-row-github-copilot-personal"),
    ).toBeNull();
  });

  it("offers Clear search when no providers match", async () => {
    render(<ModelProvidersSection />);

    await userEvent.type(
      screen.getByPlaceholderText("Search providers…"),
      "zzz-no-provider",
    );

    await waitFor(() =>
      expect(
        screen.getByText("No providers match “zzz-no-provider”."),
      ).toBeVisible(),
    );

    await userEvent.click(
      screen.getAllByRole("button", { name: "Clear search" }).at(-1)!,
    );
    await waitFor(() =>
      expect(screen.getByTestId("model-provider-row-openai")).toBeVisible(),
    );
  });
});

describe("ModelProvidersSection — personal subscriptions beside API keys", () => {
  const pairs = [
    { provider: "openai", apiKeys: "OpenAI", personal: "ChatGPT" },
    { provider: "anthropic", apiKeys: "Anthropic", personal: "Claude Code" },
    { provider: "xai", apiKeys: "xAI", personal: "SuperGrok" },
  ] as const;
  const apiKeySwitch = (label: string) =>
    screen.getByRole("switch", { name: `Make ${label} API keys available` });
  const personalSwitch = (label: string) =>
    screen.getByRole("switch", {
      name: `Make ${label} personal subscription available`,
    });

  it.each(pairs)(
    "shows $apiKeys API keys and $personal as two cards",
    ({ provider, apiKeys, personal }) => {
      render(<ModelProvidersSection />);

      const apiKeyCard = screen.getByTestId(`model-provider-row-${provider}`);
      expect(apiKeyCard).toHaveTextContent(apiKeys);
      expect(apiKeyCard).toHaveTextContent("API keys");
      expect(apiKeyCard).not.toHaveTextContent("Personal subscription");
      const personalCard = screen.getByTestId(
        `model-provider-row-${provider}-personal`,
      );
      expect(personalCard).toHaveTextContent(personal);
      expect(personalCard).toHaveTextContent("Personal subscription");
      expect(
        screen.getByRole("textbox", {
          name: `${personal} personal subscription display name`,
        }),
      ).toHaveAttribute("placeholder", `Show as “${personal}”`);
    },
  );

  it.each(pairs)(
    "turns off $personal alone",
    async ({ provider, personal }) => {
      render(<ModelProvidersSection />);

      await userEvent.click(personalSwitch(personal));
      await save();

      expect(mockMutateAsync).toHaveBeenCalledWith({
        modelProviderOverrides: {
          [provider]: { plans: { personal: { hidden: true } } },
        },
      });
    },
  );

  it.each(pairs)(
    "stores both $apiKeys cards off as the provider off",
    async ({ provider, apiKeys, personal }) => {
      render(<ModelProvidersSection />);

      await userEvent.click(apiKeySwitch(apiKeys));
      await userEvent.click(personalSwitch(personal));
      await save();

      expect(mockMutateAsync).toHaveBeenCalledWith({
        modelProviderOverrides: { [provider]: { hidden: true } },
      });
    },
  );

  it.each(pairs)(
    "shows $apiKeys turned off as both cards off, and turns one back on",
    async ({ provider, apiKeys, personal }) => {
      mockOrganization = {
        modelProviderOverrides: { [provider]: { hidden: true } },
      };
      render(<ModelProvidersSection />);

      expect(apiKeySwitch(apiKeys)).not.toBeChecked();
      expect(personalSwitch(personal)).not.toBeChecked();

      await userEvent.click(personalSwitch(personal));
      await save();

      expect(mockMutateAsync).toHaveBeenCalledWith({
        modelProviderOverrides: {
          [provider]: { plans: { apiKey: { hidden: true } } },
        },
      });
    },
  );

  it("names the personal subscription apart from its provider's API keys", async () => {
    render(<ModelProvidersSection />);

    await userEvent.type(
      screen.getByRole("textbox", {
        name: "ChatGPT personal subscription display name",
      }),
      "My ChatGPT",
    );
    await userEvent.type(
      screen.getByRole("textbox", { name: "OpenAI API keys display name" }),
      "OpenAI (company)",
    );
    await save();

    expect(mockMutateAsync).toHaveBeenCalledWith({
      modelProviderOverrides: {
        openai: {
          displayName: "OpenAI (company)",
          plans: { personal: { displayName: "My ChatGPT" } },
        },
      },
    });
  });

  it("keeps a personal subscription's name while it is off", async () => {
    mockOrganization = {
      modelProviderOverrides: {
        xai: { plans: { personal: { displayName: "Grok" } } },
      },
    };
    render(<ModelProvidersSection />);

    expect(
      screen.getByRole("textbox", {
        name: "SuperGrok personal subscription display name",
      }),
    ).toHaveValue("Grok");
    await userEvent.click(personalSwitch("SuperGrok"));
    await save();

    expect(mockMutateAsync).toHaveBeenCalledWith({
      modelProviderOverrides: {
        xai: { plans: { personal: { hidden: true, displayName: "Grok" } } },
      },
    });
  });

  it.each([
    ["Claude Code", "model-provider-row-anthropic-personal"],
    ["My Grok", "model-provider-row-xai-personal"],
    ["Anthropic", "model-provider-row-anthropic-personal"],
    ["personal subscription", "model-provider-row-openai-personal"],
    ["personal subscription", "model-provider-row-microsoft-365-copilot"],
  ])("finds a personal subscription card by %j", async (query, testId) => {
    mockOrganization = {
      modelProviderOverrides: {
        xai: { plans: { personal: { displayName: "My Grok" } } },
      },
    };
    render(<ModelProvidersSection />);

    await userEvent.type(
      screen.getByPlaceholderText("Search providers…"),
      query,
    );

    await waitFor(() =>
      expect(screen.queryByTestId("model-provider-row-gemini")).toBeNull(),
    );
    expect(screen.getByTestId(testId)).toBeInTheDocument();
  });
});

describe("ModelProvidersSection — provider names", () => {
  const nameField = (label: string) =>
    screen.getByRole("textbox", { name: `${label} display name` });

  it("refuses a name another provider is shown under, at the field, and saves once it differs", async () => {
    render(<ModelProvidersSection />);

    await userEvent.type(nameField("Cerebras"), "openai");

    expect(
      screen.getByText(
        'Another provider is already shown as "openai". Choose a different name for Cerebras.',
      ),
    ).toBeVisible();
    expect(nameField("Cerebras")).toBeInvalid();
    // Save is off, not a button that looks as if it worked and saved nothing.
    expect(await screen.findByRole("button", { name: "Save" })).toBeDisabled();
    await save();
    expect(mockMutateAsync).not.toHaveBeenCalled();

    await userEvent.type(nameField("Cerebras"), " fast");
    expect(nameField("Cerebras")).toBeValid();
    await save();

    expect(mockMutateAsync).toHaveBeenCalledWith({
      modelProviderOverrides: { cerebras: { displayName: "openai fast" } },
    });
  });

  it("leaves a clash that is already stored alone, so other changes still save", async () => {
    mockOrganization = {
      modelProviderOverrides: { cerebras: { displayName: "OpenAI" } },
    };
    render(<ModelProvidersSection />);

    expect(nameField("Cerebras")).toBeValid();
    await userEvent.click(
      screen.getByRole("switch", { name: "Make Groq available" }),
    );
    await save();

    expect(mockMutateAsync).toHaveBeenCalledWith({
      modelProviderOverrides: {
        cerebras: { displayName: "OpenAI" },
        groq: { hidden: true },
      },
    });
  });
});
