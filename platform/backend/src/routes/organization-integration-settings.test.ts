import { vi } from "vitest";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { createFastifyInstance } from "@/fastify-instance";
import { registerAuditLogHook } from "@/middleware/audit-log-hook";
import AuditLogModel from "@/models/audit-log";
import OrganizationModel from "@/models/organization";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import type { User } from "@/types";

vi.mock("@/auth");

import { hasPermission } from "@/auth";

vi.mock("@/agents/chatops/chatops-manager", () => ({
  chatOpsManager: { reinitialize: vi.fn() },
}));

import { chatOpsManager } from "@/agents/chatops/chatops-manager";

describe("PATCH /api/organization/integration-settings", () => {
  let app: FastifyInstanceWithZod;
  let adminUser: User;
  let organizationId: string;

  beforeEach(async ({ makeAdmin, makeMember, makeOrganization }) => {
    vi.clearAllMocks();
    vi.mocked(hasPermission).mockResolvedValue({ success: true, error: null });

    adminUser = await makeAdmin();
    const organization = await makeOrganization();
    organizationId = organization.id;
    await makeMember(adminUser.id, organizationId, { role: "admin" });

    app = createFastifyInstance();
    app.addHook("onRequest", async (request) => {
      (
        request as typeof request & { user: User; organizationId: string }
      ).user = adminUser;
      (
        request as typeof request & { user: User; organizationId: string }
      ).organizationId = organizationId;
    });

    registerAuditLogHook(app);
    const { default: organizationRoutes } = await import("./organization");
    await app.register(organizationRoutes);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await app.close();
  });

  const patch = (payload: Record<string, unknown>) =>
    app.inject({
      method: "PATCH",
      url: "/api/organization/integration-settings",
      payload,
    });

  test("persists overrides for integration catalogs", async () => {
    const response = await patch({
      modelProviderOverrides: {
        anthropic: { hidden: true },
        openai: { displayName: "OpenAI (approved)" },
      },
      messagingChannelOverrides: { telegram: { hidden: true } },
      knowledgeConnectorOverrides: { dropbox: { hidden: true } },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.modelProviderOverrides).toEqual({
      anthropic: { hidden: true },
      openai: { displayName: "OpenAI (approved)" },
    });
    expect(body.messagingChannelOverrides).toEqual({
      telegram: { hidden: true },
    });
    expect(body.knowledgeConnectorOverrides).toEqual({
      dropbox: { hidden: true },
    });
  });

  test("leaves catalogs the request omits untouched", async () => {
    await patch({ modelProviderOverrides: { anthropic: { hidden: true } } });

    const response = await patch({
      messagingChannelOverrides: { slack: { hidden: true } },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().modelProviderOverrides).toEqual({
      anthropic: { hidden: true },
    });
  });

  test("clears a catalog's overrides with null", async () => {
    await patch({ modelProviderOverrides: { anthropic: { hidden: true } } });

    const response = await patch({ modelProviderOverrides: null });

    expect(response.statusCode).toBe(200);
    expect(response.json().modelProviderOverrides).toBeNull();
  });

  test("persists popular agent choices, preserves omitted choices, and restores defaults", async () => {
    const overrides = {
      codex: { position: 0 },
      "claude-code": { position: 1 },
      hermes: { hidden: true },
    };
    const response = await patch({ popularAgentOverrides: overrides });
    expect(response.statusCode).toBe(200);
    expect(response.json().popularAgentOverrides).toEqual(overrides);
    expect(
      (await OrganizationModel.getById(organizationId))?.popularAgentOverrides,
    ).toEqual(overrides);

    await vi.waitFor(async () => {
      const { data } = await AuditLogModel.findPaginated({
        organizationId,
        resourceType: "organization",
        limit: 10,
        offset: 0,
      });
      expect(data).toHaveLength(1);
      expect(data[0]).toMatchObject({
        action: "organization.updated",
        outcome: "success",
        before: { popularAgentOverrides: null },
        after: { popularAgentOverrides: overrides },
      });
    });

    const unrelated = await patch({
      knowledgeConnectorOverrides: { dropbox: { hidden: true } },
    });
    expect(unrelated.json().popularAgentOverrides).toEqual(overrides);
    const restored = await patch({ popularAgentOverrides: null });
    expect(restored.statusCode).toBe(200);
    expect(restored.json().popularAgentOverrides).toBeNull();
    expect(restored.json().knowledgeConnectorOverrides).toEqual({
      dropbox: { hidden: true },
    });
  });

  test.each([
    { unknown: { hidden: true } },
    { codex: { hidden: "true" } },
    { codex: { position: -1 } },
    { codex: { position: 0.5 } },
    { codex: { position: "0" } },
    { codex: { displayName: "Custom name" } },
  ])(
    "rejects invalid popular agent configuration %j",
    async (popularAgentOverrides) => {
      expect((await patch({ popularAgentOverrides })).statusCode).toBe(400);
      expect(
        (await OrganizationModel.getById(organizationId))
          ?.popularAgentOverrides,
      ).toBeNull();
    },
  );

  // Channels and connectors are toggle-only, so a name there is a mistake
  // rather than a customization the API should silently accept.
  test("refuses a provider name another provider is shown under, built-in or custom", async () => {
    const builtIn = await patch({
      modelProviderOverrides: { cerebras: { displayName: " openai " } },
    });
    expect(builtIn.statusCode).toBe(400);
    expect(builtIn.json().error.message).toBe(
      'Another provider is already shown as "openai". Choose a different name for Cerebras.',
    );

    const custom = await patch({
      modelProviderOverrides: {
        cerebras: { displayName: "Fast lane" },
        groq: { displayName: "fast lane" },
      },
    });
    expect(custom.statusCode).toBe(400);
    expect(
      (await OrganizationModel.getById(organizationId))?.modelProviderOverrides,
    ).toBeNull();
  });

  test("keeps a provider name clash that was already stored, and refuses a new one beside it", async () => {
    const stored = { cerebras: { displayName: "OpenAI" } };
    await OrganizationModel.patch(organizationId, {
      modelProviderOverrides: stored,
    });

    const unrelated = await patch({
      modelProviderOverrides: { ...stored, groq: { hidden: true } },
    });
    expect(unrelated.statusCode, unrelated.body).toBe(200);
    expect(unrelated.json().modelProviderOverrides).toEqual({
      cerebras: { displayName: "OpenAI" },
      groq: { hidden: true },
    });

    const another = await patch({
      modelProviderOverrides: { ...stored, groq: { displayName: "OpenAI" } },
    });
    expect(another.statusCode).toBe(400);
    expect(another.json().error.message).toBe(
      'Another provider is already shown as "OpenAI". Choose a different name for Groq.',
    );
  });

  // A clash stored before the rule may be sent back as it is. Whether it "is
  // stored" must be judged on the row as it is when this save writes: another
  // admin may have fixed the name since this one loaded the page.
  describe("a save based on a copy another save has since changed", () => {
    const clash = { cerebras: { displayName: "OpenAI" } };

    /** Reads outside the row lock still see the clash another save removed. */
    async function storeFixedNameWhileOthersSeeTheClash() {
      await OrganizationModel.patch(organizationId, {
        modelProviderOverrides: clash,
      });
      const stale = await OrganizationModel.getById(organizationId);
      await OrganizationModel.patch(organizationId, {
        modelProviderOverrides: { cerebras: { displayName: "Cerebras fast" } },
      });
      const read = OrganizationModel.getById.bind(OrganizationModel);
      vi.spyOn(OrganizationModel, "getById").mockImplementation((id, tx) =>
        tx ? read(id, tx) : Promise.resolve(stale),
      );
    }

    async function storedProviderNames() {
      vi.mocked(OrganizationModel.getById).mockRestore();
      return (await OrganizationModel.getById(organizationId))
        ?.modelProviderOverrides;
    }

    test("does not store the removed clash again", async () => {
      await storeFixedNameWhileOthersSeeTheClash();

      const response = await patch({ modelProviderOverrides: clash });

      expect(response.statusCode, response.body).toBe(400);
      expect(response.json().error.message).toBe(
        'Another provider is already shown as "OpenAI". Choose a different name for Cerebras.',
      );
      expect(await storedProviderNames()).toEqual({
        cerebras: { displayName: "Cerebras fast" },
      });
    });

    test("does not store it again when popular agents are saved with it", async () => {
      await storeFixedNameWhileOthersSeeTheClash();

      const response = await patch({
        modelProviderOverrides: clash,
        popularAgentOverrides: {},
      });

      expect(response.statusCode, response.body).toBe(400);
      expect(await storedProviderNames()).toEqual({
        cerebras: { displayName: "Cerebras fast" },
      });
    });
  });

  test("rejects a display name on a toggle-only catalog", async () => {
    expect(
      (
        await patch({
          messagingChannelOverrides: { slack: { displayName: "Corp chat" } },
        })
      ).statusCode,
    ).toBe(400);
  });

  test("rejects ids that are not part of a catalog", async () => {
    expect(
      (await patch({ messagingChannelOverrides: { discord: {} } })).statusCode,
    ).toBe(400);
    expect(
      (await patch({ modelProviderOverrides: { notaprovider: {} } }))
        .statusCode,
    ).toBe(400);
    expect(
      (await patch({ knowledgeConnectorOverrides: { carrierpigeon: {} } }))
        .statusCode,
    ).toBe(400);
  });

  test("stores a GitHub Copilot plan turned off and records it in the audit log", async () => {
    const plans = { personal: { hidden: true } };
    const response = await patch({
      modelProviderOverrides: { "github-copilot": { plans } },
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().modelProviderOverrides).toEqual({
      "github-copilot": { plans },
    });
    await vi.waitFor(async () => {
      const { data } = await AuditLogModel.findPaginated({
        organizationId,
        resourceType: "organization",
        limit: 10,
        offset: 0,
      });
      expect(data).toHaveLength(1);
      expect(data[0]).toMatchObject({
        action: "organization.updated",
        outcome: "success",
        before: { modelProviderOverrides: null },
        after: { modelProviderOverrides: { "github-copilot": { plans } } },
      });
    });
  });

  test("stores a renamed personal subscription beside its provider's API keys", async () => {
    const response = await patch({
      modelProviderOverrides: {
        openai: {
          displayName: "OpenAI (company)",
          plans: { personal: { hidden: true, displayName: "My ChatGPT" } },
        },
        xai: { plans: { apiKey: { hidden: true } } },
      },
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().modelProviderOverrides).toEqual({
      openai: {
        displayName: "OpenAI (company)",
        plans: { personal: { hidden: true, displayName: "My ChatGPT" } },
      },
      xai: { plans: { apiKey: { hidden: true } } },
    });
  });

  test.each([
    { gemini: { plans: { apiKey: { hidden: true } } } },
    { "microsoft-365-copilot": { plans: { personal: { hidden: true } } } },
    { anthropic: { plans: { enterprise: { hidden: true } } } },
    {
      openai: {
        plans: { apiKey: { hidden: true }, personal: { hidden: true } },
      },
    },
    {
      "github-copilot": {
        plans: { personal: { hidden: true }, enterprise: { hidden: true } },
      },
    },
  ])(
    "rejects plans that cannot be stored: %j",
    async (modelProviderOverrides) => {
      expect((await patch({ modelProviderOverrides })).statusCode).toBe(400);
      expect(
        (await OrganizationModel.getById(organizationId))
          ?.modelProviderOverrides,
      ).toBeNull();
    },
  );

  test("restarts the ChatOps providers when the channel overrides change", async () => {
    await patch({ messagingChannelOverrides: { slack: { hidden: true } } });

    expect(chatOpsManager.reinitialize).toHaveBeenCalledTimes(1);
  });

  test("does not restart the ChatOps providers for an unrelated catalog", async () => {
    await patch({ modelProviderOverrides: { anthropic: { hidden: true } } });

    expect(chatOpsManager.reinitialize).not.toHaveBeenCalled();
  });
});
