import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  allowedIntegrationIds,
  CUSTOM_IMAGE_RUNTIME_ID,
  copilotEnterprisePlanLabel,
  findModelProviderNameClashes,
  integrationLabel,
  isCopilotPlanHidden,
  isIntegrationHidden,
  isPersonalSubscriptionHidden,
  isProviderApiKeyHidden,
  isProviderKeyHidden,
  KnowledgeConnectorIdSchema,
  MessagingChannelIdSchema,
  ModelProviderOverridesSchema,
  modelProviderNameClashMessage,
  orderedPopularAgentIds,
  PopularAgentIdSchema,
  PopularAgentOverridesSchema,
  personalSubscriptionLabel,
  personalSubscriptionTurnedOffMessage,
  providerApiKeyTurnedOffMessage,
  pruneIntegrationOverrides,
  StoredModelProviderOverridesSchema,
  StoredPopularAgentOverridesSchema,
  withAllowedIntegrationIds,
  withOrderedPopularAgentIds,
} from "./integration-overrides";
import { CONNECTOR_TYPE_LABELS } from "./knowledge-base";

describe("isIntegrationHidden", () => {
  it("treats a missing entry as visible so new catalog entries ship on", () => {
    expect(isIntegrationHidden(null, "openai")).toBe(false);
    expect(isIntegrationHidden({}, "openai")).toBe(false);
    expect(isIntegrationHidden({ openai: {} }, "openai")).toBe(false);
  });

  it("hides only entries explicitly switched off", () => {
    const overrides = { openai: { hidden: true }, gemini: { hidden: false } };
    expect(isIntegrationHidden(overrides, "openai")).toBe(true);
    expect(isIntegrationHidden(overrides, "gemini")).toBe(false);
  });
});

describe("integrationLabel", () => {
  it("falls back to the built-in name when no override is set", () => {
    expect(integrationLabel(null, "openai", "OpenAI")).toBe("OpenAI");
    expect(integrationLabel({ openai: {} }, "openai", "OpenAI")).toBe("OpenAI");
  });

  it("ignores a whitespace-only override rather than rendering a blank name", () => {
    expect(
      integrationLabel({ openai: { displayName: "   " } }, "openai", "OpenAI"),
    ).toBe("OpenAI");
  });

  it("uses the admin's label when set", () => {
    expect(
      integrationLabel(
        { openai: { displayName: "OpenAI (approved)" } },
        "openai",
        "OpenAI",
      ),
    ).toBe("OpenAI (approved)");
  });
});

describe("pruneIntegrationOverrides", () => {
  it("drops entries that carry no customization", () => {
    expect(
      pruneIntegrationOverrides({
        openai: { hidden: false, displayName: "" },
        gemini: { hidden: false, displayName: "   " },
      }),
    ).toBeNull();
  });

  it("keeps only the fields the admin actually set", () => {
    expect(
      pruneIntegrationOverrides({
        openai: { hidden: true, displayName: "" },
        gemini: { hidden: false, displayName: " Gemini Pro " },
      }),
    ).toEqual({
      openai: { hidden: true },
      gemini: { displayName: "Gemini Pro" },
    });
  });

  it("keeps a label on a turned-off provider so re-enabling restores the name", () => {
    expect(
      pruneIntegrationOverrides({
        openai: { hidden: true, displayName: "OpenAI (retired)" },
      }),
    ).toEqual({ openai: { hidden: true, displayName: "OpenAI (retired)" } });
  });
});

describe("catalog id schemas", () => {
  it("covers every connector type the label map declares", () => {
    expect(new Set(KnowledgeConnectorIdSchema.options)).toEqual(
      new Set(Object.keys(CONNECTOR_TYPE_LABELS)),
    );
  });

  it("accepts the messaging channels the UI renders as tabs", () => {
    for (const channel of ["slack", "ms-teams", "telegram", "email", "a2a"]) {
      expect(MessagingChannelIdSchema.safeParse(channel).success).toBe(true);
    }
    expect(MessagingChannelIdSchema.safeParse("discord").success).toBe(false);
  });
});

