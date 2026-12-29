import { describe, expect, test } from "vitest";
import { createFastifyInstance } from "@/fastify-instance";
import { incomingEmailWebhookRoutes } from "./incoming-email";

/**
 * The webhook is its own plugin so the public-endpoints listener
 * (ARCHESTRA_PUBLIC_ENDPOINTS_PORT) can serve it alone. No email provider is
 * configured in tests, so a request that reaches the handler gets the
 * handler's own 400, and a missing route gets a 404.
 */
describe("incoming email webhook plugin", () => {
  test("serves the webhook without the email settings routes", async () => {
    const app = createFastifyInstance();
    await app.register(incomingEmailWebhookRoutes);

    const webhook = await app.inject({
      method: "POST",
      url: "/api/webhooks/incoming-email",
      payload: { value: [] },
    });
    expect(webhook.statusCode).toBe(400);
    expect(webhook.json()).toEqual({
      error: "Incoming email provider not configured",
    });

    for (const [method, url] of [
      ["GET", "/api/incoming-email/status"],
      ["POST", "/api/incoming-email/setup"],
      ["POST", "/api/incoming-email/renew"],
    ] as const) {
      const response = await app.inject({ method, url, payload: {} });
      expect(response.statusCode).toBe(404);
    }
    await app.close();
  });
});
