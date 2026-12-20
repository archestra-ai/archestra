import { describe, expect, it } from "vitest";
import {
  LLM_PROVIDER_API_KEY_PLACEHOLDER,
  type LlmProviderApiKeyFormValues,
  type LlmProviderApiKeyResponse,
} from "@/components/llm-provider-api-key-form";
import {
  isKeyConfigured,
  isOwnSubscriptionCredential,
  knowledgeBaseUsage,
  personalSubscriptionStatus,
  removeBlockedReason,
  subscriptionDisconnectReason,
} from "./key-rules";
import { buildKeyUpdate, savedFormValues } from "./key-update";

const NO_FEATURES = {
  azureEntraIdEnabled: false,
  anthropicKeylessAuthEnabled: false,
  geminiVertexAiEnabled: false,
};

function makeKey(
  overrides: Partial<LlmProviderApiKeyResponse> = {},
): LlmProviderApiKeyResponse {
  return {
    id: "key-1",
    name: "OpenAI",
    provider: "openai",
    scope: "org",
    userId: null,
    secretId: "secret-1",
    secretStorageType: "database",
    isSystem: false,
    isPrimary: false,
    labels: [],
    ...overrides,
  } as LlmProviderApiKeyResponse;
}

describe("personalSubscriptionStatus", () => {
  it("says what the row shows", () => {
    expect(
      personalSubscriptionStatus({ credential: null, loadFailed: true }),
    ).toBe("error");
    expect(
      personalSubscriptionStatus({ credential: null, loadFailed: false }),
    ).toBe("not-connected");
    expect(
      personalSubscriptionStatus({
        credential: { requiresReauthentication: true },
        loadFailed: false,
      }),
    ).toBe("reconnect");
    expect(
      personalSubscriptionStatus({
        credential: { requiresReauthentication: false },
        loadFailed: false,
      }),
    ).toBe("connected");
  });
});

describe("subscriptionDisconnectReason", () => {
  const credential = makeKey({
    provider: "github-copilot",
    scope: "personal",
    userId: "me",
  });

  it("lets only the owner disconnect", () => {
    expect(
      subscriptionDisconnectReason({
        credential,
        currentUserId: "someone-else",
        usage: null,
      }),
    ).toBe("You can only disconnect your own personal subscription.");
    expect(
      subscriptionDisconnectReason({
        credential,
        currentUserId: undefined,
        usage: null,
      }),
    ).toBe("You can only disconnect your own personal subscription.");
    expect(
      subscriptionDisconnectReason({
        credential,
        currentUserId: "me",
        usage: null,
      }),
    ).toBeNull();
  });

  it("is refused while a knowledge base job uses it", () => {
    expect(
      subscriptionDisconnectReason({
        credential,
        currentUserId: "me",
        usage: "Used for knowledge base OCR",
      }),
    ).toBe(
      "Used for knowledge base OCR. Remove it from Settings > Knowledge before disconnecting.",
    );
  });
});

describe("isOwnSubscriptionCredential", () => {
  it("is the viewer's own sign-in, not a personal API key", () => {
    const copilot = makeKey({
      provider: "github-copilot",
      scope: "personal",
      userId: "me",
    });
    expect(isOwnSubscriptionCredential(copilot, "me")).toBe(true);
    expect(isOwnSubscriptionCredential(copilot, "you")).toBe(false);
    expect(
      isOwnSubscriptionCredential(
        makeKey({ provider: "anthropic", scope: "personal", userId: "me" }),
        "me",
      ),
    ).toBe(false);
  });
});

describe("removeBlockedReason", () => {
  it("names the IaC lock first, then a system key, then a knowledge base job", () => {
    const usage = "Used for knowledge base embedding";
    expect(
      removeBlockedReason({
        apiKey: { isSystem: true },
        lockedReason: "Managed by Terraform",
        usage,
        verb: "deleting",
      }),
    ).toBe("Managed by Terraform");
    expect(
      removeBlockedReason({
        apiKey: { isSystem: true },
        lockedReason: null,
        usage,
        verb: "deleting",
      }),
    ).toBe("System keys cannot be deleted");
    expect(
      removeBlockedReason({
        apiKey: { isSystem: false },
        lockedReason: undefined,
        usage,
        verb: "deleting",
      }),
    ).toBe(`${usage}. Remove it from Settings > Knowledge before deleting.`);
    expect(
      removeBlockedReason({
        apiKey: { isSystem: false },
        lockedReason: null,
        usage: null,
        verb: "deleting",
      }),
    ).toBeNull();
  });
});

