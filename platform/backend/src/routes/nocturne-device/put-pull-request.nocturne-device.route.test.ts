import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { useNocturneTestApp } from "@/test/nocturne-route-app";
import {
  bearer,
  nocturneDeviceApp,
  proposeTo,
  signedInDevice,
} from "./nocturne-device.test-helpers";

describe("PUT /api/nocturne-device/proposals/:id/pull-request", () => {
  const ctx = useNocturneTestApp();
  let app: FastifyInstanceWithZod;

  beforeEach(async () => {
    app = await nocturneDeviceApp();
  });

  afterEach(async () => {
    await app.close();
  });

  const openPullRequest = async (id: string) => {
    const { token } = await signedInDevice({
      organizationId: ctx.organizationId,
      userId: ctx.alice.id,
    });
    return app.inject({
      method: "PUT",
      url: `/api/nocturne-device/proposals/${id}/pull-request`,
      headers: bearer(token),
    });
  };

  test("applies a team proposal as a pull request, and says why one could not be opened", async () => {
    const id = await proposeTo(ctx, {
      user: ctx.alice,
      target: "platform/AGENTS.md",
      withBob: true,
    });

    // No GitHub App is chosen, so the pull request fails and says so.
    const response = await openPullRequest(id);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({
      sink: "pull_request",
      state: "failed",
      url: null,
      error: expect.stringContaining("No GitHub App or GitHub token is chosen"),
    });
  });

  test("a personal proposal is not found, and nothing is applied", async () => {
    const id = await proposeTo(ctx, {
      user: ctx.alice,
      target: "~/.claude/CLAUDE.md",
    });
    expect((await openPullRequest(id)).statusCode).toBe(404);
    const page = await ctx.app.inject({
      method: "GET",
      url: `/api/nocturne/proposals/${id}`,
      headers: ctx.as(ctx.alice),
    });
    expect(page.json().apply).toBeNull();
  });

  test("a call without a device key is refused", async () => {
    const response = await app.inject({
      method: "PUT",
      url: `/api/nocturne-device/proposals/${crypto.randomUUID()}/pull-request`,
    });
    expect(response.statusCode).toBe(401);
  });
});
