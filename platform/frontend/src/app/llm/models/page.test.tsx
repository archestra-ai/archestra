import { archestraApiClient, type archestraApiTypes } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { toast } from "sonner";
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
import { useHasPermissions, useSession } from "@/lib/auth/auth.query";
import { useFeature, useProviderBaseUrls } from "@/lib/config/config.query";
import { useAppName } from "@/lib/hooks/use-app-name";
import { usePathname, useRouter, useSearchParams } from "@/lib/navigation";
import { useOrganization } from "@/lib/organization.query";
import { useAssignableTeams, useTeams } from "@/lib/teams/team.query";
import ModelsPage from "./page";

const API_ORIGIN = "http://localhost:9000";

const providerKey = {
  id: "provider-key-1",
  organizationId: "organization-1",
  name: "Anthropic",
  provider: "anthropic",
  secretId: "secret-1",
  scope: "personal",
  userId: "user-1",
  teamId: null,
  baseUrl: null,
  inferenceBaseUrl: null,
  extraHeaders: null,
  isSystem: false,
  isPrimary: false,
  createdAt: "2026-08-27T12:00:00.000Z",
  updatedAt: "2026-08-27T12:00:00.000Z",
  createdBy: null,
  createdByServiceAccountId: null,
} satisfies archestraApiTypes.CreateLlmProviderApiKeyResponses["200"];

const model = {
  id: "model-1",
  externalId: "claude-test",
  provider: "anthropic",
  modelId: "claude-test",
  description: null,
  contextLength: 200_000,
  outputLength: 8_192,
  customContextLength: null,
  customOutputLength: null,
  inputModalities: ["text"],
  outputModalities: ["text"],
  supportsToolCalling: true,
  supportsReasoningEffort: false,
  supportedEndpoints: null,
  supportedReasoningEfforts: null,
  promptPricePerToken: null,
  completionPricePerToken: null,
  cacheReadPricePerToken: null,
  cacheWritePricePerToken: null,
  customPricePerMillionInput: null,
  customPricePerMillionOutput: null,
  customPricePerMillionCacheRead: null,
  customPricePerMillionCacheWrite: null,
  ignored: false,
  embeddingDimensions: null,
  defaultParameters: null,
  configuredParameters: null,
  discoveredViaLlmProxy: false,
  lastSyncedAt: "2026-08-27T12:00:00.000Z",
  createdAt: "2026-08-27T12:00:00.000Z",
  updatedAt: "2026-08-27T12:00:00.000Z",
  isBest: true,
  apiKeys: [
    {
      id: providerKey.id,
      name: providerKey.name,
      provider: providerKey.provider,
      scope: providerKey.scope,
      isSystem: false,
    },
  ],
  teams: [],
  users: [],
  pricePerMillionInput: "3",
  pricePerMillionOutput: "15",
  isCustomPrice: false,
  priceSource: "models_dev",
  pricePerMillionCacheRead: null,
  pricePerMillionCacheWrite: null,
  syncedLongContextPricing: null,
  longContextThreshold: null,
  longContextPricePerMillionInput: null,
  longContextPricePerMillionOutput: null,
  longContextPricePerMillionCacheRead: null,
  longContextPricePerMillionCacheWrite: null,
  cachePriceSource: "models_dev",
  mediaPricing: null,
  isFree: false,
  effectiveContextLength: 200_000,
  embeddingClientImageCapable: null,
  labels: [],
} satisfies archestraApiTypes.GetModelsWithApiKeysResponses["200"][number];

let keyCreated = false;
let modelRequests = 0;
const routerPush = vi.fn();

const server = setupServer(
  http.get(`${API_ORIGIN}/api/resource-permissions/llmModel/:id/subjects`, () =>
    HttpResponse.json([]),
  ),
  http.get(`${API_ORIGIN}/api/llm-provider-models/labels/keys`, () =>
    HttpResponse.json([]),
  ),
  http.get(`${API_ORIGIN}/api/llm-models/:modelId/cost-backfill`, () =>
    HttpResponse.json(null),
  ),
  http.post(`${API_ORIGIN}/api/llm-models/:modelId/cost-backfill/preview`, () =>
    HttpResponse.json({
      availability: "available",
      instancePriced: false,
      days: [],
      window: null,
    } satisfies archestraApiTypes.PreviewModelCostBackfillResponses["200"]),
  ),
  http.get(`${API_ORIGIN}/api/llm-models`, () => {
    modelRequests += 1;
    return HttpResponse.json(keyCreated ? [model] : []);
  }),
  http.get(`${API_ORIGIN}/api/llm-provider-api-keys`, () =>
    HttpResponse.json(keyCreated ? [providerKey] : []),
  ),
  http.post(`${API_ORIGIN}/api/llm-provider-api-keys`, () => {
    keyCreated = true;
    return HttpResponse.json(providerKey);
  }),
);

