import { vi } from "vitest";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { createFastifyInstance } from "@/fastify-instance";
import { ChatOpsChannelBindingModel } from "@/models";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { setupTestCacheManager } from "@/test/cache-manager";
import type { User } from "@/types";
import chatopsRoutes from "./chatops";

vi.mock("@/agents/chatops/chatops-manager", () => ({
  chatOpsManager: {
    reinitialize: vi.fn(),
    getMSTeamsProvider: vi.fn(() => null),
    getSlackProvider: vi.fn(() => null),
    getTelegramProvider: vi.fn(() => null),
    processMessage: vi.fn(),
    getAccessibleChatopsAgents: vi.fn(),
  },
}));

/**
 * The participation mode on `PATCH /api/chatops/bindings/:id`, and how it
 * stays in step with "answer all messages": the two are one choice on screen.
 */
describe.each(["slack", "ms-teams"] as const)(
  "PATCH /api/chatops/bindings/:id — participation mode (%s)",
  (provider) => {
    setupTestCacheManager();
    let app: FastifyInstanceWithZod;
    let user: User;
    let organizationId: string;
    let bindingId: string;

    beforeEach(async ({ makeOrganization, makeAdmin }) => {
      organizationId = (await makeOrganization()).id;
      user = await makeAdmin();
      bindingId = (
        await ChatOpsChannelBindingModel.create({
          organizationId,
          provider,
          channelId: `C${crypto.randomUUID().slice(0, 10)}`,
          workspaceId: `T${crypto.randomUUID().slice(0, 10)}`,
          channelName: "support",
        })
      ).id;

      app = createFastifyInstance();
      app.addHook("onRequest", async (request) => {
        Object.assign(request, { user, organizationId });
      });
      await app.register(chatopsRoutes);
    });

    afterEach(async () => {
      vi.restoreAllMocks();
      await app.close();
    });

    const patch = (payload: Record<string, unknown>) =>
      app.inject({
        method: "PATCH",
        url: `/api/chatops/bindings/${bindingId}`,
        payload,
      });

    test("a channel starts in the default mode", async () => {
      const response = await patch({ channelInstructions: "Be brief." });

      expect(response.json()).toMatchObject({
        participationMode: "thread",
        answerAllMessages: false,
      });
    });

    test.each(["mentions_only", "new_conversations", "commands_only"] as const)(
      "saves %s",
      async (participationMode) => {
        const response = await patch({ participationMode });

        expect(response.statusCode).toBe(200);
        expect(response.json()).toMatchObject({
          participationMode,
          answerAllMessages: false,
        });
      },
    );

    test("choosing a mode turns off answering every message", async () => {
      await patch({ answerAllMessages: true });

      const response = await patch({ participationMode: "mentions_only" });

      expect(response.json()).toMatchObject({
        participationMode: "mentions_only",
        answerAllMessages: false,
      });
    });

    test("answering every message returns the mode to its default", async () => {
      await patch({ participationMode: "commands_only" });

      const response = await patch({ answerAllMessages: true });

      expect(response.json()).toMatchObject({
        participationMode: "thread",
        answerAllMessages: true,
      });
    });

    test("turning off answering every message leaves the mode alone", async () => {
      await patch({ participationMode: "new_conversations" });

      const response = await patch({ answerAllMessages: false });

      expect(response.json()).toMatchObject({
        participationMode: "new_conversations",
        answerAllMessages: false,
      });
    });

    test("refuses a mode that does not exist", async () => {
      expect((await patch({ participationMode: "sometimes" })).statusCode).toBe(
        400,
      );
    });
  },
);
