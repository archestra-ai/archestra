import { describe, expect, test, vi } from "vitest";

vi.mock("@azure/identity", () => ({
  DefaultAzureCredential: vi.fn(function DefaultAzureCredential() {
    return { kind: "default" };
  }),
  WorkloadIdentityCredential: vi.fn(function WorkloadIdentityCredential(
    options: unknown,
  ) {
    return { kind: "workload", options };
  }),
  getBearerTokenProvider: vi.fn(() => async () => "token"),
}));

vi.mock("@/config", async () =>
  (await import("@/test/mocks/config")).configModuleMock({
    llm: {
      azure: { entraIdEnabled: true },
      anthropic: { azureFoundryEntraIdEnabled: true },
    },
  }),
);

import { getBearerTokenProvider } from "@azure/identity";
import {
  getAzureAiFoundryBearerTokenProvider,
  getAzureManagementBearerTokenProvider,
  getAzureOpenAiBearerTokenProvider,
  isAnthropicAzureFoundryEntraIdEnabled,
  isAzureOpenAiEntraIdEnabled,
} from "./azure-openai-credentials";

describe("azure-openai-credentials", () => {
  test("reports Entra ID auth as enabled from config", () => {
    expect(isAzureOpenAiEntraIdEnabled()).toBe(true);
    expect(isAnthropicAzureFoundryEntraIdEnabled()).toBe(true);
  });

  test("creates a cached bearer token provider with the Azure OpenAI scope", () => {
    const provider = getAzureOpenAiBearerTokenProvider(
      "https://resource.openai.azure.com/openai/deployments/gpt-4o",
    );
    const sameProvider = getAzureOpenAiBearerTokenProvider(
      "https://resource.openai.azure.com/openai/deployments/gpt-4o",
    );

    expect(provider).toBe(sameProvider);
    expect(getBearerTokenProvider).toHaveBeenCalledTimes(1);
    expect(getBearerTokenProvider).toHaveBeenCalledWith(
      expect.anything(),
      "https://cognitiveservices.azure.com/.default",
    );
  });

  test("uses the Azure AI Foundry scope for v1 endpoints", () => {
    const provider = getAzureOpenAiBearerTokenProvider(
      "https://resource.services.ai.azure.com/openai/v1",
    );
    const sameProvider = getAzureAiFoundryBearerTokenProvider();

    expect(provider).toBe(sameProvider);
    expect(getBearerTokenProvider).toHaveBeenCalledWith(
      expect.anything(),
      "https://ai.azure.com/.default",
    );
  });

  test("uses the Cognitive Services scope for Foundry routes whatever the endpoint", async () => {
    // A fresh module: the provider cache outlives each test's mock calls.
    vi.resetModules();
    const identity = await import("@azure/identity");
    const credentials = await import("./azure-openai-credentials");

    credentials.getAzureCognitiveServicesBearerTokenProvider();

    expect(identity.getBearerTokenProvider).toHaveBeenCalledWith(
      expect.anything(),
      "https://cognitiveservices.azure.com/.default",
    );
  });

  test("creates a cached bearer token provider with the Azure management scope", () => {
    const provider = getAzureManagementBearerTokenProvider();
    const sameProvider = getAzureManagementBearerTokenProvider();

    expect(provider).toBe(sameProvider);
    expect(getBearerTokenProvider).toHaveBeenCalledWith(
      expect.anything(),
      "https://management.azure.com/.default",
    );
  });

  test("signs in as the identity a connection names, with a provider of its own", async () => {
    vi.resetModules();
    const identity = await import("@azure/identity");
    const credentials = await import("./azure-openai-credentials");
    const tenantId = "11111111-1111-1111-1111-111111111111";
    const clientId = "22222222-2222-2222-2222-222222222222";

    const ambient = credentials.getAzureCognitiveServicesBearerTokenProvider();
    const named = credentials.getAzureCognitiveServicesBearerTokenProvider({
      tenantId,
      clientId,
    });
    const other = credentials.getAzureCognitiveServicesBearerTokenProvider({
      tenantId,
      clientId: "33333333-3333-3333-3333-333333333333",
    });

    expect(named).not.toBe(ambient);
    expect(other).not.toBe(named);
    expect(
      credentials.getAzureCognitiveServicesBearerTokenProvider({
        tenantId,
        clientId,
      }),
    ).toBe(named);
    expect(identity.WorkloadIdentityCredential).toHaveBeenCalledWith({
      tenantId,
      clientId,
    });
    expect(identity.getBearerTokenProvider).toHaveBeenCalledWith(
      { kind: "workload", options: { tenantId, clientId } },
      "https://cognitiveservices.azure.com/.default",
    );
  });

  test("leaves a value the connection does not name to the pod's own", async () => {
    vi.resetModules();
    const identity = await import("@azure/identity");
    const credentials = await import("./azure-openai-credentials");
    const clientId = "22222222-2222-2222-2222-222222222222";

    credentials.getAzureManagementBearerTokenProvider({ clientId });

    expect(identity.WorkloadIdentityCredential).toHaveBeenLastCalledWith({
      clientId,
    });
  });

  test("keeps the default credential for a connection that only names a subscription", async () => {
    vi.resetModules();
    const identity = await import("@azure/identity");
    const credentials = await import("./azure-openai-credentials");
    vi.mocked(identity.WorkloadIdentityCredential).mockClear();

    const provider = credentials.getAzureManagementBearerTokenProvider({
      subscriptionId: "44444444-4444-4444-4444-444444444444",
    });

    expect(provider).toBe(credentials.getAzureManagementBearerTokenProvider());
    expect(identity.WorkloadIdentityCredential).not.toHaveBeenCalled();
  });
});
