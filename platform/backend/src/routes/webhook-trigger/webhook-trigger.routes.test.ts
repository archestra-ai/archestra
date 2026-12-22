// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import { createHmac, randomUUID } from "node:crypto";
import { vi } from "vitest";
import { handleWebhookTriggerDelivery } from "@/agents/webhook-trigger-delivery";
import { auth as betterAuth } from "@/auth/better-auth";
import config from "@/config";
import { enterpriseTier } from "@/enterprise-tier";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { createFastifyInstance } from "@/fastify-instance";
import { WebhookTriggerDeliveryModel, WebhookTriggerModel } from "@/models";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { setupTestCacheManager } from "@/test/cache-manager";
import type { User } from "@/types";

// The run itself: an LLM call, outside this process.
const mockExecuteA2AMessage = vi.hoisted(() => vi.fn());
vi.mock("@/agents/a2a-executor", () => ({
  executeA2AMessage: mockExecuteA2AMessage,
}));

const SECRET = "a-github-webhook-secret-0123456789";
const NEXT_SECRET = "the-next-github-webhook-secret-9876";

function signedHeaders(
  body: string,
  secret: string,
  deliveryId: string = randomUUID(),
) {
  const digest = createHmac("sha256", secret).update(body).digest("hex");
  return {
    "content-type": "application/json",
    "x-hub-signature-256": `sha256=${digest}`,
    "x-github-delivery": deliveryId,
  };
}

// The ingress rate limits live in the distributed cache.
setupTestCacheManager();