const CATALOG = ["openai", "anthropic", "gemini"] as const;

describe("allowedIntegrationIds", () => {
  it("offers the whole catalog when nothing is switched off", () => {
    expect(allowedIntegrationIds(null, CATALOG)).toEqual([
      "openai",
      "anthropic",
      "gemini",
    ]);
  });

  it("drops the entries an admin hid, keeping catalog order", () => {
    expect(
      allowedIntegrationIds({ anthropic: { hidden: true } }, CATALOG),
    ).toEqual(["openai", "gemini"]);
  });

  it("counts a renamed-but-visible entry as offered", () => {
    expect(
      allowedIntegrationIds({ openai: { displayName: "Approved" } }, CATALOG),
    ).toEqual(["openai", "anthropic", "gemini"]);
  });
});

describe("withAllowedIntegrationIds", () => {
  it("stores nothing when every entry stays on", () => {
    expect(withAllowedIntegrationIds(null, CATALOG, CATALOG)).toBeNull();
  });

  it("hides exactly the entries left out of the allowed list", () => {
    expect(withAllowedIntegrationIds(null, CATALOG, ["openai"])).toEqual({
      anthropic: { hidden: true },
      gemini: { hidden: true },
    });
  });

  it("keeps the organization's name for an entry it switches off", () => {
    expect(
      withAllowedIntegrationIds(
        { openai: { displayName: "OpenAI (approved)" } },
        CATALOG,
        ["anthropic", "gemini"],
      ),
    ).toEqual({ openai: { hidden: true, displayName: "OpenAI (approved)" } });
  });

  it("restores an entry without losing the name it was given", () => {
    expect(
      withAllowedIntegrationIds(
        { openai: { hidden: true, displayName: "OpenAI (approved)" } },
        CATALOG,
        CATALOG,
      ),
    ).toEqual({ openai: { displayName: "OpenAI (approved)" } });
  });

  it("hides the whole catalog when the last chip is removed", () => {
    expect(withAllowedIntegrationIds(null, CATALOG, [])).toEqual({
      openai: { hidden: true },
      anthropic: { hidden: true },
      gemini: { hidden: true },
    });
  });
});

describe("popular agent request contract", () => {
  it("exposes the accepted optional template IDs to JSON Schema consumers", () => {
    const schema = z.toJSONSchema(PopularAgentOverridesSchema);
    expect(schema.additionalProperties).toBe(false);
    expect(Object.keys(schema.properties ?? {})).toEqual([
      ...PopularAgentIdSchema.options,
      CUSTOM_IMAGE_RUNTIME_ID,
    ]);
    expect(schema.required ?? []).toEqual([]);
  });
});

describe("coding agent ordering", () => {
  const catalog = PopularAgentIdSchema.options;
  it("keeps default order, appends unpositioned entries, and excludes hidden entries", () => {
    expect(orderedPopularAgentIds(null, catalog)).toEqual(catalog);
    expect(
      orderedPopularAgentIds(
        {
          codex: { position: 0 },
          hermes: { hidden: true, position: 1 },
          opencode: { position: 0 },
        },
        catalog,
      ),
    ).toEqual([
      "codex",
      "opencode",
      "claude-code",
      "openclaw",
      "grok",
      "kimi",
      "copilot",
    ]);
  });
  it("round-trips reordering and restores a hidden entry at its new position", () => {
    const order = ["hermes", "codex", "claude-code"] as const;
    const overrides = withOrderedPopularAgentIds(
      { hermes: { hidden: true } },
      catalog,
      order,
    );
    expect(orderedPopularAgentIds(overrides, catalog)).toEqual(order);
    expect(overrides.hermes).toEqual({ position: 0 });
    expect(overrides.opencode).toEqual({ hidden: true });
  });
  it("keeps the Custom image switch when the runtimes are reordered", () => {
    const overrides = withOrderedPopularAgentIds(
      { [CUSTOM_IMAGE_RUNTIME_ID]: { hidden: true } },
      catalog,
      ["codex"],
    );
    expect(isIntegrationHidden(overrides, CUSTOM_IMAGE_RUNTIME_ID)).toBe(true);
    expect(PopularAgentOverridesSchema.safeParse(overrides).success).toBe(true);
    expect(StoredPopularAgentOverridesSchema.parse(overrides)).toEqual(
      overrides,
    );
  });
});

