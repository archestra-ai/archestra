import { archestraApiClient } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  useHasPermissions,
  useScopedCapabilities,
  useSession,
} from "@/lib/auth/auth.query";
import { useFeature } from "@/lib/config/config.query";
import { useAppName } from "@/lib/hooks/use-app-name";
import { useLlmModels, useModelsWithApiKeys } from "@/lib/llm-models.query";
import { useLlmProviderApiKeys } from "@/lib/llm-provider-api-keys.query";
import { useOrganization } from "@/lib/organization.query";
import {
  managedTeamsOf,
  teamEditGrants,
} from "@/lib/teams/team-access.test-data";
import { useManagedTeams, useMyTeams, useTeams } from "@/lib/teams/team.query";
import { useCreateVirtualApiKey } from "@/lib/virtual-api-keys.query";
import { CreateVirtualKeyDialog } from "./create-virtual-key-dialog";

// Radix Select uses scrollIntoView and pointer capture
Element.prototype.scrollIntoView = vi.fn();
Element.prototype.hasPointerCapture = vi.fn().mockReturnValue(false);
Element.prototype.setPointerCapture = vi.fn();
Element.prototype.releasePointerCapture = vi.fn();

vi.mock("@/lib/virtual-api-keys.query", () => ({
  useCreateVirtualApiKey: vi.fn(),
}));
vi.mock("@/lib/llm-models.query", () => ({
  useLlmModels: vi.fn(),
  useModelsWithApiKeys: vi.fn(),
  // The key pickers' per-key model counts.
  useLlmModelIdsByKey: () => ({ data: [], isPending: false }),
}));
vi.mock("@/lib/llm-provider-api-keys.query", async (importOriginal) => ({
  ...(await importOriginal()),
  useLlmProviderApiKeys: vi.fn(() => ({ data: [] })),
}));
vi.mock("@/lib/organization.query");
vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/config/config.query");
vi.mock("@/lib/teams/team.query", () => ({
  useTeams: vi.fn(),
  useMyTeams: vi.fn(),
  useManagedTeams: vi.fn(),
}));
vi.mock("@/lib/hooks/use-app-name");
// The owner picker searches users over the API; a stand-in picks another one.
vi.mock("@/components/remote-user-select", async () => {
  const { Button } = await import("@/components/ui/button");
  return {
    RemoteUserSelect: ({
      ariaLabel,
      onValueChange,
    }: {
      ariaLabel?: string;
      onValueChange: (value: string) => void;
    }) => (
      <Button
        type="button"
        aria-label={ariaLabel}
        onClick={() => onValueChange("u-other")}
      >
        Pick another owner
      </Button>
    ),
  };
});
const mutateAsync = vi.fn();
const server = setupServer();
beforeAll(() => {
  server.listen({ onUnhandledRequest: "bypass" });
  archestraApiClient.setConfig({ baseUrl: "http://localhost:9000" });
});
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

beforeEach(() => {
  vi.mocked(useManagedTeams).mockImplementation(
    managedTeamsOf({ useMyTeams, useScopedCapabilities }) as never,
  );
  vi.clearAllMocks();
  vi.mocked(useFeature).mockReturnValue(undefined);
  vi.mocked(useScopedCapabilities).mockReturnValue(
    teamEditGrants("team-platform"),
  );
  vi.mocked(useAppName).mockReturnValue("Archestra");
  vi.mocked(useSession).mockReturnValue({
    data: { user: { id: "u-self" } },
  } as unknown as ReturnType<typeof useSession>);
  // A plain member: may bill only teams they administer, cannot read limits.
  vi.mocked(useHasPermissions).mockReturnValue({
    data: false,
  } as unknown as ReturnType<typeof useHasPermissions>);
  const platformTeam = {
    id: "team-platform",
    name: "Platform",
    memberCount: 1,
  };
  vi.mocked(useMyTeams).mockReturnValue({
    data: [platformTeam],
  } as unknown as ReturnType<typeof useMyTeams>);
  vi.mocked(useTeams).mockReturnValue({
    data: [platformTeam],
  } as unknown as ReturnType<typeof useTeams>);
  vi.mocked(useOrganization).mockReturnValue({
    data: undefined,
  } as unknown as ReturnType<typeof useOrganization>);
  vi.mocked(useLlmModels).mockReturnValue({
    isPending: false,
    data: [
      { id: "gpt-5.4-mini", provider: "openai", isBest: false },
      { id: "gpt-5.6-sol", provider: "openai", isBest: true },
      { id: "glm-5.1", provider: "zhipuai", isBest: true },
    ],
  } as unknown as ReturnType<typeof useLlmModels>);
  vi.mocked(useModelsWithApiKeys).mockReturnValue({
    isPending: false,
    data: [
      {
        modelId: "gpt-5.4-unmapped",
        provider: "openai",
        isBest: true,
        apiKeys: [{ id: "different-openai-key" }],
      },
      {
        modelId: "gpt-5.6-sol",
        provider: "openai",
        isBest: true,
        apiKeys: [{ id: "openai-key" }],
      },
      {
        modelId: "glm-5.1",
        provider: "zhipuai",
        isBest: true,
        apiKeys: [{ id: "zhipu-key" }],
      },
    ].map((model) => ({
      ...model,
      ignored: false,
      embeddingDimensions: null,
      inputModalities: null,
      outputModalities: null,
      supportedEndpoints: null,
    })),
  } as unknown as ReturnType<typeof useModelsWithApiKeys>);
  vi.mocked(useCreateVirtualApiKey).mockReturnValue({
    isPending: false,
    mutateAsync,
  } as unknown as ReturnType<typeof useCreateVirtualApiKey>);
});

