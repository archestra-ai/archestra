// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import { createHmac, randomUUID } from "node:crypto";
import { buildCustomAgentRuntime } from "@archestra/shared";
import { eq } from "drizzle-orm";
import { vi } from "vitest";
import {
  handleWebhookTriggerDelivery,
  handleWebhookTriggerDeliveryCleanup,
} from "@/agents/webhook-trigger-delivery";
import { auth as betterAuth } from "@/auth/better-auth";
import db, { schema } from "@/database";
import { enterpriseTier } from "@/enterprise-tier";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { createFastifyInstance } from "@/fastify-instance";
import {
  AgentModel,
  WebhookTriggerDeliveryModel,
  WebhookTriggerModel,
} from "@/models";
import ResourcePermissionPolicyModel from "@/models/resource-permission-policy";
import { secretManager } from "@/secrets-manager";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { setupTestCacheManager } from "@/test/cache-manager";
import type { User } from "@/types";

// The run itself: an LLM call, outside this process.
const mockExecuteA2AMessage = vi.hoisted(() => vi.fn());
vi.mock("@/agents/a2a-executor", () => ({
  executeA2AMessage: mockExecuteA2AMessage,
}));

const SECRET = "a-webhook-signing-secret-0123456789";
const NEXT_SECRET = "the-next-webhook-signing-secret-9876";
/** GitHub's headers, written as anyone would type them. */
const HMAC = {
  signatureHeader: "X-Hub-Signature-256",
  signaturePrefix: "sha256=",
  deliveryIdHeader: "X-GitHub-Delivery",
};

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
        signatureScheme: "hmac_sha256",
        hmac: HMAC,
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

  test("without an enterprise license, management is refused and trigger URLs are not found", async () => {
    const trigger = await createTrigger();
    vi.mocked(enterpriseTier.isCoreActive).mockReturnValue(false);
    const list = await app.inject({
      method: "GET",
      url: `/api/webhook-triggers?agentId=${agentId}`,
    });
    expect(list.statusCode).toBe(403);
    const response = await deliver(trigger.id, "{}", {});
    expect(response.statusCode).toBe(404);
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

    const event = (run: number) =>
      JSON.stringify({ action: "completed", workflow_run: { id: run } });
    expect(
      (await deliver(trigger.id, event(1), signedHeaders(event(1), SECRET)))
        .statusCode,
    ).toBe(202);
    expect(
      (
        await deliver(
          trigger.id,
          event(2),
          signedHeaders(event(2), NEXT_SECRET),
        )
      ).statusCode,
    ).toBe(202);

    const replaceAgain = await app.inject({
      method: "PATCH",
      url: `/api/webhook-triggers/${trigger.id}`,
      payload: { secret: SECRET.toUpperCase() },
    });
    expect(replaceAgain.statusCode).toBe(200);
    expect(replaceAgain.json()).toMatchObject({ hasPreviousSecret: false });
    expect(
      (
        await deliver(
          trigger.id,
          event(3),
          signedHeaders(event(3), NEXT_SECRET),
        )
      ).statusCode,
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
          'Event reference (untrusted data from the webhook sender): {"run":7,"repo":"acme/app","action":"completed"}',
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

    // The run is in the audit log as the trigger's actor; the request itself is not.
    const audited = await db
      .select()
      .from(schema.auditLogsTable)
      .where(eq(schema.auditLogsTable.resourceId, trigger.id));
    expect(
      audited.filter((row) => row.action === "webhookTrigger.delivered"),
    ).toEqual([
      expect.objectContaining({
        organizationId,
        actorId: user.id,
        actorType: "user",
        outcome: "success",
        resourceType: "webhookTrigger",
        resourceName: "CI failures",
        after: expect.objectContaining({
          result: "completed",
          deliveryId,
          agentId,
          fields: { run: 7, repo: "acme/app", action: "completed" },
        }),
      }),
    ]);
  });

  test("a claim is left to its worker; past its lease the delivery is uncertain, never re-run", async () => {
    const trigger = await createTrigger();
    const body = JSON.stringify({ action: "completed" });
    const queued = await deliver(trigger.id, body, signedHeaders(body, SECRET));
    const { deliveryId } = queued.json() as { deliveryId: string };
    const status = async () =>
      (
        await WebhookTriggerDeliveryModel.listForTrigger({
          triggerId: trigger.id,
          limit: 50,
        })
      )[0].status;

    // A worker claimed it; the task arrives again while that worker runs.
    expect((await WebhookTriggerDeliveryModel.claim(deliveryId)).claimed).toBe(
      true,
    );
    await handleWebhookTriggerDelivery({ deliveryId });
    expect(await status()).toBe("dispatching");

    // That worker stopped: once its lease is over, the sweep marks it.
    await db
      .update(schema.webhookTriggerDeliveriesTable)
      .set({ claimedAt: new Date(Date.now() - 11 * 60 * 1000) })
      .where(eq(schema.webhookTriggerDeliveriesTable.id, deliveryId));
    await handleWebhookTriggerDeliveryCleanup();
    expect(await status()).toBe("uncertain");

    await handleWebhookTriggerDelivery({ deliveryId });
    expect(mockExecuteA2AMessage).not.toHaveBeenCalled();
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
        signatureScheme: "hmac_sha256",
        hmac: HMAC,
        secret: SECRET,
      },
    });
    expect([403, 404]).toContain(response.statusCode);
  });

  test("the same signed bytes with a fresh delivery id are a duplicate", async () => {
    const trigger = await createTrigger();
    const body = JSON.stringify({ action: "completed" });
    const captured = signedHeaders(body, SECRET);
    expect((await deliver(trigger.id, body, captured)).statusCode).toBe(202);

    const replayed = await deliver(trigger.id, body, {
      ...captured,
      "x-github-delivery": randomUUID(),
    });
    expect(replayed.statusCode).toBe(200);
    expect(replayed.json()).toEqual({ status: "duplicate" });
  });

  test("changing the scheme cannot keep the old secret verifying", async () => {
    const trigger = await createTrigger();
    const response = await app.inject({
      method: "PATCH",
      url: `/api/webhook-triggers/${trigger.id}`,
      payload: {
        signatureScheme: "standard_webhooks",
        secret: `whsec_${Buffer.alloc(32, 7).toString("base64")}`,
        previousSecretValidSeconds: 600,
      },
    });
    expect(response.statusCode).toBe(400);
  });

  test("HMAC headers are set exactly when the scheme is HMAC-SHA256", async () => {
    const create = (payload: Record<string, unknown>) =>
      app.inject({
        method: "POST",
        url: "/api/webhook-triggers",
        payload: { agentId, name: "x", instructions: "x", ...payload },
      });
    expect((await create({ signatureScheme: "hmac_sha256" })).statusCode).toBe(
      400,
    );
    expect(
      (await create({ signatureScheme: "standard_webhooks", hmac: HMAC }))
        .statusCode,
    ).toBe(400);

    // Switching to Standard Webhooks clears them.
    const trigger = await createTrigger();
    const switched = await app.inject({
      method: "PATCH",
      url: `/api/webhook-triggers/${trigger.id}`,
      payload: {
        signatureScheme: "standard_webhooks",
        secret: `whsec_${Buffer.alloc(32, 7).toString("base64")}`,
      },
    });
    expect(switched.statusCode).toBe(200);
    expect(switched.json()).toMatchObject({
      signatureScheme: "standard_webhooks",
      hmac: null,
    });
  });

  test("the sender's headers can change without a new secret", async () => {
    const trigger = await createTrigger();
    const changed = await app.inject({
      method: "PATCH",
      url: `/api/webhook-triggers/${trigger.id}`,
      payload: { hmac: { signatureHeader: "X-Acme-Signature" } },
    });
    expect(changed.json()).toMatchObject({
      hmac: {
        signatureHeader: "x-acme-signature",
        signaturePrefix: null,
        timestampHeader: null,
        deliveryIdHeader: null,
      },
    });
    const body = JSON.stringify({ action: "completed" });
    expect(
      (await deliver(trigger.id, body, signedHeaders(body, SECRET))).statusCode,
    ).toBe(401);
    const accepted = await deliver(trigger.id, body, {
      "content-type": "application/json",
      "x-acme-signature": createHmac("sha256", SECRET)
        .update(body)
        .digest("base64"),
    });
    expect(accepted.statusCode).toBe(202);
  });

  test("a trigger on a deleted agent neither answers nor can be managed", async () => {
    const trigger = await createTrigger();
    await db
      .update(schema.agentsTable)
      .set({ deletedAt: new Date() })
      .where(eq(schema.agentsTable.id, agentId));

    const body = JSON.stringify({ action: "completed" });
    expect(
      (await deliver(trigger.id, body, signedHeaders(body, SECRET))).statusCode,
    ).toBe(404);
    const read = await app.inject({
      method: "GET",
      url: `/api/webhook-triggers/${trigger.id}`,
    });
    expect(read.statusCode).toBe(404);
  });

  test("cleanup deletes a replaced secret once its grace period is over", async () => {
    const trigger = await createTrigger();
    await app.inject({
      method: "PATCH",
      url: `/api/webhook-triggers/${trigger.id}`,
      payload: { secret: NEXT_SECRET, previousSecretValidSeconds: 600 },
    });
    const rotated = await WebhookTriggerModel.findById(trigger.id);
    const previousSecretId = rotated?.previousSecretId;
    expect(previousSecretId).toBeTruthy();
    await WebhookTriggerModel.update(trigger.id, organizationId, {
      previousSecretExpiresAt: new Date(Date.now() - 1000),
    });

    await handleWebhookTriggerDeliveryCleanup();

    const cleaned = await WebhookTriggerModel.findById(trigger.id);
    expect(cleaned).toMatchObject({
      previousSecretId: null,
      previousSecretExpiresAt: null,
    });
    expect(
      await secretManager().getSecret(previousSecretId as string),
    ).toBeNull();
  });

  test("on an agent holding an organization credential, only someone who may run it can make another person's trigger run", async ({
    makeCustomRole,
    makeMember,
    makeUser,
  }) => {
    await AgentModel.update(agentId, {
      runtime: {
        ...buildCustomAgentRuntime({ image: "example.test/worker:v1" }),
        credentials: [
          {
            key: "DEPLOY_TOKEN",
            credentialId: "deploy-token",
            scope: "shared",
            label: "Deploy token",
            required: true,
          },
        ],
      },
    });
    const trigger = await createTrigger({ enabled: false });
    // An editor of this agent: may change it, but not run its credential.
    const role = await makeCustomRole(organizationId, {
      permission: { agent: ["read"] },
    });
    const editor = await makeUser();
    await makeMember(editor.id, organizationId, { role: role.role });
    const agentKey = {
      organizationId,
      resource: "agent" as const,
      scope: agentId,
    };
    const policy = await ResourcePermissionPolicyModel.find(agentKey);
    await ResourcePermissionPolicyModel.replace({
      ...agentKey,
      revision: policy?.revision ?? 0,
      grants: [
        ...(policy?.grants ?? []),
        {
          subject: { type: "user", id: editor.id },
          actions: ["read", "use", "update"],
        },
      ],
    });
    user = editor;
    const patch = (payload: object) =>
      app.inject({
        method: "PATCH",
        url: `/api/webhook-triggers/${trigger.id}`,
        payload,
      });

    // Each of these would let the editor start runs as the trigger's actor.
    for (const payload of [
      { secret: NEXT_SECRET },
      { enabled: true },
      { filters: {} },
      { cooldownSeconds: null },
    ]) {
      const refused = await patch(payload);
      expect(refused.statusCode, refused.body).toBe(403);
      expect(refused.json().error.message).toContain("organization credential");
    }
    const enable = await app.inject({
      method: "POST",
      url: `/api/webhook-triggers/${trigger.id}/enable`,
    });
    expect(enable.statusCode).toBe(403);

    // Renaming or disabling it cannot.
    const renamed = await patch({ name: "Renamed" });
    expect(renamed.statusCode, renamed.body).toBe(200);
    const disabled = await patch({ enabled: false });
    expect(disabled.statusCode, disabled.body).toBe(200);
  });

  test("a run that began and then failed still holds its group's cooldown", async () => {
    mockExecuteA2AMessage.mockRejectedValue(new Error("model unavailable"));
    const trigger = await createTrigger({ cooldownSeconds: 3600 });
    const event = (run: number) =>
      JSON.stringify({
        action: "completed",
        workflow_run: { id: run },
        repository: { full_name: "acme/app" },
      });
    const queued = await deliver(
      trigger.id,
      event(1),
      signedHeaders(event(1), SECRET),
    );
    const { deliveryId } = queued.json() as { deliveryId: string };
    await handleWebhookTriggerDelivery({ deliveryId });
    const [failed] = await WebhookTriggerDeliveryModel.listForTrigger({
      triggerId: trigger.id,
      limit: 50,
    });
    expect(failed).toMatchObject({
      status: "failed",
      error: "model unavailable",
    });

    const next = await deliver(
      trigger.id,
      event(2),
      signedHeaders(event(2), SECRET),
    );
    expect(next.json()).toMatchObject({ status: "ignored" });
  });

  test("a cooldown runs from when the run began, and a queued delivery holds its group", async () => {
    mockExecuteA2AMessage.mockResolvedValue({ text: "done" });
    const trigger = await createTrigger({ cooldownSeconds: 60 });
    const event = (run: number) =>
      JSON.stringify({
        action: "completed",
        workflow_run: { id: run },
        repository: { full_name: "acme/app" },
      });
    const send = (run: number) =>
      deliver(trigger.id, event(run), signedHeaders(event(run), SECRET));

    const first = await send(1);
    const { deliveryId } = first.json() as { deliveryId: string };
    // It waited in the queue far longer than the cooldown.
    await db
      .update(schema.webhookTriggerDeliveriesTable)
      .set({ createdAt: new Date(Date.now() - 2 * 60 * 60 * 1000) })
      .where(eq(schema.webhookTriggerDeliveriesTable.id, deliveryId));

    expect((await send(2)).json()).toMatchObject({ status: "ignored" });
    await handleWebhookTriggerDelivery({ deliveryId });
    expect((await send(3)).json()).toMatchObject({ status: "ignored" });
  });
});