describe("GitHub Copilot plans", () => {
  it("offers both plans when nothing is turned off", () => {
    expect(isCopilotPlanHidden(null, "personal")).toBe(false);
    expect(isCopilotPlanHidden({ "github-copilot": {} }, "enterprise")).toBe(
      false,
    );
  });

  it("hides only the plan an admin turned off", () => {
    const overrides = {
      "github-copilot": { plans: { personal: { hidden: true } } },
    };
    expect(isCopilotPlanHidden(overrides, "personal")).toBe(true);
    expect(isCopilotPlanHidden(overrides, "enterprise")).toBe(false);
  });

  it("hides both plans when GitHub Copilot itself is off", () => {
    const overrides = { "github-copilot": { hidden: true } };
    expect(isCopilotPlanHidden(overrides, "personal")).toBe(true);
    expect(isCopilotPlanHidden(overrides, "enterprise")).toBe(true);
  });

  it("hides each GitHub Copilot key by its own plan's switch alone", () => {
    const appKey = {
      provider: "github-copilot" as const,
      isGithubAppKey: true,
    };
    const signIn = {
      provider: "github-copilot" as const,
      isGithubAppKey: false,
    };
    const enterpriseOff = {
      "github-copilot": { plans: { enterprise: { hidden: true } } },
    };
    const personalOff = {
      "github-copilot": { plans: { personal: { hidden: true } } },
    };

    expect(isProviderKeyHidden(enterpriseOff, appKey)).toBe(true);
    expect(isProviderKeyHidden(enterpriseOff, signIn)).toBe(false);
    expect(isProviderKeyHidden(personalOff, appKey)).toBe(false);
    expect(isProviderKeyHidden(personalOff, signIn)).toBe(true);
    expect(
      isProviderKeyHidden({ "github-copilot": { hidden: true } }, appKey),
    ).toBe(true);
    expect(
      isProviderKeyHidden({ openai: { hidden: true } }, { provider: "openai" }),
    ).toBe(true);
    expect(isProviderKeyHidden(enterpriseOff, { provider: "openai" })).toBe(
      false,
    );
  });

  it("accepts one plan turned off on GitHub Copilot", () => {
    expect(
      ModelProviderOverridesSchema.safeParse({
        "github-copilot": { plans: { enterprise: { hidden: true } } },
      }).success,
    ).toBe(true);
  });

  it("refuses plans on providers with one way in, and plans a provider does not offer", () => {
    for (const overrides of [
      { gemini: { plans: { apiKey: { hidden: true } } } },
      { "microsoft-365-copilot": { plans: { personal: { hidden: true } } } },
      { openai: { plans: { enterprise: { hidden: true } } } },
      { "github-copilot": { plans: { apiKey: { hidden: true } } } },
    ]) {
      expect(ModelProviderOverridesSchema.safeParse(overrides).success).toBe(
        false,
      );
    }
  });

  it("refuses both plans off, which is GitHub Copilot off", () => {
    expect(
      ModelProviderOverridesSchema.safeParse({
        "github-copilot": {
          plans: { personal: { hidden: true }, enterprise: { hidden: true } },
        },
      }).success,
    ).toBe(false);
  });

  it("refuses an unknown plan", () => {
    expect(
      ModelProviderOverridesSchema.safeParse({
        "github-copilot": { plans: { team: { hidden: true } } },
      }).success,
    ).toBe(false);
  });

  it("reads a stored row from a newer build without failing", () => {
    // An older build reads with this lenient schema: unknown keys drop, the
    // rest of the row stays usable.
    const parsed = StoredModelProviderOverridesSchema.parse({
      "github-copilot": {
        hidden: false,
        plans: { personal: { hidden: true }, future: { hidden: true } },
        futureField: 1,
      },
    });
    expect(parsed["github-copilot"]).toEqual({
      hidden: false,
      plans: { personal: { hidden: true } },
    });
  });

  it("keeps a turned-off plan through pruning, also while the provider is off", () => {
    expect(
      pruneIntegrationOverrides({
        "github-copilot": {
          hidden: true,
          plans: { personal: { hidden: true }, enterprise: { hidden: false } },
        },
      }),
    ).toEqual({
      "github-copilot": { hidden: true, plans: { personal: { hidden: true } } },
    });
  });

  it("names the enterprise plan GitHub Copilot Organization until an admin names it", () => {
    expect(copilotEnterprisePlanLabel(null)).toBe(
      "GitHub Copilot Organization",
    );
    expect(
      copilotEnterprisePlanLabel({
        "github-copilot": {
          displayName: "Copilot",
          plans: { enterprise: { displayName: " Copilot for Teams " } },
        },
      }),
    ).toBe("Copilot for Teams");
  });

  it("keeps the enterprise plan's name through pruning, and refuses a name on the personal plan", () => {
    expect(
      pruneIntegrationOverrides({
        "github-copilot": {
          plans: { enterprise: { hidden: false, displayName: " Org " } },
        },
      }),
    ).toEqual({
      "github-copilot": { plans: { enterprise: { displayName: "Org" } } },
    });
    expect(
      ModelProviderOverridesSchema.safeParse({
        "github-copilot": { plans: { personal: { displayName: "Mine" } } },
      }).success,
    ).toBe(false);
  });

  it("drops plans that are all on", () => {
    expect(
      pruneIntegrationOverrides({
        "github-copilot": {
          plans: { personal: { hidden: false }, enterprise: {} },
        },
      }),
    ).toBeNull();
  });

  it("keeps the plans when the availability chips rewrite the overrides", () => {
    expect(
      withAllowedIntegrationIds(
        { "github-copilot": { plans: { enterprise: { hidden: true } } } },
        ["openai", "github-copilot"],
        ["openai", "github-copilot"],
      ),
    ).toEqual({
      "github-copilot": { plans: { enterprise: { hidden: true } } },
    });
  });
});