describe("webhook trigger routes", () => {
  let app: FastifyInstanceWithZod;
  let user: User;
  let organizationId: string;
  let agentId: string;

  beforeEach(async ({ makeAgent, makeMember, makeOrganization, makeUser }) => {
    config.webhookTriggers.enabled = true;
    vi.spyOn(enterpriseTier, "isCoreActive").mockReturnValue(true);
    vi.spyOn(betterAuth.api, "getSession").mockImplementation(
      async () => ({ user: { id: user.id } }) as never,
    );
    mockExecuteA2AMessage.mockReset();

    user = await makeUser();
    organizationId = (await makeOrganization()).id;
    await makeMember(user.id, organizationId, { role: "admin" });
    agentId = (await makeAgent({ organizationId, agentType: "agent" })).id;

    app = createFastifyInstance();
    app.addHook("onRequest", async (request) => {
      Object.assign(request, { user, organizationId });
    });
    const { default: managementRoutes } =
      await import("./webhook-trigger.routes");
    const { default: ingressRoutes } =
      await import("./webhook-trigger-ingress.routes");
    await app.register(managementRoutes);
    await app.register(ingressRoutes);
  });

  afterEach(async () => {
    config.webhookTriggers.enabled = false;
    vi.restoreAllMocks();
    await app.close();
  });

  async function createTrigger(overrides: Record<string, unknown> = {}) {
    const response = await app.inject({
      method: "POST",
      url: "/api/webhook-triggers",
      payload: {
        agentId,
        name: "CI failures",
        instructions: "Investigate the failed workflow run.",
        signatureScheme: "github",
        secret: SECRET,
        fields: {
          action: "/action",
          run: "/workflow_run/id",
          repo: "/repository/full_name",
        },
        filters: { "/action": ["completed"] },
        groupFields: ["repo"],
        ...overrides,
      },
    });
    expect(response.statusCode).toBe(200);
    return response.json() as {
      id: string;
      url: string;
      hasSecret: boolean;
      enabled: boolean;
    };
  }

  function deliver(
    triggerId: string,
    body: string,
    headers: Record<string, string>,
  ) {
    return app.inject({
      method: "POST",
      url: `/api/webhooks/triggers/${triggerId}`,
      payload: body,
      headers,
    });
  }

  test("is not found while the flag is off", async () => {
    config.webhookTriggers.enabled = false;
    const list = await app.inject({
      method: "GET",
      url: `/api/webhook-triggers?agentId=${agentId}`,
    });
    expect(list.statusCode).toBe(404);
  });

  test("creating returns the URL and never the secret", async () => {
    const trigger = await createTrigger();
    expect(trigger).toMatchObject({ hasSecret: true, enabled: true });
    expect(trigger.url).toMatch(
      new RegExp(`/api/webhooks/triggers/${trigger.id}$`),
    );
    expect(JSON.stringify(trigger)).not.toContain(SECRET);
  });

  test("a signed delivery is queued once; its retry is a duplicate", async () => {
    const trigger = await createTrigger();
    const body = JSON.stringify({
      action: "completed",
      workflow_run: { id: 42 },
      repository: { full_name: "acme/app" },
      secret_field_never_forwarded: "x",
    });
    const headers = signedHeaders(body, SECRET);

    const first = await deliver(trigger.id, body, headers);
    expect(first.statusCode).toBe(202);
    expect(first.json()).toMatchObject({ status: "queued" });

    const retry = await deliver(trigger.id, body, headers);
    expect(retry.statusCode).toBe(200);
    expect(retry.json()).toEqual({ status: "duplicate" });

    const deliveries = await WebhookTriggerDeliveryModel.listForTrigger({
      triggerId: trigger.id,
      limit: 50,
    });
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]).toMatchObject({
      status: "queued",
      reference: { action: "completed", run: 42, repo: "acme/app" },
    });
    expect(deliveries[0].message).not.toContain("secret_field_never_forwarded");
  });

  test("refuses what it cannot verify or use", async () => {
    const trigger = await createTrigger();
    const body = JSON.stringify({ action: "completed" });

    const unsigned = await deliver(trigger.id, body, {
      "content-type": "application/json",
    });
    expect(unsigned.statusCode).toBe(401);

    const wrongKey = await deliver(
      trigger.id,
      body,
      signedHeaders(body, "not-the-secret-at-all-000000"),
    );
    expect(wrongKey.statusCode).toBe(401);

    const notJson = "not json";
    const invalid = await deliver(
      trigger.id,
      notJson,
      signedHeaders(notJson, SECRET),
    );
    expect(invalid.statusCode).toBe(400);

    const filtered = JSON.stringify({ action: "requested" });
    const ignored = await deliver(
      trigger.id,
      filtered,
      signedHeaders(filtered, SECRET),
    );
    expect(ignored.statusCode).toBe(200);
    expect(ignored.json()).toEqual({ status: "ignored" });

    const nested = JSON.stringify({
      action: "completed",
      workflow_run: { id: { nested: true } },
    });
    const objectField = await deliver(
      trigger.id,
      nested,
      signedHeaders(nested, SECRET),
    );
    expect(objectField.statusCode).toBe(400);

    expect(
      await WebhookTriggerDeliveryModel.listForTrigger({
        triggerId: trigger.id,
        limit: 50,
      }),
    ).toHaveLength(0);
  });

  test("unknown, malformed and disabled triggers answer the same 404", async () => {
    const trigger = await createTrigger();
    const body = JSON.stringify({ action: "completed" });
    const headers = signedHeaders(body, SECRET);

    expect((await deliver(randomUUID(), body, headers)).statusCode).toBe(404);
    expect((await deliver("not-a-uuid", body, headers)).statusCode).toBe(404);

    const disable = await app.inject({
      method: "POST",
      url: `/api/webhook-triggers/${trigger.id}/disable`,
    });
    expect(disable.statusCode).toBe(200);
    expect((await deliver(trigger.id, body, headers)).statusCode).toBe(404);
  });

  test("a cooldown records later deliveries of the same group as ignored", async () => {
    const trigger = await createTrigger({ cooldownSeconds: 3600 });
    const payload = (run: number, repo: string) =>
      JSON.stringify({
        action: "completed",
        workflow_run: { id: run },
        repository: { full_name: repo },
      });

    const first = payload(1, "acme/app");
    expect(
      (await deliver(trigger.id, first, signedHeaders(first, SECRET)))
        .statusCode,
    ).toBe(202);

    const sameRepo = payload(2, "acme/app");
    const cooled = await deliver(
      trigger.id,
      sameRepo,
      signedHeaders(sameRepo, SECRET),
    );
    expect(cooled.statusCode).toBe(200);
    expect(cooled.json()).toMatchObject({ status: "ignored" });

    const otherRepo = payload(3, "acme/api");
    expect(
      (await deliver(trigger.id, otherRepo, signedHeaders(otherRepo, SECRET)))
        .statusCode,
    ).toBe(202);

    const statuses = (
      await WebhookTriggerDeliveryModel.listForTrigger({
        triggerId: trigger.id,
        limit: 50,
      })
    ).map((delivery) => delivery.status);
    expect(statuses.sort()).toEqual(["ignored_cooldown", "queued", "queued"]);
  });

  test("a replaced secret keeps verifying for its grace period only", async () => {
    const trigger = await createTrigger();
    const rotate = await app.inject({
      method: "PATCH",
      url: `/api/webhook-triggers/${trigger.id}`,
      payload: { secret: NEXT_SECRET, previousSecretValidSeconds: 600 },
    });
    expect(rotate.statusCode).toBe(200);
    expect(rotate.json()).toMatchObject({ hasPreviousSecret: true });

    const body = JSON.stringify({ action: "completed" });
    expect(
      (await deliver(trigger.id, body, signedHeaders(body, SECRET))).statusCode,
    ).toBe(202);
    expect(
      (await deliver(trigger.id, body, signedHeaders(body, NEXT_SECRET)))
        .statusCode,
    ).toBe(202);

    const replaceAgain = await app.inject({
      method: "PATCH",
      url: `/api/webhook-triggers/${trigger.id}`,
      payload: { secret: SECRET.toUpperCase() },
    });
    expect(replaceAgain.statusCode).toBe(200);
    expect(replaceAgain.json()).toMatchObject({ hasPreviousSecret: false });
    expect(
      (await deliver(trigger.id, body, signedHeaders(body, NEXT_SECRET)))
        .statusCode,
    ).toBe(401);
  });

  test("a queued delivery runs once, as the trigger's actor", async () => {
    mockExecuteA2AMessage.mockResolvedValue({ text: "done" });
    const trigger = await createTrigger();
    const body = JSON.stringify({
      action: "completed",
      workflow_run: { id: 7 },
      repository: { full_name: "acme/app" },
    });
    const queued = await deliver(trigger.id, body, signedHeaders(body, SECRET));
    const { deliveryId } = queued.json() as { deliveryId: string };

    await handleWebhookTriggerDelivery({ deliveryId });
    expect(mockExecuteA2AMessage).toHaveBeenCalledTimes(1);
    expect(mockExecuteA2AMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId,
        organizationId,
        userId: user.id,
        source: "webhook-trigger",
        // Field order is the stored field map's, which Postgres normalizes.
        message:
          "Investigate the failed workflow run.\n\n" +
          'Event reference (untrusted data from a GitHub webhook): {"run":7,"repo":"acme/app","action":"completed"}',
      }),
    );
    const [completed] = await WebhookTriggerDeliveryModel.listForTrigger({
      triggerId: trigger.id,
      limit: 50,
    });
    expect(completed.status).toBe("completed");

    // A second attempt never starts it again.
    await handleWebhookTriggerDelivery({ deliveryId });
    expect(mockExecuteA2AMessage).toHaveBeenCalledTimes(1);
  });

  test("a delivery found mid-dispatch is marked uncertain, not re-run", async () => {
    const trigger = await createTrigger();
    const body = JSON.stringify({ action: "completed" });
    const queued = await deliver(trigger.id, body, signedHeaders(body, SECRET));
    const { deliveryId } = queued.json() as { deliveryId: string };

    // A worker claimed it and was lost before recording what happened.
    expect((await WebhookTriggerDeliveryModel.claim(deliveryId)).claimed).toBe(
      true,
    );
    await handleWebhookTriggerDelivery({ deliveryId });

    expect(mockExecuteA2AMessage).not.toHaveBeenCalled();
    const [delivery] = await WebhookTriggerDeliveryModel.listForTrigger({
      triggerId: trigger.id,
      limit: 50,
    });
    expect(delivery.status).toBe("uncertain");
  });

  test("a delivery whose trigger was disabled after acceptance fails without running", async () => {
    const trigger = await createTrigger();
    const body = JSON.stringify({ action: "completed" });
    const queued = await deliver(trigger.id, body, signedHeaders(body, SECRET));
    const { deliveryId } = queued.json() as { deliveryId: string };
    await WebhookTriggerModel.update(trigger.id, organizationId, {
      enabled: false,
    });

    await handleWebhookTriggerDelivery({ deliveryId });

    expect(mockExecuteA2AMessage).not.toHaveBeenCalled();
    const [delivery] = await WebhookTriggerDeliveryModel.listForTrigger({
      triggerId: trigger.id,
      limit: 50,
    });
    expect(delivery).toMatchObject({
      status: "failed",
      error: "Trigger was disabled",
    });
  });

  test("a member who cannot edit the agent cannot add a trigger to it", async ({
    makeMember,
    makeUser,
  }) => {
    const member = await makeUser();
    await makeMember(member.id, organizationId, { role: "member" });
    user = member;

    const response = await app.inject({
      method: "POST",
      url: "/api/webhook-triggers",
      payload: {
        agentId,
        name: "Not allowed",
        instructions: "x",
        signatureScheme: "github",
        secret: SECRET,
      },
    });
    expect([403, 404]).toContain(response.statusCode);
  });
});