vi.mock("@/lib/navigation");
vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/config/config.query");
vi.mock("@/lib/hooks/use-app-name");
vi.mock("@/lib/organization.query");
vi.mock("@/lib/teams/team.query");
vi.mock("sonner");

vi.mock("@/components/image", () => ({
  default: ({
    alt,
    ...props
  }: React.ImgHTMLAttributes<HTMLImageElement> & { alt: string }) => (
    <img alt={alt} {...props} />
  ),
}));

beforeAll(() => {
  server.listen({ onUnhandledRequest: "error" });
  archestraApiClient.setConfig({ baseUrl: API_ORIGIN });
});

beforeEach(() => {
  vi.clearAllMocks();
  keyCreated = false;
  modelRequests = 0;
  vi.mocked(usePathname).mockReturnValue("/llm/models");
  vi.mocked(useRouter).mockReturnValue({
    push: routerPush,
    replace: vi.fn(),
  } as unknown as ReturnType<typeof useRouter>);
  vi.mocked(useSearchParams).mockReturnValue(
    new URLSearchParams() as unknown as ReturnType<typeof useSearchParams>,
  );
  vi.mocked(useHasPermissions).mockReturnValue({
    data: false,
    isPending: false,
  } as unknown as ReturnType<typeof useHasPermissions>);
  vi.mocked(useSession).mockReturnValue({
    data: null,
  } as unknown as ReturnType<typeof useSession>);
  vi.mocked(useFeature).mockReturnValue(false);
  vi.mocked(useProviderBaseUrls).mockReturnValue({
    data: {},
  } as ReturnType<typeof useProviderBaseUrls>);
  vi.mocked(useAppName).mockReturnValue("Archestra");
  vi.mocked(useOrganization).mockReturnValue({
    data: null,
  } as unknown as ReturnType<typeof useOrganization>);
  vi.mocked(useAssignableTeams).mockReturnValue({
    data: [],
  } as unknown as ReturnType<typeof useAssignableTeams>);
  vi.mocked(useTeams).mockReturnValue({
    data: [],
  } as unknown as ReturnType<typeof useTeams>);
});

afterEach(() => server.resetHandlers());

afterAll(() => {
  server.close();
  archestraApiClient.setConfig({ baseUrl: "" });
});