describe("personal subscriptions beside API keys", () => {
  const providers = ["openai", "anthropic", "xai"] as const;

  it("offers API keys and personal subscriptions when nothing is turned off", () => {
    for (const provider of providers) {
      expect(isProviderApiKeyHidden(null, provider)).toBe(false);
      expect(isPersonalSubscriptionHidden(null, provider)).toBe(false);
    }
  });

  it.each(providers)(
    "turns off %s API keys and its personal subscription separately",
    (provider) => {
      const personalOff = {
        [provider]: { plans: { personal: { hidden: true } } },
      };
      const apiKeyOff = { [provider]: { plans: { apiKey: { hidden: true } } } };

      expect(isPersonalSubscriptionHidden(personalOff, provider)).toBe(true);
      expect(isProviderApiKeyHidden(personalOff, provider)).toBe(false);
      expect(isPersonalSubscriptionHidden(apiKeyOff, provider)).toBe(false);
      expect(isProviderApiKeyHidden(apiKeyOff, provider)).toBe(true);
      expect(ModelProviderOverridesSchema.safeParse(personalOff).success).toBe(
        true,
      );
      expect(ModelProviderOverridesSchema.safeParse(apiKeyOff).success).toBe(
        true,
      );
    },
  );

  it.each(providers)(
    "reads a stored %s provider switch as both off",
    (provider) => {
      const overrides = { [provider]: { hidden: true } };
      expect(isProviderApiKeyHidden(overrides, provider)).toBe(true);
      expect(isPersonalSubscriptionHidden(overrides, provider)).toBe(true);
    },
  );

  it.each(providers)(
    "refuses both %s plans off, which is the provider off",
    (provider) => {
      expect(
        ModelProviderOverridesSchema.safeParse({
          [provider]: {
            plans: { apiKey: { hidden: true }, personal: { hidden: true } },
          },
        }).success,
      ).toBe(false);
    },
  );

  it("hides each OpenAI and xAI key by its own plan's switch", () => {
    const chatgptOff = { openai: { plans: { personal: { hidden: true } } } };
    const apiKeysOff = { xai: { plans: { apiKey: { hidden: true } } } };

    expect(
      isProviderKeyHidden(chatgptOff, {
        provider: "openai",
        subscriptionKind: "chatgpt",
      }),
    ).toBe(true);
    expect(isProviderKeyHidden(chatgptOff, { provider: "openai" })).toBe(false);
    expect(
      isProviderKeyHidden(apiKeysOff, {
        provider: "xai",
        subscriptionKind: "x-premium",
      }),
    ).toBe(false);
    expect(
      isProviderKeyHidden(apiKeysOff, {
        provider: "xai",
        subscriptionKind: null,
      }),
    ).toBe(true);
  });

  it("honors a server-resolved plan for Anthropic keys (sk-ant-oat vs API keys)", () => {
    const claudeCodeOff = {
      anthropic: { plans: { personal: { hidden: true } } },
    };
    const apiKeysOff = {
      anthropic: { plans: { apiKey: { hidden: true } } },
    };

    expect(
      isProviderKeyHidden(claudeCodeOff, {
        provider: "anthropic",
        plan: "personal",
        subscriptionKind: null,
      }),
    ).toBe(true);
    expect(
      isProviderKeyHidden(claudeCodeOff, {
        provider: "anthropic",
        plan: "apiKey",
        subscriptionKind: null,
      }),
    ).toBe(false);
    expect(
      isProviderKeyHidden(apiKeysOff, {
        provider: "anthropic",
        plan: "personal",
        subscriptionKind: null,
      }),
    ).toBe(false);
    expect(
      isProviderKeyHidden(apiKeysOff, {
        provider: "anthropic",
        plan: "apiKey",
        subscriptionKind: null,
      }),
    ).toBe(true);
  });

  it("treats GitHub Copilot and Microsoft 365 Copilot as personal subscriptions only", () => {
    expect(isProviderApiKeyHidden(null, "github-copilot")).toBe(true);
    expect(isProviderApiKeyHidden(null, "microsoft-365-copilot")).toBe(true);
    expect(isPersonalSubscriptionHidden(null, "microsoft-365-copilot")).toBe(
      false,
    );
    const off = { "microsoft-365-copilot": { hidden: true } };
    expect(isPersonalSubscriptionHidden(off, "microsoft-365-copilot")).toBe(
      true,
    );
    expect(
      isProviderKeyHidden(off, { provider: "microsoft-365-copilot" }),
    ).toBe(true);
  });

  it("names every personal subscription as it ships until an admin names it", () => {
    expect(personalSubscriptionLabel(null, "anthropic")).toBe("Claude Code");
    expect(personalSubscriptionLabel(null, "openai")).toBe("ChatGPT");
    expect(personalSubscriptionLabel(null, "github-copilot")).toBe(
      "GitHub Copilot",
    );
    expect(personalSubscriptionLabel(null, "xai")).toBe("SuperGrok");
    expect(personalSubscriptionLabel(null, "microsoft-365-copilot")).toBe(
      "Microsoft 365 Copilot",
    );

    const overrides = {
      openai: {
        displayName: "OpenAI (company)",
        plans: { personal: { displayName: " My ChatGPT " } },
      },
      "github-copilot": { displayName: "Copilot" },
      "microsoft-365-copilot": { displayName: "Office Copilot" },
    };
    // The provider's name is its API keys' name; the subscription has its own.
    expect(personalSubscriptionLabel(overrides, "openai")).toBe("My ChatGPT");
    expect(personalSubscriptionLabel(overrides, "github-copilot")).toBe(
      "Copilot",
    );
    expect(personalSubscriptionLabel(overrides, "microsoft-365-copilot")).toBe(
      "Office Copilot",
    );
  });

  it("tells people in plain words where an administrator turns a plan back on", () => {
    const overrides = {
      anthropic: { plans: { personal: { displayName: "Claude" } } },
    };
    expect(personalSubscriptionTurnedOffMessage(overrides, "anthropic")).toBe(
      "Claude is turned off for this organization. Ask an administrator to turn it on under Settings → LLM → Model providers.",
    );
    expect(providerApiKeyTurnedOffMessage(null, "xai")).toBe(
      "xAI API keys are turned off for this organization. Ask an administrator to turn them on under Settings → LLM → Model providers.",
    );
    expect(
      personalSubscriptionTurnedOffMessage(null, "github-copilot"),
    ).toContain("GitHub Copilot personal subscriptions are turned off");
  });

  it("keeps a personal subscription's name through pruning, also while it is off", () => {
    expect(
      pruneIntegrationOverrides({
        xai: {
          plans: {
            apiKey: { hidden: false },
            personal: { hidden: true, displayName: " Grok " },
          },
        },
        anthropic: { plans: { apiKey: {}, personal: { displayName: "" } } },
      }),
    ).toEqual({
      xai: { plans: { personal: { hidden: true, displayName: "Grok" } } },
    });
  });
});

