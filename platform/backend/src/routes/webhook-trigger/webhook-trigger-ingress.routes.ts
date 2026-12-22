// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import type { FastifyPluginAsync } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { isRateLimited } from "@/agents/utils";
import { type AllowedCacheKey, CacheKey } from "@/cache-manager";
import { metrics } from "@/observability";
import { WEBHOOK_TRIGGERS_PREFIX } from "@/routes/route-paths";
import { receiveWebhookDelivery } from "@/services/webhook-trigger-intake";
import { ApiError } from "@/types";

const MAX_DELIVERY_BYTES = 256 * 1024;
const RATE_LIMIT_WINDOW_MS = 60_000;
/**
 * Per trigger, counting signed deliveries only: a sender's normal burst, far
 * below what a flood would be. Unsigned requests cannot use it up.
 */
const MAX_DELIVERIES_PER_TRIGGER = 300;
/** Per address: unknown ids cost a lookup each, so probes are capped too. */
const MAX_REQUESTS_PER_ADDRESS = 600;

/**
 * Where senders post to a webhook trigger. Public in the auth middleware: the
 * sender's signature over the exact bytes it sent is the authentication, so
 * this route keeps the body as bytes and parses it only once verified.
 * Registered on the main API port and on the public-endpoints listener.
 */
const webhookTriggerIngressRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.removeAllContentTypeParsers();
  fastify.addContentTypeParser(
    "*",
    { parseAs: "buffer", bodyLimit: MAX_DELIVERY_BYTES },
    (_request, body, done) => done(null, body),
  );

  fastify.withTypeProvider<ZodTypeProvider>().route({
    method: "POST",
    url: `${WEBHOOK_TRIGGERS_PREFIX}:triggerId`,
    bodyLimit: MAX_DELIVERY_BYTES,
    schema: {
      hide: true,
      params: z.object({ triggerId: z.string() }),
    },
    // Before the body is read and before any database work.
    onRequest: async (request) => {
      if (
        await isRateLimited(
          `${CacheKey.WebhookRateLimit}-trigger-ip-${request.ip}` as AllowedCacheKey,
          {
            windowMs: RATE_LIMIT_WINDOW_MS,
            maxRequests: MAX_REQUESTS_PER_ADDRESS,
          },
        )
      ) {
        metrics.webhookTrigger.reportWebhookTriggerRequest("rate_limited");
        throw new ApiError(429, "Too many requests");
      }
    },
    handler: async (request, reply) => {
      const { triggerId } = request.params;
      // Not a uuid: no trigger has that id. Answered like any unknown id.
      if (!z.string().uuid().safeParse(triggerId).success) {
        metrics.webhookTrigger.reportWebhookTriggerRequest("not_found");
        throw new ApiError(404, "Webhook trigger not found");
      }
      const rawBody = Buffer.isBuffer(request.body)
        ? request.body
        : Buffer.alloc(0);
      const result = await receiveWebhookDelivery({
        triggerId,
        rawBody,
        headers: request.headers,
        verifiedDeliveryRateLimited: () =>
          isRateLimited(
            `${CacheKey.WebhookRateLimit}-trigger-${triggerId}` as AllowedCacheKey,
            {
              windowMs: RATE_LIMIT_WINDOW_MS,
              maxRequests: MAX_DELIVERIES_PER_TRIGGER,
            },
          ),
      });
      return reply.status(result.statusCode).send(result.body);
    },
  });
};

export default webhookTriggerIngressRoutes;