describe("CreateVirtualKeyDialog", () => {
  it.each([false, true])(
    "keeps the Unified endpoint for a pool-only key (future providers: %s)",
    async (includeFutureProviders) => {
      const user = userEvent.setup();
      vi.mocked(useScopedCapabilities).mockReturnValue({
        data: [{ resource: "llmProviderApiKey", action: "use", scope: "*" }],
      } as unknown as ReturnType<typeof useScopedCapabilities>);
      vi.mocked(useHasPermissions).mockReturnValue({
        data: true,
      } as unknown as ReturnType<typeof useHasPermissions>);
      server.use(
        http.get("http://localhost:9000/api/model-pools", () =>
          HttpResponse.json([
            {
              id: "pool-1",
              name: "subscription-pool",
              virtualApiKeyIds: [],
              members: [
                {
                  id: "member-1",
                  provider: "github-copilot",
                  modelId: "gpt-4.1",
                  priority: 1,
                  enabled: true,
                },
              ],
            },
          ]),
        ),
      );
      renderDialog("standard", {
        parentableKeys: [],
        initialProviderApiKeys: [],
      });
      const create = screen.getByRole("button", { name: "Create key" });
      expect(create).toBeDisabled();
      await user.click(
        screen.getByRole("combobox", {
          name: "Add a provider, model pool or auto router",
        }),
      );
      await user.click(
        await screen.findByRole("option", { name: /subscription-pool/ }),
      );
      // Picking only adds, so an added pool leaves the picker.
      await user.click(
        screen.getByRole("combobox", {
          name: "Add a provider, model pool or auto router",
        }),
      );
      expect(
        screen.queryByRole("option", { name: /subscription-pool/ }),
      ).not.toBeInTheDocument();
      await user.keyboard("{Escape}");
      expect(create).toBeEnabled();
      expect(
        screen.queryByText("Add a provider key first."),
      ).not.toBeInTheDocument();
      // The pool lands in its own block.
      expect(
        screen.getByRole("region", { name: "Model pools" }),
      ).toHaveTextContent("subscription-pool");
      await user.click(
        screen.getByRole("button", { name: "Remove subscription-pool" }),
      );
      expect(create).toBeDisabled();
      await user.click(
        screen.getByRole("combobox", {
          name: "Add a provider, model pool or auto router",
        }),
      );
      await user.click(
        await screen.findByRole("option", { name: /subscription-pool/ }),
      );
      if (includeFutureProviders) {
        await pickAllOrganizationProviders(user);
      }
      mutateAsync.mockResolvedValueOnce({
        ...createdKey("standard", []),
        id: "vk-pool-only",
        includeFutureProviders,
      });
      await user.click(create);
      expect(mutateAsync).toHaveBeenCalledWith({
        data: expect.objectContaining({
          keyType: "standard",
          includeFutureProviders,
          providerApiKeys: [],
          modelPoolIds: ["pool-1"],
        }),
      });
      expect(screen.getByRole("button", { name: "Copy key" })).toBeVisible();
      await user.click(
        screen.getByRole("button", { name: "See how to use it" }),
      );
      expect(
        screen.getByRole("radio", { name: /Unified Model API/ }),
      ).toBeChecked();
      const native = screen.getByRole("radio", { name: /Native provider API/ });
      expect(native).toBeDisabled();
      await user.click(native);
      expect(
        screen.getByText("https://proxy.example.com/unified-model"),
      ).toBeVisible();
      expect(screen.getByRole("link", { name: "Model pools" })).toHaveAttribute(
        "href",
        "/llm/model-pools",
      );
      expect(screen.queryByText(/\/undefined/)).not.toBeInTheDocument();
      expect(
        screen.queryByText(/No runnable model example/),
      ).not.toBeInTheDocument();
    },
  );

  it("finishes management-only creation without displaying a member's bearer value", async () => {
    const user = userEvent.setup();
    const onOpenChange = vi.fn();
    mutateAsync.mockResolvedValueOnce({
      id: "member-key",
      name: "Member key",
      keyType: "passthrough",
    });
    renderDialog("passthrough", { onOpenChange });
    await user.type(screen.getByLabelText("Name"), "Member key");
    await user.click(screen.getByRole("button", { name: "Create key" }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(
      screen.queryByRole("button", { name: "Copy key" }),
    ).not.toBeInTheDocument();
  });
  it("creates the passthrough type supplied by its resource tab without a type selector", async () => {
    const user = userEvent.setup();
    renderDialog("passthrough");

    expect(
      screen.getByRole("heading", { name: "New passthrough key" }),
    ).toBeInTheDocument();
    expect(
      screen.getByPlaceholderText("My passthrough key"),
    ).toBeInTheDocument();
    expect(screen.getByLabelText("Name")).toHaveValue("");
    expect(screen.queryByText("Key type")).not.toBeInTheDocument();
    expect(screen.queryByText("Standard")).not.toBeInTheDocument();
    expect(screen.queryByText("Passthrough")).not.toBeInTheDocument();

    await user.type(screen.getByLabelText("Name"), "My passthrough key");
    await user.click(screen.getByRole("button", { name: "Create key" }));

    expect(mutateAsync).toHaveBeenCalledWith({
      data: {
        name: "My passthrough key",
        keyType: "passthrough",
        expiresAt: undefined,
        labels: [],
        billingTeamId: undefined,
        spendCap: undefined,
      },
    });
  });

  it("creates the standard type supplied by its resource tab without a type selector", async () => {
    const user = userEvent.setup();
    renderDialog("standard");

    expect(
      screen.getByRole("heading", { name: "New virtual key" }),
    ).toBeInTheDocument();
    // Every value starts at a sensible default, so Create is enough.
    expect(screen.getByLabelText("Name")).toHaveValue(
      "Self Admin's virtual key (2)",
    );
    expect(screen.getByRole("region", { name: "Providers" })).toHaveTextContent(
      "Main OpenAI",
    );
    expect(screen.queryByText("Key type")).not.toBeInTheDocument();
    expect(screen.getByLabelText("Expires")).toHaveTextContent("Never");
    expect(screen.getByLabelText("Who pays for this key?")).not.toBeVisible();
    expect(screen.getByLabelText("Label key")).not.toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Continue" }),
    ).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Create key" }));

    expect(mutateAsync).toHaveBeenCalledWith({
      data: {
        name: "Self Admin's virtual key (2)",
        keyType: "standard",
        includeFutureProviders: false,
        expiresAt: undefined,
        providerApiKeys: [
          { provider: "openai", providerApiKeyId: "provider-key-1" },
        ],
        labels: [],
        billingTeamId: undefined,
        spendCap: undefined,
        initialGrants: [],
      },
    });
  });

  it("bills a team the caller administers and caps the key", async () => {
    const user = userEvent.setup();
    renderDialog("standard");

    expect(screen.getByRole("button", { name: "Advanced" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    expect(screen.getByLabelText("Spend cap in dollars")).not.toBeVisible();
    expect(
      screen.getByRole("heading", { name: "Who can use it", hidden: true }),
    ).not.toBeVisible();
    await user.click(screen.getByRole("button", { name: "Advanced" }));
    expect(
      screen.getByRole("heading", { name: "Who can use it" }),
    ).toBeVisible();
    await user.click(screen.getByLabelText("Who pays for this key?"));
    await user.click(await screen.findByRole("option", { name: /^Platform/ }));
    expect(
      screen.getByText(/The owner's personal limit does not apply/),
    ).toBeVisible();
    await user.type(screen.getByLabelText("Spend cap in dollars"), "500");
    await user.click(screen.getByRole("button", { name: "Create key" }));

    expect(mutateAsync).toHaveBeenCalledWith({
      data: expect.objectContaining({
        billingTeamId: "team-platform",
        spendCap: { limitValue: 500, cleanupInterval: "calendar_month" },
      }),
    });
  });

  it("keeps a cap period picked before the amount", async () => {
    const user = userEvent.setup();
    renderDialog("standard");

    expect(screen.getByRole("button", { name: "Advanced" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    expect(screen.getByLabelText("Spend cap in dollars")).not.toBeVisible();
    await user.click(screen.getByRole("button", { name: "Advanced" }));
    await user.click(screen.getByLabelText("Cap resets"));
    await user.click(await screen.findByRole("option", { name: "Every week" }));
    await user.type(screen.getByLabelText("Spend cap in dollars"), "100");
    await user.click(screen.getByRole("button", { name: "Create key" }));

    expect(mutateAsync).toHaveBeenCalledWith({
      data: expect.objectContaining({
        spendCap: { limitValue: 100, cleanupInterval: "calendar_week_monday" },
      }),
    });
  });

  it("creates a passthrough key with its budget in one dialog", async () => {
    const user = userEvent.setup();
    renderDialog("passthrough");
    expect(
      screen.queryByRole("list", { name: "Steps" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Continue" }),
    ).not.toBeInTheDocument();
    await user.type(screen.getByLabelText("Name"), "Regional key");
    expect(screen.getByRole("button", { name: "Advanced" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    expect(screen.getByLabelText("Spend cap in dollars")).not.toBeVisible();
    await user.click(screen.getByRole("button", { name: "Advanced" }));
    await user.type(screen.getByLabelText("Spend cap in dollars"), "250");
    await user.type(screen.getByLabelText("Label key"), "environment");
    await user.type(screen.getByLabelText("Label value"), "development");
    await user.click(screen.getByRole("button", { name: "Advanced" }));
    await user.click(screen.getByRole("button", { name: "Create key" }));
    expect(mutateAsync).toHaveBeenCalledWith({
      data: expect.objectContaining({
        name: "Regional key",
        keyType: "passthrough",
        labels: [{ key: "environment", value: "development" }],
        spendCap: { limitValue: 250, cleanupInterval: "calendar_month" },
      }),
    });
  });

  it("focuses the name when it opens", async () => {
    renderDialog("standard");

    await waitFor(() => expect(screen.getByLabelText("Name")).toHaveFocus());
  });

  it.each([false, true])(
    "copies and allows editing a future-provider key without known endpoints (can read all provider keys: %s)",
    async (canReadAllProviders) => {
      vi.mocked(useScopedCapabilities).mockReturnValue({
        data: [
          { resource: "llmProviderApiKey", action: "use", scope: "*" },
          ...(canReadAllProviders
            ? [{ resource: "llmProviderApiKey", action: "read", scope: "*" }]
            : []),
        ],
      } as unknown as ReturnType<typeof useScopedCapabilities>);
      mutateAsync.mockResolvedValueOnce({
        ...createdKey("standard", []),
        id: "vk-future-only",
        includeFutureProviders: true,
      });
      const user = userEvent.setup();
      renderDialog("standard", {
        parentableKeys: [],
        initialProviderApiKeys: [],
      });
      await pickAllOrganizationProviders(user);
      // Every shared provider is already in, so the picker offers no keys.
      await user.click(
        screen.getByRole("combobox", {
          name: "Add a model pool or auto router",
        }),
      );
      expect(
        await screen.findByText("Everything is already added."),
      ).toBeVisible();
      expect(screen.queryByRole("option")).not.toBeInTheDocument();
      await user.keyboard("{Escape}");
      await user.click(screen.getByRole("button", { name: "Create key" }));
      expect(mutateAsync).toHaveBeenCalledWith({
        data: expect.objectContaining({
          includeFutureProviders: true,
          providerApiKeys: [],
        }),
      });
      expect(screen.getByRole("button", { name: "Copy key" })).toBeVisible();
      await user.click(
        screen.getByRole("button", { name: "See how to use it" }),
      );
      expect(
        screen.getByText(
          canReadAllProviders
            ? /No providers are available/
            : /Couldn't check which endpoints/,
        ),
      ).toBeVisible();
      expect(screen.getByRole("link", { name: "Edit key" })).toHaveAttribute(
        "href",
        "/llm/proxy/virtual-keys?edit=vk-future-only",
      );
      expect(
        screen.queryByRole("radiogroup", { name: "Endpoint" }),
      ).not.toBeInTheDocument();
      expect(screen.queryByText("Base URL")).not.toBeInTheDocument();
    },
  );

  it("starts with every provider's primary key", async () => {
    const user = userEvent.setup();
    renderDialog("standard", {
      parentableKeys: SEVERAL_KEYS,
      initialProviderApiKeys: null,
    });

    const providers = screen.getByRole("region", { name: "Providers" });
    expect(providers).toHaveTextContent("Team key");
    expect(providers).toHaveTextContent("Zhipu key");
    await user.click(screen.getByRole("button", { name: "Create key" }));

    expect(mutateAsync).toHaveBeenCalledWith({
      data: expect.objectContaining({
        providerApiKeys: [
          { provider: "openai", providerApiKeyId: "openai-team" },
          { provider: "zhipuai", providerApiKeyId: "zhipu-key" },
        ],
      }),
    });
  });

  it("stops using a provider and adds it back from the picker", async () => {
    const user = userEvent.setup();
    renderDialog("standard", {
      parentableKeys: SEVERAL_KEYS,
      initialProviderApiKeys: null,
    });

    await user.click(screen.getByRole("button", { name: "Stop using OpenAI" }));
    await user.click(screen.getByRole("button", { name: "Create key" }));
    expect(mutateAsync).toHaveBeenLastCalledWith({
      data: expect.objectContaining({
        providerApiKeys: [
          { provider: "zhipuai", providerApiKeyId: "zhipu-key" },
        ],
      }),
    });

    await user.click(
      screen.getByRole("combobox", {
        name: "Add a provider, model pool or auto router",
      }),
    );
    // The picker adds the provider on the key picked.
    await user.click(
      await screen.findByRole("option", { name: /OpenAI\s*· Staging key/ }),
    );
    expect(screen.getByRole("region", { name: "Providers" })).toHaveTextContent(
      "Staging key",
    );
  });

  it("lists every key of a provider not yet added and hides them once one is", async () => {
    const user = userEvent.setup();
    renderDialog("standard", {
      parentableKeys: SEVERAL_KEYS,
      initialProviderApiKeys: null,
    });
    const picker = screen.getByRole("combobox", {
      name: "Add a provider, model pool or auto router",
    });

    // Both providers are listed, so only all providers is left to add.
    await user.click(picker);
    expect(
      await screen.findByRole("option", { name: /All organization providers/ }),
    ).toBeVisible();
    expect(screen.getAllByRole("option")).toHaveLength(1);
    await user.keyboard("{Escape}");

    // A provider with one key has nothing to switch to.
    expect(
      screen.queryByRole("combobox", { name: "Zhipu AI key" }),
    ).not.toBeInTheDocument();

    // A removed provider offers each of its keys again, under Providers.
    await user.click(screen.getByRole("button", { name: "Stop using OpenAI" }));
    await user.click(picker);
    expect(
      await screen.findByRole("option", { name: /OpenAI\s*· Team key/ }),
    ).toBeVisible();
    await user.click(
      screen.getByRole("option", { name: /OpenAI\s*· Staging key/ }),
    );
    await user.click(screen.getByRole("button", { name: "Create key" }));
    expect(mutateAsync).toHaveBeenLastCalledWith({
      data: expect.objectContaining({
        providerApiKeys: [
          { provider: "zhipuai", providerApiKeyId: "zhipu-key" },
          { provider: "openai", providerApiKeyId: "openai-staging" },
        ],
      }),
    });

    // Picking one key takes the whole provider out of the picker.
    await user.click(picker);
    await screen.findByRole("option", { name: /All organization providers/ });
    expect(screen.getAllByRole("option")).toHaveLength(1);
  });

  it("closes the picker after a pick and shows what was added", async () => {
    const user = userEvent.setup();
    vi.mocked(useHasPermissions).mockReturnValue({
      data: true,
    } as unknown as ReturnType<typeof useHasPermissions>);
    server.use(
      http.get("http://localhost:9000/api/model-pools", () =>
        HttpResponse.json([
          {
            id: "pool-1",
            name: "subscription-pool",
            virtualApiKeyIds: [],
            members: [
              {
                id: "member-1",
                provider: "github-copilot",
                modelId: "gpt-4.1",
                priority: 1,
                enabled: true,
              },
            ],
          },
        ]),
      ),
    );
    renderDialog("standard", {
      parentableKeys: SEVERAL_KEYS,
      initialProviderApiKeys: [],
    });

    const picker = screen.getByRole("combobox", {
      name: "Add a provider, model pool or auto router",
    });
    await user.click(picker);
    // Providers are offered key by key.
    await screen.findByRole("option", { name: /subscription-pool/ });
    expect(
      screen.getByRole("option", { name: /OpenAI\s*· Staging key/ }),
    ).toBeVisible();
    await user.click(
      screen.getByRole("option", { name: /OpenAI\s*· Team key/ }),
    );
    expect(picker).toHaveAttribute("aria-expanded", "false");
    expect(
      screen.getByRole("button", { name: "Stop using OpenAI" }),
    ).toBeVisible();

    // A pool lands in its own block, folded until opened.
    await user.click(picker);
    await user.click(
      await screen.findByRole("option", { name: /subscription-pool/ }),
    );
    const pools = screen.getByRole("region", { name: "Model pools" });
    expect(pools).not.toHaveTextContent("gpt-4.1");
    await user.click(
      screen.getByRole("button", { name: "Show subscription-pool details" }),
    );
    expect(pools).toHaveTextContent("gpt-4.1");

    // A provider with several keys switches between them in its row.
    expect(
      screen.getByRole("combobox", { name: "OpenAI key" }),
    ).toHaveTextContent("Team key");
  });

  it("switches a provider's key in its row and marks the primary one", async () => {
    const user = userEvent.setup();
    renderDialog("standard", {
      parentableKeys: SEVERAL_KEYS,
      initialProviderApiKeys: null,
    });
    const providers = screen.getByRole("region", { name: "Providers" });
    // Every primary key is marked, as in the picker.
    expect(within(providers).getAllByText("Primary")).toHaveLength(2);

    await user.click(screen.getByRole("combobox", { name: "OpenAI key" }));
    await user.click(
      await screen.findByRole("option", { name: /^Staging key/ }),
    );
    expect(
      screen.getByRole("combobox", { name: "OpenAI key" }),
    ).toHaveTextContent("Staging key");
    expect(within(providers).getAllByText("Primary")).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: "Create key" }));
    expect(mutateAsync).toHaveBeenLastCalledWith({
      data: expect.objectContaining({
        providerApiKeys: [
          { provider: "openai", providerApiKeyId: "openai-staging" },
          { provider: "zhipuai", providerApiKeyId: "zhipu-key" },
        ],
      }),
    });
  });

  it("picks several keys of a provider whose keys are separate endpoints", async () => {
    const user = userEvent.setup();
    renderDialog("standard", {
      parentableKeys: AZURE_KEYS,
      initialProviderApiKeys: null,
    });
    const keys = () =>
      screen.getByRole("combobox", { name: "Azure AI Foundry key" });
    expect(keys()).toHaveTextContent("Foundry 1P");

    // The picker still offers the provider's other keys.
    await user.click(
      screen.getByRole("combobox", {
        name: "Add a provider, model pool or auto router",
      }),
    );
    expect(
      screen.queryByRole("option", { name: /Azure AI Foundry\s*· Foundry 1P/ }),
    ).not.toBeInTheDocument();
    await user.click(
      await screen.findByRole("option", {
        name: /Azure AI Foundry\s*· Foundry 3P/,
      }),
    );
    expect(keys()).toHaveTextContent("2 keys: Foundry 1P, Foundry 3P");

    // The row adds and removes keys, and stays open between picks.
    await user.click(keys());
    await user.click(
      await screen.findByRole("option", { name: /^Foundry dev/ }),
    );
    expect(keys()).toHaveTextContent(
      "3 keys: Foundry 1P, Foundry 3P, Foundry dev",
    );
    await user.click(screen.getByRole("option", { name: /^Foundry 1P/ }));
    expect(keys()).toHaveTextContent("2 keys: Foundry 3P, Foundry dev");
    await user.keyboard("{Escape}");

    await user.click(screen.getByRole("button", { name: "Create key" }));
    expect(mutateAsync).toHaveBeenLastCalledWith({
      data: expect.objectContaining({
        providerApiKeys: [
          { provider: "azure", providerApiKeyId: "azure-3p" },
          { provider: "azure", providerApiKeyId: "azure-dev" },
        ],
      }),
    });
  });

  it("keeps a several-key provider's last key", async () => {
    const user = userEvent.setup();
    renderDialog("standard", {
      parentableKeys: AZURE_KEYS,
      initialProviderApiKeys: null,
    });
    const keys = screen.getByRole("combobox", { name: "Azure AI Foundry key" });
    await user.click(keys);
    await user.click(
      await screen.findByRole("option", { name: /^Foundry 1P/ }),
    );
    expect(keys).toHaveTextContent("Foundry 1P");
    expect(
      screen.getByRole("button", { name: "Stop using Azure AI Foundry" }),
    ).toBeVisible();
  });

  it("offers all organization providers only to someone who can use every provider key", async () => {
    const user = userEvent.setup();
    renderDialog("standard");
    await user.click(
      screen.getByRole("combobox", {
        name: "Add a provider, model pool or auto router",
      }),
    );
    const option = await screen.findByRole("option", {
      name: /All organization providers/,
    });
    expect(option).toHaveAttribute("aria-disabled", "true");
    expect(option).toHaveTextContent("Needs access to every provider key");
  });

  it("replaces the listed providers with all organization providers, and back", async () => {
    const user = userEvent.setup();
    vi.mocked(useScopedCapabilities).mockReturnValue({
      data: [{ resource: "llmProviderApiKey", action: "use", scope: "*" }],
    } as unknown as ReturnType<typeof useScopedCapabilities>);
    renderDialog("standard", {
      parentableKeys: SEVERAL_KEYS,
      initialProviderApiKeys: null,
    });
    await pickAllOrganizationProviders(user);
    const providers = screen.getByRole("region", { name: "Providers" });
    expect(providers).toHaveTextContent("All organization providers");
    expect(providers).not.toHaveTextContent("Team key");
    expect(
      screen.getByRole("combobox", { name: "Add a model pool or auto router" }),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Create key" }));
    expect(mutateAsync).toHaveBeenLastCalledWith({
      data: expect.objectContaining({
        includeFutureProviders: true,
        providerApiKeys: [],
      }),
    });

    await user.click(
      screen.getByRole("button", {
        name: "Stop using all organization providers",
      }),
    );
    expect(screen.getByText("No providers yet. Add one above.")).toBeVisible();
    expect(screen.getByRole("button", { name: "Create key" })).toBeDisabled();
  });

  it("shows the created key with Copy, and the connection guide on request", async () => {
    const user = userEvent.setup();
    const onOpenChange = vi.fn();
    mutateAsync.mockResolvedValue(
      createdKey("standard", [
        { provider: "openai", providerApiKeyId: "provider-key-1" },
      ]),
    );
    renderDialog("standard", { onOpenChange });
    await user.click(screen.getByRole("button", { name: "Create key" }));

    expect(
      await screen.findByRole("heading", { name: "Laptop key created" }),
    ).toBeVisible();
    expect(
      screen.getByText(
        "Use it in your app in place of a provider key. You can copy it again later from Virtual Keys.",
      ),
    ).toBeVisible();
    expect(screen.getByTestId("virtual-key-value")).toHaveTextContent(
      "arch_created",
    );
    expect(screen.getByRole("button", { name: "Copy key" })).toBeVisible();
    expect(screen.queryByText("Copy your key")).not.toBeInTheDocument();
    // Done closes; no corner close button competes with it.
    expect(
      screen.queryByRole("button", { name: "Close" }),
    ).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "See how to use it" }));
    expect(screen.getByText("Copy your key")).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "See how to use it" }),
    ).not.toBeInTheDocument();
  });

  it("says only the owner can copy a key created for someone else again", async () => {
    const user = userEvent.setup();
    vi.mocked(useScopedCapabilities).mockReturnValue({
      data: [{ resource: "llmVirtualKey", action: "update", scope: "*" }],
    } as unknown as ReturnType<typeof useScopedCapabilities>);
    mutateAsync.mockResolvedValue(
      createdKey("standard", [
        { provider: "openai", providerApiKeyId: "provider-key-1" },
      ]),
    );
    renderDialog("standard");
    await user.click(screen.getByRole("button", { name: "Key owner" }));
    await user.click(screen.getByRole("button", { name: "Create key" }));
    expect(mutateAsync).toHaveBeenCalledWith({
      data: expect.objectContaining({ ownerId: "u-other" }),
    });
    expect(
      await screen.findByText(
        "Use it in your app in place of a provider key. Its owner can copy it again later from Virtual Keys.",
      ),
    ).toBeVisible();
  });

  it("closes from the created view with Done", async () => {
    const user = userEvent.setup();
    const onOpenChange = vi.fn();
    mutateAsync.mockResolvedValue(createdKey("passthrough", []));
    renderDialog("passthrough", { onOpenChange });
    await user.type(screen.getByLabelText("Name"), "Laptop");
    await user.click(screen.getByRole("button", { name: "Create key" }));
    expect(
      await screen.findByText(
        "Send it alongside your own provider key so requests are attributed to you. You can copy it again later from Virtual Keys.",
      ),
    ).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Done" }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("shows a provider's several endpoint keys as one row", async () => {
    const user = userEvent.setup();
    renderDialog("standard", {
      parentableKeys: [
        { id: "ollama-a", name: "Laptop", provider: "ollama" },
        { id: "ollama-b", name: "GPU box", provider: "ollama" },
      ] as never[],
      initialProviderApiKeys: [
        { provider: "ollama", providerApiKeyId: "ollama-a" },
        { provider: "ollama", providerApiKeyId: "ollama-b" },
      ],
    });

    const providers = screen.getByRole("region", { name: "Providers" });
    expect(providers).toHaveTextContent("2 keys");
    expect(providers).toHaveTextContent("Laptop");
    expect(providers).toHaveTextContent("GPU box");
    await user.click(screen.getByRole("button", { name: "Create key" }));
    expect(mutateAsync).toHaveBeenLastCalledWith({
      data: expect.objectContaining({
        providerApiKeys: [
          { provider: "ollama", providerApiKeyId: "ollama-a" },
          { provider: "ollama", providerApiKeyId: "ollama-b" },
        ],
      }),
    });
  });

  it("blocks Create when no provider is used until one is picked", async () => {
    const user = userEvent.setup();
    renderDialog("standard", {
      parentableKeys: SEVERAL_KEYS,
      initialProviderApiKeys: [],
    });

    expect(screen.getByText("No providers yet. Add one above.")).toBeVisible();
    expect(screen.getByRole("button", { name: "Create key" })).toBeDisabled();
    await user.click(
      screen.getByRole("combobox", {
        name: "Add a provider, model pool or auto router",
      }),
    );
    await user.click(await screen.findByRole("option", { name: /^Zhipu AI/ }));
    expect(screen.getByRole("button", { name: "Create key" })).toBeEnabled();
  });

  it("hands off a standard key with a runnable request for the endpoint picked", async () => {
    const user = userEvent.setup();
    mutateAsync.mockResolvedValue(
      createdKey("standard", [
        { provider: "openai", providerApiKeyId: "openai-key" },
        { provider: "zhipuai", providerApiKeyId: "zhipu-key" },
      ]),
    );
    renderDialog("standard");
    await createAndOpenGuide(user);

    const dialog = await screen.findByTestId("virtual-key-create-dialog");
    expect(within(dialog).getByText("Copy your key")).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Connect" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "General" }),
    ).not.toBeInTheDocument();
    // The default model is linked to this key and gets a Responses example.
    expect(dialog).toHaveTextContent(
      "https://proxy.example.com/unified-model/responses",
    );
    expect(dialog).toHaveTextContent('"model": "openai:gpt-5.6-sol"');
    expect(dialog).not.toHaveTextContent("gpt-5.4-unmapped");

    await user.click(within(dialog).getByText("Native provider API"));
    expect(dialog).toHaveTextContent(
      "https://proxy.example.com/openai/responses",
    );
    expect(dialog).toHaveTextContent('"model": "gpt-5.6-sol"');
    expect(dialog).toHaveTextContent('"input": "Hello!"');
    expect(dialog).toHaveTextContent("Authorization: Bearer arch_created");
    expect(dialog).toHaveTextContent("NameLaptop");
    expect(dialog).toHaveTextContent("Visible toOnly you");
  });

  it("hands off a key on current and future providers with a request for its primary keys", async () => {
    const user = userEvent.setup();
    vi.mocked(useLlmProviderApiKeys).mockReturnValue({
      data: [
        { id: "openai-key", provider: "openai", isPrimary: true, userId: null },
      ],
    } as unknown as ReturnType<typeof useLlmProviderApiKeys>);
    mutateAsync.mockResolvedValue({
      ...createdKey("standard", []),
      includeFutureProviders: true,
    });
    renderDialog("standard");
    await createAndOpenGuide(user);

    const dialog = await screen.findByTestId("virtual-key-create-dialog");
    expect(dialog).toHaveTextContent('"model": "openai:gpt-5.6-sol"');
  });

  it("offers image-only mapped Azure deployments with generation and multipart edit examples", async () => {
    const user = userEvent.setup();
    vi.mocked(useModelsWithApiKeys).mockReturnValue({
      isPending: false,
      data: [
        {
          modelId: "studio-images",
          provider: "azure",
          isBest: true,
          apiKeys: [{ id: "azure-key" }],
          ignored: false,
          embeddingDimensions: null,
          inputModalities: ["text", "image"],
          outputModalities: ["image"],
          supportedEndpoints: null,
        },
      ],
    } as unknown as ReturnType<typeof useModelsWithApiKeys>);
    mutateAsync.mockResolvedValue(
      createdKey("standard", [
        { provider: "azure", providerApiKeyId: "azure-key" },
      ]),
    );
    renderDialog("standard");
    await createAndOpenGuide(user);
    const dialog = await screen.findByTestId("virtual-key-create-dialog");
    expect(dialog).not.toHaveTextContent("/unified-model/images");
    expect(dialog).toHaveTextContent(
      "Choose the native provider API for image generation examples.",
    );
    await user.click(within(dialog).getByText("Native provider API"));
    expect(dialog).toHaveTextContent(
      "https://proxy.example.com/azure/images/generations",
    );
    expect(dialog).toHaveTextContent('"model": "studio-images"');
    expect(dialog).not.toHaveTextContent('"messages"');
    await user.click(within(dialog).getByLabelText("Image operation"));
    await user.click(screen.getByRole("option", { name: "Edit an image" }));
    expect(dialog).toHaveTextContent(
      "https://proxy.example.com/azure/images/edits",
    );
    expect(dialog).toHaveTextContent("image[]=@edit.png");
    expect(dialog).toHaveTextContent("Authorization: Bearer arch_created");
    expect(dialog).toHaveTextContent("Save your input image as edit.png");
    expect(dialog).not.toHaveTextContent("Content-Type: application/json");
  });

  it("uses a Copilot model's published Responses endpoint in the native example", async () => {
    const user = userEvent.setup();
    vi.mocked(useModelsWithApiKeys).mockReturnValue({
      isPending: false,
      data: [
        {
          modelId: "gpt-5.4-codex",
          provider: "github-copilot",
          isBest: true,
          apiKeys: [{ id: "copilot-key" }],
          ignored: false,
          embeddingDimensions: null,
          inputModalities: null,
          outputModalities: null,
          supportedEndpoints: ["/responses"],
        },
      ],
    } as unknown as ReturnType<typeof useModelsWithApiKeys>);
    mutateAsync.mockResolvedValue(
      createdKey("standard", [
        { provider: "github-copilot", providerApiKeyId: "copilot-key" },
      ]),
    );
    renderDialog("standard");
    await createAndOpenGuide(user);

    const dialog = await screen.findByTestId("virtual-key-create-dialog");
    await user.click(within(dialog).getByText("Native provider API"));
    expect(dialog).toHaveTextContent(
      "https://proxy.example.com/github-copilot/responses",
    );
    expect(dialog).toHaveTextContent('"model": "gpt-5.4-codex"');
  });

  it("offers only native routes to a passthrough key and keeps the caller's provider key", async () => {
    const user = userEvent.setup();
    mutateAsync.mockResolvedValue(createdKey("passthrough", []));
    renderDialog("passthrough");
    await user.type(screen.getByLabelText("Name"), "Laptop");
    await createAndOpenGuide(user);

    const dialog = await screen.findByTestId("virtual-key-create-dialog");
    expect(
      within(dialog).getByRole("radio", { name: /Unified Model API/ }),
    ).toBeDisabled();
    expect(dialog).toHaveTextContent("Authorization: Bearer $OPENAI_API_KEY");
    expect(dialog).toHaveTextContent("X-Archestra-Virtual-Key: arch_created");
  });

  it("makes the creator the owner and hides the owner field from members", async () => {
    const user = userEvent.setup();
    renderDialog("standard", {
      existingKeys: [
        { authorId: "u-self", keyType: "standard" },
        { authorId: "u-bob", keyType: "standard" },
      ],
    });

    // Only the creator's own keys count toward the generated name.
    expect(screen.getByLabelText("Name")).toHaveValue(
      "Self Admin's virtual key (2)",
    );
    expect(screen.queryByLabelText("Owner")).not.toBeInTheDocument();
    await createAndOpenGuide(user);

    expect(mutateAsync).toHaveBeenCalledWith({
      data: expect.not.objectContaining({ ownerId: expect.anything() }),
    });
  });

  it("creates keys for the current user without an owner selector", async () => {
    const user = userEvent.setup();
    renderDialog("standard");
    expect(screen.queryByLabelText("Owner")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Create key" }));
    expect(mutateAsync.mock.calls[0]?.[0].data).not.toHaveProperty("ownerId");
  });
});

/** Creates the key, then opens the connection guide from the created view. */
async function createAndOpenGuide(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: "Create key" }));
  await user.click(
    await screen.findByRole("button", { name: "See how to use it" }),
  );
}

async function pickAllOrganizationProviders(
  user: ReturnType<typeof userEvent.setup>,
) {
  await user.click(
    screen.getByRole("combobox", {
      name: "Add a provider, model pool or auto router",
    }),
  );
  await user.click(
    await screen.findByRole("option", { name: /All organization providers/ }),
  );
}

const AZURE_KEYS = [
  { id: "azure-1p", name: "Foundry 1P", provider: "azure", isPrimary: true },
  { id: "azure-3p", name: "Foundry 3P", provider: "azure", isPrimary: false },
  { id: "azure-dev", name: "Foundry dev", provider: "azure", isPrimary: false },
] as never[];

const SEVERAL_KEYS = [
  {
    id: "openai-staging",
    name: "Staging key",
    provider: "openai",
    isPrimary: false,
  },
  {
    id: "openai-team",
    name: "Team key",
    provider: "openai",
    isPrimary: true,
  },
  { id: "zhipu-key", name: "Zhipu key", provider: "zhipuai", isPrimary: true },
] as never[];

function createdKey(
  keyType: "standard" | "passthrough",
  providerApiKeys: Array<{ provider: string; providerApiKeyId: string }>,
) {
  return {
    value: "arch_created",
    name: "Laptop",
    keyType,
    scope: "personal",
    authorId: "u-self",
    authorName: "Self Admin",
    teams: [],
    expiresAt: null,
    providerApiKeys: providerApiKeys.map((mapping) => ({
      ...mapping,
      providerApiKeyName: mapping.provider,
    })),
  };
}

function renderDialog(
  keyType: "standard" | "passthrough",
  options: {
    onOpenChange?: (open: boolean) => void;
    existingKeys?: Array<{
      authorId: string;
      keyType: "standard" | "passthrough";
    }>;
    parentableKeys?: never[];
    /** null starts from every provider's primary key. */
    initialProviderApiKeys?: Array<{
      provider: "openai" | "zhipuai" | "ollama";
      providerApiKeyId: string;
    }> | null;
  } = {},
) {
  // The permissions section reads the role and team catalog through queries.
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <CreateVirtualKeyDialog
        open
        onOpenChange={options.onOpenChange ?? vi.fn()}
        keyType={keyType}
        parentableKeys={
          options.parentableKeys ?? [
            {
              id: "provider-key-1",
              name: "Main OpenAI",
              provider: "openai",
            } as never,
          ]
        }
        initialProviderApiKeys={
          options.initialProviderApiKeys === null
            ? undefined
            : (options.initialProviderApiKeys ??
              (keyType === "standard"
                ? [{ provider: "openai", providerApiKeyId: "provider-key-1" }]
                : undefined))
        }
        connectionBaseUrl="https://proxy.example.com"
        defaultExpirationSeconds={null}
        currentUser={{ id: "u-self", name: "Self Admin" }}
        existingKeys={
          (options.existingKeys ?? [
            {
              authorId: "u-self",
              keyType,
            },
          ]) as never[]
        }
      />
    </QueryClientProvider>,
  );
}