describe("ModelsPage", () => {
  it("confirms deletion, refreshes the list, and leaves the model visible after a refusal", async () => {
    keyCreated = true;
    vi.mocked(useHasPermissions).mockReturnValue({
      data: true,
      isPending: false,
    } as ReturnType<typeof useHasPermissions>);
    let deleted = false;
    let refuse = true;
    let deletes = 0;
    server.use(
      http.get(`${API_ORIGIN}/api/llm-models`, () =>
        HttpResponse.json(deleted ? [] : [model]),
      ),
      http.delete(`${API_ORIGIN}/api/llm-models/${model.id}`, () => {
        deletes++;
        if (refuse)
          return HttpResponse.json(
            {
              error: {
                message:
                  "This model is used by a model pool. Remove that reference before deleting it.",
                type: "api_conflict_error",
              },
            },
            { status: 409 },
          );
        deleted = true;
        return HttpResponse.json({ success: true });
      }),
    );
    const user = userEvent.setup();
    renderPage();
    await user.click(
      await screen.findByRole(
        "button",
        {
          name: `More actions ${model.modelId}`,
        },
        { timeout: 5000 },
      ),
    );
    await user.click(screen.getByRole("menuitem", { name: "Delete" }));
    const dialog = screen.getByRole("dialog", { name: "Delete model" });
    expect(dialog).toHaveTextContent("Recorded requests and spend will remain");
    expect(dialog).toHaveTextContent(
      "Only unconfigured entries observed in requests can be removed",
    );
    expect(deletes).toBe(0);
    await user.click(within(dialog).getByRole("button", { name: "Delete" }));
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        expect.stringContaining("model pool"),
        expect.any(Object),
      ),
    );
    expect(screen.getByRole("dialog", { name: "Delete model" })).toBeVisible();
    expect(toast.success).not.toHaveBeenCalled();
    refuse = false;
    await user.click(within(dialog).getByRole("button", { name: "Delete" }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: `Edit ${model.modelId}` }),
      ).not.toBeInTheDocument(),
    );
    expect(toast.success).toHaveBeenCalledWith("Model deleted");
  });

  it("disables deletion without global model management permission", async () => {
    keyCreated = true;
    const user = userEvent.setup();
    renderPage();
    await user.click(
      await screen.findByRole(
        "button",
        {
          name: `More actions ${model.modelId}`,
        },
        { timeout: 5000 },
      ),
    );
    const action = screen.getByRole("menuitem", { name: "Delete" });
    expect(action).toHaveAttribute("aria-disabled", "true");
    await user.click(action);
    expect(
      screen.queryByRole("dialog", { name: "Delete model" }),
    ).not.toBeInTheDocument();
  });

  it("round-trips precise price defaults while setting and resetting unknown cache prices", async () => {
    keyCreated = true;
    vi.mocked(useHasPermissions).mockReturnValue({
      data: true,
      isPending: false,
    } as unknown as ReturnType<typeof useHasPermissions>);
    // The API schema allows null; the generated client currently omits it.
    type PricingModel =
      archestraApiTypes.GetModelsWithApiKeysResponses["200"][number];
    let currentModel: Omit<PricingModel, "cachePriceSource"> & {
      cachePriceSource: PricingModel["cachePriceSource"] | null;
    } = {
      ...model,
      cachePriceSource: null,
      customPricePerMillionInput: "2.50000000",
      customPricePerMillionOutput: "0.00600000",
      longContextThreshold: 200_000,
      longContextPricePerMillionInput: "10.00000000",
      longContextPricePerMillionOutput: "99999999.98999998",
      longContextPricePerMillionCacheRead: "0.00000001",
      longContextPricePerMillionCacheWrite: "0.00000000",
    };
    const updates: archestraApiTypes.UpdateModelData["body"][] = [];
    server.use(
      http.get(`${API_ORIGIN}/api/llm-models`, () =>
        HttpResponse.json([currentModel]),
      ),
      http.get(`${API_ORIGIN}/api/llm-provider-models/labels/keys`, () =>
        HttpResponse.json([]),
      ),
      http.get(
        `${API_ORIGIN}/api/resource-permissions/llmModel/${model.id}`,
        () =>
          HttpResponse.json({
            resource: "llmModel",
            scope: model.id,
            name: model.modelId,
            ownerId: null,
            revision: 1,
            grants: [],
            inheritedGrants: [],
            effectiveActions: ["read", "update", "manage-permissions"],
            canShareOrganizationWide: true,
            actorSubjects: [],
          } satisfies archestraApiTypes.GetResourcePermissionsResponses["200"]),
      ),
      http.patch(
        `${API_ORIGIN}/api/llm-models/${model.id}`,
        async ({ request }) => {
          const body =
            (await request.json()) as archestraApiTypes.UpdateModelData["body"];
          updates.push(body);
          currentModel = {
            ...currentModel,
            ...body,
            // The API returns custom rates padded to the database scale.
            customPricePerMillionCacheRead:
              body.customPricePerMillionCacheRead === null
                ? null
                : "0.25000000",
            customPricePerMillionCacheWrite:
              body.customPricePerMillionCacheWrite === null
                ? null
                : "0.00000000",
            cachePriceSource:
              body.customPricePerMillionCacheRead !== null ||
              body.customPricePerMillionCacheWrite !== null
                ? "custom"
                : null,
          };
          return HttpResponse.json(currentModel);
        },
      ),
    );
    const user = userEvent.setup();
    renderPage();
    // The model row and its edit permission resolve independently.
    await user.click(
      await screen.findByRole(
        "button",
        { name: `Edit ${model.modelId}` },
        { timeout: 5000 },
      ),
    );
    await user.click(screen.getByRole("button", { name: "Pricing" }));
    expect(screen.getByLabelText("Input")).toHaveValue("2.50");
    expect(screen.getByLabelText("Output")).toHaveValue("0.006");
    expect(screen.getByLabelText("Long input")).toHaveValue("10.00");
    expect(screen.getByLabelText("Long output")).toHaveValue(
      "99999999.98999998",
    );
    expect(screen.getByLabelText("Long cache read")).toHaveValue("0.00000001");
    expect(screen.getByLabelText("Long cache write")).toHaveValue("0.00");
    expect(updates).toHaveLength(0);
    expect(screen.getByLabelText("Cache read")).toHaveValue("");
    expect(screen.getByLabelText("Cache write")).toHaveValue("");
    await user.type(screen.getByLabelText("Cache read"), "0,25");
    await user.type(screen.getByLabelText("Cache write"), "0");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    expect(
      await screen.findByTestId("edit-model-form-errors"),
    ).toHaveTextContent(
      "Enter a decimal number between 0 and 99999999.99 (use a dot)",
    );
    expect(updates).toHaveLength(0);
    await user.clear(screen.getByLabelText("Cache read"));
    await user.type(screen.getByLabelText("Cache read"), "0.25");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() =>
      expect(updates).toEqual([
        expect.objectContaining({
          customPricePerMillionInput: "2.50",
          customPricePerMillionOutput: "0.006",
          customPricePerMillionCacheRead: "0.25",
          customPricePerMillionCacheWrite: "0",
          longContextPricePerMillionInput: "10.00",
          longContextPricePerMillionOutput: "99999999.98999998",
          longContextPricePerMillionCacheRead: "0.00000001",
          longContextPricePerMillionCacheWrite: "0.00",
        }),
      ]),
    );
    await waitFor(() =>
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
    );
    await user.click(
      await screen.findByRole(
        "button",
        { name: `Edit ${model.modelId}` },
        { timeout: 5000 },
      ),
    );
    await user.click(screen.getByRole("button", { name: "Pricing" }));
    expect(screen.getByLabelText("Cache read")).toHaveValue("0.25");
    expect(screen.getByLabelText("Cache write")).toHaveValue("0.00");
    await user.click(screen.getByRole("button", { name: "Reset" }));
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(updates).toHaveLength(2));
    expect(updates[1]).toEqual(
      expect.objectContaining({
        customPricePerMillionCacheRead: null,
        customPricePerMillionCacheWrite: null,
      }),
    );
  });

  it("saves long-context pricing only as a complete set", async () => {
    keyCreated = true;
    vi.mocked(useHasPermissions).mockReturnValue({
      data: true,
      isPending: false,
    } as unknown as ReturnType<typeof useHasPermissions>);
    const updates: archestraApiTypes.UpdateModelData["body"][] = [];
    server.use(
      http.get(`${API_ORIGIN}/api/llm-provider-models/labels/keys`, () =>
        HttpResponse.json([]),
      ),
      http.get(
        `${API_ORIGIN}/api/resource-permissions/llmModel/${model.id}`,
        () =>
          HttpResponse.json({
            resource: "llmModel",
            scope: model.id,
            name: model.modelId,
            ownerId: null,
            revision: 1,
            grants: [],
            inheritedGrants: [],
            effectiveActions: ["read", "update", "manage-permissions"],
            canShareOrganizationWide: true,
            actorSubjects: [],
          } satisfies archestraApiTypes.GetResourcePermissionsResponses["200"]),
      ),
      http.patch(
        `${API_ORIGIN}/api/llm-models/${model.id}`,
        async ({ request }) => {
          const body =
            (await request.json()) as archestraApiTypes.UpdateModelData["body"];
          updates.push(body);
          return HttpResponse.json({ ...model, ...body });
        },
      ),
    );
    const user = userEvent.setup();
    renderPage();
    await user.click(
      await screen.findByRole(
        "button",
        { name: `Edit ${model.modelId}` },
        { timeout: 5000 },
      ),
    );
    await user.click(screen.getByRole("button", { name: "Pricing" }));
    await user.type(screen.getByLabelText("Above prompt tokens"), "200000");
    await user.type(screen.getByLabelText("Long input"), "6");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    expect(
      await screen.findByTestId("edit-model-form-errors"),
    ).toHaveTextContent(
      "Set the threshold and all four long-context prices, or leave all empty",
    );
    expect(updates).toHaveLength(0);

    await user.type(screen.getByLabelText("Long output"), "22.5");
    await user.type(screen.getByLabelText("Long cache read"), "0.6");
    await user.type(screen.getByLabelText("Long cache write"), "7.5");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() =>
      expect(updates).toEqual([
        expect.objectContaining({
          longContextThreshold: 200_000,
          longContextPricePerMillionInput: "6",
          longContextPricePerMillionOutput: "22.5",
          longContextPricePerMillionCacheRead: "0.6",
          longContextPricePerMillionCacheWrite: "7.5",
        }),
      ]),
    );
  });

  it("shows synced tiers without turning inherited prices into overrides", async () => {
    keyCreated = true;
    vi.mocked(useHasPermissions).mockReturnValue({
      data: true,
      isPending: false,
    } as unknown as ReturnType<typeof useHasPermissions>);
    const updates: archestraApiTypes.UpdateModelData["body"][] = [];
    server.use(
      http.get(`${API_ORIGIN}/api/llm-models`, () =>
        HttpResponse.json([
          {
            ...model,
            syncedLongContextPricing: {
              threshold: 272000,
              pricePerMillionInput: "4",
              pricePerMillionOutput: "18",
              pricePerMillionCacheRead: "0.4",
              pricePerMillionCacheWrite: null,
            },
          },
        ]),
      ),
      http.get(`${API_ORIGIN}/api/llm-provider-models/labels/keys`, () =>
        HttpResponse.json([]),
      ),
      http.get(
        `${API_ORIGIN}/api/resource-permissions/llmModel/${model.id}`,
        () =>
          HttpResponse.json({
            resource: "llmModel",
            scope: model.id,
            name: model.modelId,
            ownerId: null,
            revision: 1,
            grants: [],
            inheritedGrants: [],
            effectiveActions: ["read", "update", "manage-permissions"],
            canShareOrganizationWide: true,
            actorSubjects: [],
          } satisfies archestraApiTypes.GetResourcePermissionsResponses["200"]),
      ),
      http.patch(
        `${API_ORIGIN}/api/llm-models/${model.id}`,
        async ({ request }) => {
          const body =
            (await request.json()) as archestraApiTypes.UpdateModelData["body"];
          updates.push(body);
          return HttpResponse.json({ ...model, ...body });
        },
      ),
    );
    const user = userEvent.setup();
    renderPage();
    expect(await screen.findByText(/Synced tier above/)).toHaveTextContent(
      "272,000",
    );
    await user.click(
      await screen.findByRole(
        "button",
        { name: `Edit ${model.modelId}` },
        { timeout: 5000 },
      ),
    );
    await user.click(screen.getByRole("button", { name: "Pricing" }));
    expect(screen.getByLabelText("Above prompt tokens")).toHaveValue("");
    expect(screen.getByLabelText("Above prompt tokens")).toHaveAttribute(
      "placeholder",
      "272,000",
    );
    expect(screen.getByLabelText("Long input")).toHaveValue("");
    expect(screen.getByLabelText("Long input")).toHaveAttribute(
      "placeholder",
      "4.00",
    );
    expect(screen.getByLabelText("Long cache write")).toHaveAttribute(
      "placeholder",
      "Not reported",
    );
    await user.type(screen.getByLabelText("Long input"), "6");
    await user.click(screen.getByRole("button", { name: "Use synced tier" }));
    expect(screen.getByLabelText("Long input")).toHaveValue("");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(updates).toHaveLength(1));
    expect(updates[0]).toEqual(
      expect.objectContaining({
        longContextThreshold: null,
        longContextPricePerMillionInput: null,
        longContextPricePerMillionOutput: null,
        longContextPricePerMillionCacheRead: null,
        longContextPricePerMillionCacheWrite: null,
      }),
    );
    expect(updates[0]).not.toHaveProperty("syncedLongContextPricing");
  });

  it("opens model permissions through Edit without a duplicate row action", async () => {
    keyCreated = true;
    vi.mocked(useHasPermissions).mockReturnValue({
      data: true,
      isPending: false,
    } as unknown as ReturnType<typeof useHasPermissions>);
    server.use(
      http.get(`${API_ORIGIN}/api/llm-provider-models/labels/keys`, () =>
        HttpResponse.json([]),
      ),
      http.get(
        `${API_ORIGIN}/api/resource-permissions/llmModel/${model.id}`,
        () =>
          HttpResponse.json({
            resource: "llmModel",
            scope: model.id,
            name: model.modelId,
            ownerId: null,
            revision: 1,
            grants: [],
            inheritedGrants: [],
            effectiveActions: ["read", "update", "manage-permissions"],
            canShareOrganizationWide: true,
            actorSubjects: [],
          } satisfies archestraApiTypes.GetResourcePermissionsResponses["200"]),
      ),
    );
    const user = userEvent.setup();
    renderPage();

    await screen.findByText(model.modelId);
    expect(
      screen.queryByRole("button", { name: `Permissions ${model.modelId}` }),
    ).not.toBeInTheDocument();
    await user.click(
      screen.getByRole("button", { name: `Edit ${model.modelId}` }),
    );
    const dialog = screen.getByRole("dialog");
    // Access sits on the dialog's first page, not behind a tab of its own.
    expect(
      within(dialog).queryByRole("button", { name: "Permissions" }),
    ).not.toBeInTheDocument();
    expect(
      await within(dialog).findByRole("combobox", { name: "Add access" }),
    ).toBeVisible();
  });

  it("shows actionable database guidance when loading models fails", async () => {
    server.use(
      http.get(`${API_ORIGIN}/api/llm-models`, () =>
        HttpResponse.json(
          {
            error: {
              message:
                "Database storage is full. Ask an administrator to free or expand it.",
              type: "api_service_unavailable_error",
            },
          },
          { status: 503 },
        ),
      ),
    );

    renderPage();

    expect(await screen.findByText("Couldn't load your models")).toBeVisible();
    expect(
      screen.getByText(
        "Database storage is full. Ask an administrator to free or expand it.",
      ),
    ).toBeVisible();
  });

  it("reports partial refresh failures and updates the persistent reconnect state", async () => {
    vi.mocked(useHasPermissions).mockReturnValue({
      data: true,
      isPending: false,
    } as unknown as ReturnType<typeof useHasPermissions>);
    keyCreated = true;
    let rejected = false;
    server.use(
      http.get(`${API_ORIGIN}/api/llm-provider-api-keys`, () =>
        HttpResponse.json([
          {
            ...providerKey,
            provider: "openai",
            subscriptionKind: "chatgpt",
            requiresReauthentication: rejected,
          },
        ]),
      ),
      http.post(`${API_ORIGIN}/api/llm-models/sync`, () => {
        rejected = true;
        return HttpResponse.json({
          success: false,
          failures: [
            {
              apiKeyId: providerKey.id,
              name: providerKey.name,
              provider: providerKey.provider,
              requiresReauthentication: true,
            },
          ],
        });
      }),
    );
    const user = userEvent.setup();
    renderPage();
    await screen.findByText(model.modelId);
    await user.click(screen.getByRole("button", { name: "Refresh models" }));
    expect(
      await screen.findByText("Some models could not be refreshed"),
    ).toBeVisible();
    expect(
      await screen.findByRole("button", { name: "Reconnect" }),
    ).toBeVisible();
    expect(screen.getByText(model.modelId)).toBeVisible();
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalled();
  });

  it.each([
    ["openai", "chatgpt", "ChatGPT", "Sign in with ChatGPT"],
    [
      "github-copilot",
      "github-copilot",
      "GitHub Copilot",
      "Sign in with GitHub",
    ],
    [
      "microsoft-365-copilot",
      "microsoft-365-copilot",
      "Microsoft 365 Copilot",
      "Sign in with Microsoft",
    ],
    ["xai", "x-premium", "SuperGrok", "Sign in with Grok"],
  ])(
    "opens %s reconnect in place",
    async (provider, subscriptionKind, name, signInLabel) => {
      keyCreated = true;
      server.use(
        http.get(`${API_ORIGIN}/api/llm-provider-api-keys`, () =>
          HttpResponse.json([
            {
              ...providerKey,
              provider,
              subscriptionKind,
              name,
              requiresReauthentication: true,
            },
          ]),
        ),
      );
      const user = userEvent.setup();
      renderPage();
      await user.click(
        await screen.findByRole("button", { name: "Reconnect" }),
      );
      expect(
        await screen.findByRole("heading", { name: `Reconnect ${name}` }),
      ).toBeVisible();
      expect(screen.getByRole("button", { name: signInLabel })).toBeVisible();
      expect(screen.queryByText("Advanced settings")).not.toBeInTheDocument();
      expect(routerPush).not.toHaveBeenCalled();
    },
  );

  it("adds a provider key from the empty state and loads its models", async () => {
    const user = userEvent.setup();
    renderPage();

    await user.click(
      await screen.findByRole("button", { name: "Add API key" }),
    );
    expect(screen.getByRole("heading", { name: "Add API key" })).toBeVisible();

    await user.type(screen.getByLabelText("API key"), "test-api-key");
    await user.click(screen.getByRole("button", { name: "Test & create" }));

    expect(await screen.findByText(model.modelId)).toBeVisible();
    await waitFor(() => expect(modelRequests).toBeGreaterThanOrEqual(2));
    expect(
      screen.queryByRole("button", { name: "Add API key" }),
    ).not.toBeInTheDocument();
  });

  it("returns to the first page when a filter is chosen on a later page", async () => {
    // The page number used to live inside the table: a filter chosen on page
    // 18 left it there, and the table pulled it back to the result's last
    // page. The filter now drops the page from the URL it writes.
    keyCreated = true;
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams("page=3&pageSize=10") as unknown as ReturnType<
        typeof useSearchParams
      >,
    );
    // jsdom has no layout; the key list scrolls its selection into view.
    Element.prototype.scrollIntoView = vi.fn();
    const user = userEvent.setup();
    renderPage();

    await user.click(
      await screen.findByRole("button", { name: /All provider API keys/ }),
    );
    await user.click(
      await screen.findByRole("option", { name: providerKey.name }),
    );

    expect(routerPush).toHaveBeenLastCalledWith(
      `/llm/models?pageSize=10&apiKey=${providerKey.id}`,
      { scroll: false },
    );
  });

  it("keeps the page of the models list in the URL", async () => {
    keyCreated = true;
    server.use(
      http.get(`${API_ORIGIN}/api/llm-models`, () =>
        HttpResponse.json(
          Array.from({ length: 25 }, (_, index) => ({
            ...model,
            id: `model-${index}`,
            modelId: `claude-test-${String(index).padStart(2, "0")}`,
          })),
        ),
      ),
    );
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("claude-test-00");

    await user.click(
      screen.getAllByRole("button", { name: "Go to next page" })[0],
    );

    expect(routerPush).toHaveBeenLastCalledWith(
      expect.stringMatching(/^\/llm\/models\?page=2&pageSize=\d+$/),
      { scroll: false },
    );
  });

  it("marks the models of a provider the organization turned off", async () => {
    keyCreated = true;
    renderPage();
    await screen.findByText(model.modelId);
    expect(screen.queryByText("Provider turned off")).not.toBeInTheDocument();

    vi.mocked(useOrganization).mockReturnValue({
      data: { modelProviderOverrides: { anthropic: { hidden: true } } },
    } as unknown as ReturnType<typeof useOrganization>);
    renderPage();

    expect(await screen.findByText("Provider turned off")).toBeVisible();
  });

  it("renders the provider icon inline before the model ID", async () => {
    keyCreated = true;
    renderPage();

    expect(await screen.findByText(model.modelId)).toBeVisible();
    // The icon moved out of its own column and now sits in the Model ID cell.
    expect(screen.getByRole("img", { name: "Anthropic" })).toBeVisible();
  });

  it("shows input and output prices in one combined column", async () => {
    keyCreated = true;
    renderPage();

    expect(await screen.findByText(model.modelId)).toBeVisible();
    // Input ($3) and output ($15) share a single cell, like Cache R/W.
    expect(screen.getByText("$3.00 / $15.00")).toBeVisible();
    expect(screen.getByText("$/M In/Out")).toBeVisible();
    expect(screen.queryByText("$/M Input")).not.toBeInTheDocument();
    expect(screen.queryByText("$/M Output")).not.toBeInTheDocument();
  });

  it("shows a media model's media rates in place of the fallback token price", async () => {
    keyCreated = true;
    server.use(
      http.get(`${API_ORIGIN}/api/llm-models`, () =>
        HttpResponse.json([
          {
            ...model,
            id: "model-tts",
            externalId: "openai/tts-1",
            provider: "openai",
            modelId: "tts-1",
            inputModalities: ["text"],
            outputModalities: ["audio"],
            pricePerMillionInput: "50.00",
            pricePerMillionOutput: "50.00",
            priceSource: "default",
            pricePerMillionCacheRead: "12.50",
            pricePerMillionCacheWrite: null,
            mediaPricing: {
              per: "million_characters",
              input: [{ kind: "text", usd: 15 }],
              output: [],
            },
          },
        ]),
      ),
    );
    renderPage();

    expect(await screen.findByText("$15.00 / 1M chars")).toBeVisible();
    expect(screen.queryByText("$50.00 / $50.00")).not.toBeInTheDocument();
    expect(screen.queryByText("$12.50 / -")).not.toBeInTheDocument();
  });

  it("loads the selected instance's prices and keeps an unknown cache direction visible", async () => {
    keyCreated = true;
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams(`apiKey=${providerKey.id}`) as unknown as ReturnType<
        typeof useSearchParams
      >,
    );
    server.use(
      http.get(`${API_ORIGIN}/api/llm-models`, ({ request }) => {
        const selected = new URL(request.url).searchParams.get("apiKeyIds");
        return HttpResponse.json([
          {
            ...model,
            pricePerMillionInput: selected === providerKey.id ? "2" : null,
            pricePerMillionOutput: selected === providerKey.id ? "8" : null,
            pricePerMillionCacheRead: "0.5",
            pricePerMillionCacheWrite: null,
          },
        ]);
      }),
    );
    renderPage();
    // Key discovery can refetch the table and replace a row after it is found.
    await waitFor(() => {
      expect(screen.getByText("$2.00 / $8.00")).toBeVisible();
      expect(screen.getByText("$0.50 / -")).toBeVisible();
    });
  });

  it("hydrates filter state from the URL query params", async () => {
    keyCreated = true;
    // A chat model filtered to embedding-only should drop out entirely.
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams("modelType=embedding") as unknown as ReturnType<
        typeof useSearchParams
      >,
    );
    renderPage();

    expect(
      await screen.findByText("No models match your filters"),
    ).toBeVisible();
    expect(screen.queryByText(model.modelId)).not.toBeInTheDocument();
  });

  it.each([
    ["gemini-2.5-flash-image", "Nano Banana", "nano banana"],
    ["gemini-2.5-flash-image", "Nano Banana", "nanobanana"],
    ["gemini-2.5-flash-image", "Nano Banana", "nano-banana"],
    ["gemini-nano-banana-2.1", "Nano Banana 2.1", "banana 2.1"],
    ["gemini-2.5-flash-image", "Nano Banana", "2.5-flash-image"],
  ])(
    "finds %s by its visible name or API id",
    async (modelId, description, search) => {
      keyCreated = true;
      vi.mocked(useSearchParams).mockReturnValue(
        new URLSearchParams({ search }) as unknown as ReturnType<
          typeof useSearchParams
        >,
      );
      server.use(
        http.get(`${API_ORIGIN}/api/llm-models`, () =>
          HttpResponse.json([
            {
              ...model,
              id: "image-model",
              provider: "gemini",
              modelId,
              description,
            },
            model,
          ]),
        ),
      );
      renderPage();

      expect(await screen.findByText(modelId)).toBeVisible();
      expect(screen.getByText(description)).toBeVisible();
      expect(screen.queryByText(model.modelId)).not.toBeInTheDocument();
    },
  );

  it("syncs the search filter to the URL query params", async () => {
    keyCreated = true;
    const user = userEvent.setup();
    renderPage();

    await user.type(
      await screen.findByPlaceholderText(/search models/i),
      "claude",
    );

    await waitFor(() =>
      expect(routerPush).toHaveBeenCalledWith(
        expect.stringContaining("search=claude"),
        { scroll: false },
      ),
    );
  });

  it("keeps a free-only deep link while the provider keys load", async () => {
    keyCreated = true;
    // An OpenRouter key makes the free-only filter valid — but it resolves
    // after first render, when apiKeys is still empty.
    server.use(
      http.get(`${API_ORIGIN}/api/llm-provider-api-keys`, () =>
        HttpResponse.json([
          { ...providerKey, provider: "openrouter", name: "OpenRouter" },
        ]),
      ),
    );
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams("freeOnly=true") as unknown as ReturnType<
        typeof useSearchParams
      >,
    );

    renderPage();

    // The toggle hydrates from the URL and stays on once keys resolve...
    const toggle = await screen.findByRole("switch", { name: /free only/i });
    await waitFor(() => expect(toggle).toBeChecked());
    // ...and the deep link is never stripped while keys were loading.
    expect(routerPush).not.toHaveBeenCalled();
  });

  it("clears an active label filter from the model collection", async () => {
    keyCreated = true;
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams("labels=stage%3Aproduction") as unknown as ReturnType<
        typeof useSearchParams
      >,
    );
    const user = userEvent.setup();

    renderPage();
    await user.click(await screen.findByRole("button", { name: "Clear" }));

    expect(routerPush).toHaveBeenCalledWith("/llm/models", { scroll: false });
  });
});

function renderPage() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={queryClient}>
      <ModelsPage />
    </QueryClientProvider>,
  );
}
