// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import { RouteId } from "@archestra/shared";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import {
  createWebhookTrigger,
  deleteWebhookTrigger,
  getWebhookTrigger,
  listWebhookTriggerDeliveries,
  listWebhookTriggers,
  setWebhookTriggerEnabled,
  updateWebhookTrigger,
} from "@/services/webhook-trigger-management";
import {
  constructResponseSchema,
  CreateWebhookTriggerBodySchema,
  DeleteObjectResponseSchema,
  ListWebhookTriggerDeliveriesQuerySchema,
  ListWebhookTriggersQuerySchema,
  UpdateWebhookTriggerBodySchema,
  WebhookTriggerDeliveryResponseSchema,
  WebhookTriggerResponseSchema,
} from "@/types";

const TAGS = ["Webhook Triggers"];
const IdParamsSchema = z.object({ id: z.string().uuid() });

/**
 * Manage webhook triggers: signed endpoints that start an agent run. Reading
 * one takes read access to its agent; changing one takes update access.
 */
const webhookTriggerRoutes: FastifyPluginAsyncZod = async (fastify) => {
  fastify.get(
    "/api/webhook-triggers",
    {
      schema: {
        operationId: RouteId.GetWebhookTriggers,
        description: "List an agent's webhook triggers.",
        tags: TAGS,
        querystring: ListWebhookTriggersQuerySchema,
        response: constructResponseSchema(
          z.array(WebhookTriggerResponseSchema),
        ),
      },
    },
    async (request, reply) =>
      reply.send(
        await listWebhookTriggers({
          ...callerOf(request),
          agentId: request.query.agentId,
        }),
      ),
  );

  fastify.post(
    "/api/webhook-triggers",
    {
      schema: {
        operationId: RouteId.CreateWebhookTrigger,
        description:
          "Create a webhook trigger: a URL a sender (Sentry, Grafana, GitHub, or any Standard Webhooks sender) posts signed events to, each starting a run of the agent. The secret is write-only.",
        tags: TAGS,
        body: CreateWebhookTriggerBodySchema,
        response: constructResponseSchema(WebhookTriggerResponseSchema),
      },
    },
    async (request, reply) =>
      reply.send(
        await createWebhookTrigger({
          ...callerOf(request),
          body: request.body,
        }),
      ),
  );

  fastify.get(
    "/api/webhook-triggers/:id",
    {
      schema: {
        operationId: RouteId.GetWebhookTrigger,
        description: "Get a webhook trigger.",
        tags: TAGS,
        params: IdParamsSchema,
        response: constructResponseSchema(WebhookTriggerResponseSchema),
      },
    },
    async (request, reply) =>
      reply.send(
        await getWebhookTrigger({
          ...callerOf(request),
          id: request.params.id,
        }),
      ),
  );

  fastify.patch(
    "/api/webhook-triggers/:id",
    {
      schema: {
        operationId: RouteId.UpdateWebhookTrigger,
        description:
          "Update a webhook trigger. A new secret replaces the old one, which can keep verifying for a while (previousSecretValidSeconds) so the sender can switch over.",
        tags: TAGS,
        params: IdParamsSchema,
        body: UpdateWebhookTriggerBodySchema,
        response: constructResponseSchema(WebhookTriggerResponseSchema),
      },
    },
    async (request, reply) =>
      reply.send(
        await updateWebhookTrigger({
          ...callerOf(request),
          id: request.params.id,
          body: request.body,
        }),
      ),
  );

  fastify.delete(
    "/api/webhook-triggers/:id",
    {
      schema: {
        operationId: RouteId.DeleteWebhookTrigger,
        description:
          "Delete a webhook trigger, its secrets and its delivery history.",
        tags: TAGS,
        params: IdParamsSchema,
        response: constructResponseSchema(DeleteObjectResponseSchema),
      },
    },
    async (request, reply) => {
      await deleteWebhookTrigger({
        ...callerOf(request),
        id: request.params.id,
      });
      return reply.send({ success: true });
    },
  );

  for (const [enabled, operationId, verb] of [
    [true, RouteId.EnableWebhookTrigger, "enable"],
    [false, RouteId.DisableWebhookTrigger, "disable"],
  ] as const) {
    fastify.post(
      `/api/webhook-triggers/:id/${verb}`,
      {
        schema: {
          operationId,
          description: enabled
            ? "Enable a webhook trigger. It needs a secret."
            : "Disable a webhook trigger: its URL answers 404 until enabled again.",
          tags: TAGS,
          params: IdParamsSchema,
          response: constructResponseSchema(WebhookTriggerResponseSchema),
        },
      },
      async (request, reply) =>
        reply.send(
          await setWebhookTriggerEnabled({
            ...callerOf(request),
            id: request.params.id,
            enabled,
          }),
        ),
    );
  }

  fastify.get(
    "/api/webhook-triggers/:id/deliveries",
    {
      schema: {
        operationId: RouteId.GetWebhookTriggerDeliveries,
        description:
          "A webhook trigger's recent deliveries, newest first: what each one was and whether its run started. Kept for 30 days.",
        tags: TAGS,
        params: IdParamsSchema,
        querystring: ListWebhookTriggerDeliveriesQuerySchema,
        response: constructResponseSchema(
          z.array(WebhookTriggerDeliveryResponseSchema),
        ),
      },
    },
    async (request, reply) =>
      reply.send(
        await listWebhookTriggerDeliveries({
          ...callerOf(request),
          id: request.params.id,
          limit: request.query.limit,
        }),
      ),
  );
};

function callerOf(request: { user: { id: string }; organizationId: string }) {
  return { userId: request.user.id, organizationId: request.organizationId };
}

export default webhookTriggerRoutes;