describe("findModelProviderNameClashes", () => {
  it("reports a custom name that reads as another provider's built-in or custom name", () => {
    expect(
      findModelProviderNameClashes({
        cerebras: { displayName: " openai " },
        groq: { displayName: "Fast lane" },
        mistral: { displayName: "FAST  LANE" },
      }),
    ).toEqual([
      { provider: "cerebras", name: "openai", label: "Cerebras" },
      { provider: "mistral", name: "FAST  LANE", label: "Mistral AI" },
      { provider: "groq", name: "Fast lane", label: "Groq" },
    ]);
  });

  it("lets a provider keep its own built-in name and distinct custom names", () => {
    expect(
      findModelProviderNameClashes({
        openai: { displayName: "OpenAI" },
        cerebras: { displayName: "Cerebras Cloud" },
      }),
    ).toEqual([]);
  });

  it("counts the GitHub Copilot enterprise plan as a name of its own", () => {
    expect(
      findModelProviderNameClashes({
        "github-copilot": {
          plans: { enterprise: { displayName: "Anthropic" } },
        },
      }),
    ).toEqual([
      {
        provider: "github-copilot",
        plan: "enterprise",
        name: "Anthropic",
        label: "GitHub Copilot Organization",
      },
    ]);
  });

  it("counts personal subscriptions beside API keys as names of their own", () => {
    expect(
      findModelProviderNameClashes({
        openai: {
          plans: { personal: { displayName: "OpenAI" } },
        },
      }),
    ).toEqual([
      {
        provider: "openai",
        plan: "personal",
        name: "OpenAI",
        label: "ChatGPT",
      },
    ]);
  });

  it("does not report a clash that is already stored, only a new or changed name", () => {
    const stored = { cerebras: { displayName: "OpenAI" } };

    expect(findModelProviderNameClashes(stored, stored)).toEqual([]);
    expect(
      findModelProviderNameClashes(
        { ...stored, groq: { displayName: "OpenAI" } },
        stored,
      ),
    ).toEqual([{ provider: "groq", name: "OpenAI", label: "Groq" }]);
  });

  it("says which name to change", () => {
    expect(
      modelProviderNameClashMessage({
        provider: "cerebras",
        name: "OpenAI",
        label: "Cerebras",
      }),
    ).toBe(
      'Another provider is already shown as "OpenAI". Choose a different name for Cerebras.',
    );
  });
});
