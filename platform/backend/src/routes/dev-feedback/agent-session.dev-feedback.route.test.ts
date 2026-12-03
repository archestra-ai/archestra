import { randomUUID } from "node:crypto";
import { type MockInstance, vi } from "vitest";
import { isChannelThreadActive } from "@/agents/chatops/channel-activation";
import { chatOpsManager } from "@/agents/chatops/chatops-manager";
import type SlackProvider from "@/agents/chatops/slack-provider";
import { ChatOpsChannelBindingModel } from "@/models";
import { beforeEach, describe, expect, test } from "@/test";
import { setupTestCacheManager } from "@/test/cache-manager";
import { FakeSlack } from "@/test/fake-slack";
import { useMswServer } from "@/test/msw";
import { useRouteTestApp } from "@/test/route-test-app";
import { drainBackgroundWork } from "@/utils/background-work";
import devFeedbackRoutes from "./dev-feedback.routes";

setupTestCacheManager();

describe("handing a UI feedback comment to the channel's agent", () => {
  const ctx = useRouteTestApp(devFeedbackRoutes);
  const server = useMswServer();
  let slack: FakeSlack;
  let processMessage: MockInstance<typeof chatOpsManager.processMessage>;

  beforeEach(async ({ makeAgent }) => {
    slack = new FakeSlack(`C${randomUUID().slice(0, 8)}`);
    await slack.configureAsDevFeedbackChannel();
    server.use(...slack.handlers());
    const agent = await makeAgent({
      organizationId: ctx.organizationId,
      name: "Lobster",
    });
    await ChatOpsChannelBindingModel.create({
      organizationId: ctx.organizationId,
      provider: "slack",
      channelId: slack.channel,
      workspaceId: "T1",
      agentId: agent.id,
    });
    vi.spyOn(chatOpsManager, "getSlackProvider").mockReturnValue({
      providerId: "slack",
      getWorkspaceId: () => "T1",
    } as unknown as SlackProvider);
    processMessage = vi
      .spyOn(chatOpsManager, "processMessage")
      .mockResolvedValue({ success: true });
  });

  test("the setup names the agent that answers in the channel", async () => {
    const response = await ctx.app.inject({
      method: "GET",
      url: "/api/dev-feedback/setup",
    });

    expect(response.json()).toEqual({
      configured: true,
      channelName: "ui-feedback",
      agentName: "Lobster",
    });
  });

  test("runs the agent in the comment's thread as the commenter, with the screenshot", async () => {
    slack.userIdsByEmail.set(ctx.user.email, "U123");

    const response = await ctx.app.inject({
      method: "POST",
      url: "/api/dev-feedback/comments",
      payload: commentBody({ startAgentSession: true }),
    });
    await drainBackgroundWork();

    expect(response.statusCode).toBe(200);
    const comment = response.json();
    expect(processMessage).toHaveBeenCalledTimes(1);
    const { message } = processMessage.mock.calls[0][0];
    expect(message).toMatchObject({
      messageId: comment.id,
      channelId: slack.channel,
      workspaceId: "T1",
      threadId: comment.id,
      senderId: "U123",
      senderEmail: ctx.user.email,
      isThreadReply: false,
      metadata: { botMentioned: true },
      attachments: [
        {
          contentType: "image/jpeg",
          contentBase64: "/9j/4AAQ",
          name: "screenshot.jpg",
        },
      ],
    });
    expect(message.text).toContain("Start a coding session to fix");
    expect(message.text).toContain("Feedback: The banner wraps badly");
    expect(message.text).toContain(
      "Page: https://frontend.example.test/chat/8f3a (route /chat/[conversationId])",
    );
    expect(message.text).toContain(`Slack thread: ${comment.permalink}`);
    // Follow-ups in the thread reach the agent without an @mention.
    expect(
      await isChannelThreadActive({
        provider: "slack",
        channelId: slack.channel,
        threadId: comment.id,
      }),
    ).toBe(true);
  });

  test("leaves the comment alone unless asked to", async () => {
    slack.userIdsByEmail.set(ctx.user.email, "U123");

    const response = await ctx.app.inject({
      method: "POST",
      url: "/api/dev-feedback/comments",
      payload: commentBody(),
    });
    await drainBackgroundWork();

    expect(response.statusCode).toBe(200);
    expect(processMessage).not.toHaveBeenCalled();
  });

  test("says in the thread why no agent started when the commenter has no Slack account", async () => {
    const response = await ctx.app.inject({
      method: "POST",
      url: "/api/dev-feedback/comments",
      payload: commentBody({ startAgentSession: true }),
    });
    await drainBackgroundWork();

    expect(response.statusCode).toBe(200);
    expect(processMessage).not.toHaveBeenCalled();
    const notice = slack.messages.find(
      (message) => message.threadTs === response.json().id,
    );
    expect(notice?.text).toBe(
      `Lobster did not start: no Slack account in this workspace uses ${ctx.user.email}.`,
    );
  });
});

function commentBody(overrides: Record<string, unknown> = {}) {
  return {
    route: "/chat/[conversationId]",
    url: "https://frontend.example.test/chat/8f3a",
    selector: '[data-testid="private-mode-banner"] > p:nth-of-type(1)',
    label: 'private-mode-banner › p "Use this mode for…"',
    elementX: 0.4,
    elementY: 0.5,
    viewportX: 0.3,
    viewportY: 0.2,
    viewport: "1440x900",
    text: "The banner wraps badly",
    screenshot: { mimeType: "image/jpeg", base64: "/9j/4AAQ" },
    ...overrides,
  };
}