describe("knowledgeBaseUsage", () => {
  it("lists every job set to the key", () => {
    expect(
      knowledgeBaseUsage(
        { embeddingChatApiKeyId: "k", ocrChatApiKeyId: "k" },
        "k",
      ),
    ).toBe("Used for knowledge base embedding and OCR");
    expect(knowledgeBaseUsage({ embeddingChatApiKeyId: "x" }, "k")).toBeNull();
    expect(knowledgeBaseUsage(undefined, "k")).toBeNull();
  });
});

describe("isKeyConfigured", () => {
  it("counts a stored secret, a system key or a keyless provider", () => {
    expect(isKeyConfigured(makeKey(), NO_FEATURES)).toBe(true);
    expect(
      isKeyConfigured(
        makeKey({ secretId: null, secretStorageType: "none", isSystem: true }),
        NO_FEATURES,
      ),
    ).toBe(true);
    expect(
      isKeyConfigured(
        makeKey({ secretId: null, secretStorageType: "none" }),
        NO_FEATURES,
      ),
    ).toBe(false);
    expect(
      isKeyConfigured(
        makeKey({
          provider: "azure",
          secretId: null,
          secretStorageType: "none",
        }),
        { ...NO_FEATURES, azureEntraIdEnabled: true },
      ),
    ).toBe(true);
  });
});

describe("buildKeyUpdate", () => {
  const apiKey = makeKey();
  const saved = savedFormValues(apiKey);
  const build = (values: Partial<LlmProviderApiKeyFormValues>) =>
    buildKeyUpdate({
      values: { ...saved, ...values },
      apiKey,
      labels: [{ key: "team", value: "ml" }],
      geminiVertexAiEnabled: false,
    });

  it("keeps the stored secret when the masked value is untouched", () => {
    expect(saved.apiKey).toBe(LLM_PROVIDER_API_KEY_PLACEHOLDER);
    const body = build({ name: "  Renamed  " });
    expect(body.apiKey).toBeUndefined();
    expect(body.name).toBe("Renamed");
    expect(body.labels).toEqual([{ key: "team", value: "ml" }]);
  });

  it("sends a typed secret", () => {
    expect(build({ apiKey: "sk-new" }).apiKey).toBe("sk-new");
  });

  it("sends AWS keys only when both are typed, and never an API key with them", () => {
    const sigv4 = {
      provider: "bedrock" as const,
      bedrockAuthMethod: "sigv4" as const,
      apiKey: "ignored",
    };
    const partial = build({ ...sigv4, awsAccessKeyId: "AKIA" });
    expect(partial.awsAccessKeyId).toBeUndefined();
    expect(partial.apiKey).toBeUndefined();
    const full = build({
      ...sigv4,
      awsAccessKeyId: "AKIA",
      awsSecretAccessKey: "secret",
    });
    expect(full.awsAccessKeyId).toBe("AKIA");
    expect(full.awsSecretAccessKey).toBe("secret");
  });

  it("clears empty connection fields and sends headers as a record", () => {
    const body = build({
      baseUrl: "",
      extraHeaders: [
        { name: " X-Team ", value: "ml" },
        { name: "", value: "dropped" },
      ],
    });
    expect(body.baseUrl).toBeNull();
    expect(body.extraHeaders).toEqual({ "X-Team": "ml" });
  });

  it("sends Azure identity for Azure only", () => {
    expect(build({}).azureIdentity).toBeUndefined();
    const keyless = buildKeyUpdate({
      values: {
        ...savedFormValues(
          makeKey({
            provider: "azure",
            secretId: null,
            secretStorageType: "none",
          }),
        ),
        azureIdentity: { tenantId: "t", clientId: "", subscriptionId: "" },
      },
      apiKey: { secretId: null },
      labels: [],
      geminiVertexAiEnabled: false,
    });
    expect(keyless.azureIdentity).toEqual({ tenantId: "t" });
  });
});
