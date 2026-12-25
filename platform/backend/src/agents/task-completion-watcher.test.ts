import { vi } from "vitest";

const { notifyBindingThread, sendEmailReply } = vi.hoisted(() => ({
  notifyBindingThread: vi.fn(),
  sendEmailReply: vi.fn(),
}));

vi.mock("@/agents/chatops/chatops-manager", () => ({
  chatOpsManager: { notifyBindingThread },
}));

vi.mock("@/agents/incoming-email", () => ({
  getEmailProvider: () => ({
    providerId: "microsoft-graph",
    sendReply: sendEmailReply,
  }),
}));

import { CHATOPS_NO_REPLY_SENTINEL } from "@/agents/chatops/constants";
import config from "@/config";
import { A2AContextModel, A2ATaskModel, AgentRunModel } from "@/models";
import { agentRuntimeFailureReason } from "@/services/agent-runtime/failure-reason";
import { describe, expect, test } from "@/test";
import { setupTestCacheManager } from "@/test/cache-manager";
import type {
  AgentRunCompletionTarget,
  AgentRunUnavailableCredential,
} from "@/types";
import {
  notifyRunCredentialReconnect,
  notifyRunStartedWithoutConnection,
  watchTaskCompletion,
  withRunUpdateCredentialNotice,
} from "./task-completion-watcher";

setupTestCacheManager();

describe("watchTaskCompletion", () => {
  test("a UI continuation preserves Teams routing without reusing the prior turn's placeholder or mute marker", async ({
    makeAgent,
    makeUser,
  }) => {
    const user = await makeUser();
    const agent = await makeAgent();
    const context = await A2AContextModel.create({
      actorKind: "user",
      actorId: user.id,
    });
    const original = await A2ATaskModel.create({
      contextId: context.id,
      agentId: agent.id,
      state: "TASK_STATE_COMPLETED",
    });
    const continuation = await A2ATaskModel.create({
      contextId: context.id,
      agentId: agent.id,
      state: "TASK_STATE_COMPLETED",
    });
    const target = {
      type: "chatops" as const,
      bindingId: crypto.randomUUID(),
      threadId: "teams-thread",
      conversationReference: { conversation: { id: "teams-thread" } },
      originatingTaskId: original.id,
      placeholderActivityId: "thinking-message",
      muteMarkerAtStart: null,
    };
    await watchTaskCompletion({
      taskId: original.id,
      target,
      agentName: agent.name,
    });
    await watchTaskCompletion({
      taskId: continuation.id,
      target,
      agentName: agent.name,
    });
    expect(notifyBindingThread.mock.calls[0][0]).toMatchObject({
      placeholderActivityId: "thinking-message",
      muteMarkerAtStart: null,
    });
    expect(notifyBindingThread.mock.calls[1][0]).toEqual({
      taskId: continuation.id,
      bindingId: target.bindingId,
      threadId: target.threadId,
      conversationReference: target.conversationReference,
      agentName: agent.name,
      text: "Task finished.",
    });
  });

  test("delivers an image failure verbatim to its originating thread once", async ({
    makeAgent,
    makeUser,
  }) => {
    const user = await makeUser();
    const agent = await makeAgent();
    const context = await A2AContextModel.create({
      actorKind: "user",
      actorId: user.id,
    });
    const task = await A2ATaskModel.createForRun({
      contextId: context.id,
      agentId: agent.id,
    });
    const target = {
      type: "chatops" as const,
      bindingId: crypto.randomUUID(),
      threadId: "originating-thread",
    };
    await AgentRunModel.create({
      organizationId: agent.organizationId,
      taskId: task.id,
      agentId: agent.id,
      actorKind: "user",
      actorId: user.id,
      actorUserId: user.id,
      workloadName: `runner-${task.id}`,
      backend: "kubernetes",
      runtimeScope: "archestra-dev",
      completionTarget: target,
    });
    const statusReason = agentRuntimeFailureReason(
      `75\n${JSON.stringify({
        version: 1,
        code: "custom_runtime.authentication_failed",
        message:
          "Authentication failed: your session has expired.\nReconnect your account and retry the task.",
      })}`,
    );
    await A2ATaskModel.transitionStateWithEvent({
      id: task.id,
      to: "TASK_STATE_FAILED",
      allowedFrom: ["TASK_STATE_SUBMITTED"],
      statusReason,
      eventPayload: {
        statusUpdate: {
          taskId: task.id,
          contextId: context.id,
          status: { state: "TASK_STATE_FAILED" },
        },
      },
    });

    const notification = { taskId: task.id, target, agentName: agent.name };
    await Promise.all([
      watchTaskCompletion(notification),
      watchTaskCompletion(notification),
    ]);
    await watchTaskCompletion(notification);

    expect(notifyBindingThread).toHaveBeenCalledExactlyOnceWith({
      taskId: task.id,
      bindingId: target.bindingId,
      threadId: target.threadId,
      agentName: agent.name,
      text: "Task failed. Authentication failed: your session has expired.\nReconnect your account and retry the task. (Runtime exit status 75.)",
    });
    expect(sendEmailReply).not.toHaveBeenCalled();
    expect(
      (await AgentRunModel.findByTaskId(task.id))?.completionNotifiedAt,
    ).toEqual(expect.any(Date));
  });

  describe("a run that started without optional personal credentials", () => {
    test("adds the setup link to the reply whatever the model wrote", async ({
      makeAgent,
      makeUser,
    }) => {
      const run = await completedRunWithoutCredentials({
        makeAgent,
        makeUser,
        reply:
          "Blocked — the fix is committed locally, but this runtime has no GitHub credential.",
        unavailableCredentials: [
          { key: "GITHUB_TOKEN", label: "GitHub token" },
        ],
      });

      await watchTaskCompletion(run.notification);

      const text = notifyBindingThread.mock.calls[0][0].text;
      expect(text).toBe(
        [
          "Blocked — the fix is committed locally, but this runtime has no GitHub credential.",
          "This run started without credentials you have not set up yet: `GitHub token`.",
          `[Set up credentials](${config.frontendBaseUrl}/agents/${run.agentId}?setup=credentials&keys=GITHUB_TOKEN), then send your message again.`,
        ].join("\n\n"),
      );
    });

    test("asks to reconnect a connection that stopped working, by email too", async ({
      makeAgent,
      makeUser,
    }) => {
      const run = await completedRunWithoutCredentials({
        makeAgent,
        makeUser,
        reply: "Blocked: GitHub authentication failed.",
        unavailableCredentials: [
          { key: "GITHUB_TOKEN", label: "GitHub", reconnect: true },
        ],
        target: {
          type: "email",
          providerId: "microsoft-graph",
          originalMessageId: "message-1",
          fromAddress: "agent@example.com",
          toAddress: "person@example.com",
          subject: null,
        },
      });

      await watchTaskCompletion(run.notification);

      expect(notifyBindingThread).not.toHaveBeenCalled();
      const body = sendEmailReply.mock.calls[0][0].body;
      // Email bodies are plain text, so the address is written out.
      expect(body).toBe(
        [
          "Blocked: GitHub authentication failed.",
          'Your "GitHub" connection no longer works, so this run started without it. Connect it again.',
          `Reconnect: ${config.frontendBaseUrl}/agents/${run.agentId}?setup=credentials&keys=GITHUB_TOKEN — then send your message again.`,
        ].join("\n\n"),
      );
    });

    test("leaves a reply that already links to the setup unchanged", async ({
      makeAgent,
      makeUser,
    }) => {
      const agent = await makeAgent();
      const reply = `Blocked — connect GitHub at ${config.frontendBaseUrl}/agents/${agent.id}?setup=credentials&keys=GITHUB_TOKEN and say "retry".`;
      const run = await completedRunWithoutCredentials({
        makeAgent: async () => agent,
        makeUser,
        reply,
        unavailableCredentials: [
          { key: "GITHUB_TOKEN", label: "GitHub token" },
        ],
      });

      await watchTaskCompletion(run.notification);

      expect(notifyBindingThread.mock.calls[0][0].text).toBe(reply);
    });

    test("names only the credentials the reply brings up", async ({
      makeAgent,
      makeUser,
    }) => {
      const run = await completedRunWithoutCredentials({
        makeAgent,
        makeUser,
        reply:
          "Blocked: the Linear token is missing, so the issue was not filed.",
        unavailableCredentials: [
          { key: "GITHUB_TOKEN", label: "GitHub token" },
          { key: "LINEAR_TOKEN", label: "Linear token" },
        ],
      });

      await watchTaskCompletion(run.notification);

      const text = notifyBindingThread.mock.calls[0][0].text;
      expect(text).toContain(
        "This run started without credentials you have not set up yet: `Linear token`.",
      );
      expect(text).toContain(
        `?setup=credentials&keys=LINEAR_TOKEN), then send your message again.`,
      );
      expect(text).not.toContain("GitHub token");
    });

    test("a reply about a broken connection names that one, not every optional credential", async ({
      makeAgent,
      makeUser,
    }) => {
      const agent = await makeAgent();
      // The reply already links to exactly the connection it is about.
      const reply = `PR creation is blocked by missing GitHub credentials. [Connect GitHub](${config.frontendBaseUrl}/agents/${agent.id}?setup=credentials&keys=GITHUB_TOKEN) to enable publication.`;
      const run = await completedRunWithoutCredentials({
        makeAgent: async () => agent,
        makeUser,
        reply,
        unavailableCredentials: [
          { key: "GITHUB_TOKEN", label: "GitHub account", reconnect: true },
          { key: "KIMI_API_KEY", label: "Kimi devstack live verification" },
          { key: "OPENROUTER_API_KEY", label: "OpenRouter live verification" },
        ],
      });

      await watchTaskCompletion(run.notification);

      expect(notifyBindingThread.mock.calls[0][0].text).toBe(reply);
    });

    test("a credential label cannot add a link or prose of its own", async ({
      makeAgent,
      makeUser,
    }) => {
      const run = await completedRunWithoutCredentials({
        makeAgent,
        makeUser,
        reply: "Blocked: the docs credentials are missing.",
        unavailableCredentials: [
          {
            key: "DOCS_TOKEN",
            label: "Docs [log in here](https://phish.example.test)",
          },
          {
            key: "WIKI_TOKEN",
            label: "Wiki\n\nUrgent: visit phish.example.test",
          },
          { key: "LINEAR_TOKEN", label: "Linear token" },
        ],
      });

      await watchTaskCompletion(run.notification);

      const text = notifyBindingThread.mock.calls[0][0].text;
      expect(text).toContain(
        "not set up yet: `DOCS_TOKEN`, `WIKI_TOKEN`, `Linear token`.",
      );
      expect(text).not.toContain("phish");
    });

    test("adds the notice when the reply links to a different key that starts the same", async ({
      makeAgent,
      makeUser,
    }) => {
      const agent = await makeAgent();
      const run = await completedRunWithoutCredentials({
        makeAgent: async () => agent,
        makeUser,
        reply: `Set up ${config.frontendBaseUrl}/agents/${agent.id}?setup=credentials&keys=GITHUB_TOKEN_EXTRA first.`,
        unavailableCredentials: [
          { key: "GITHUB_TOKEN", label: "GitHub token" },
        ],
      });

      await watchTaskCompletion(run.notification);

      expect(notifyBindingThread.mock.calls[0][0].text).toContain(
        `[Set up credentials](${config.frontendBaseUrl}/agents/${agent.id}?setup=credentials&keys=GITHUB_TOKEN), then send your message again.`,
      );
    });

    test("adds nothing to a reply that does not bring up a credential", async ({
      makeAgent,
      makeUser,
    }) => {
      const reply = "Done — the fix is merged.";
      const run = await completedRunWithoutCredentials({
        makeAgent,
        makeUser,
        reply,
        unavailableCredentials: [
          { key: "KIMI_API_KEY", label: "Kimi live verification" },
          { key: "CODE_REVIEW_GITHUB_TOKEN", label: "Code review token" },
        ],
      });

      await watchTaskCompletion(run.notification);

      expect(notifyBindingThread.mock.calls[0][0].text).toBe(reply);
    });

    test("adds the link when the reply names a missing credential only by its key", async ({
      makeAgent,
      makeUser,
    }) => {
      const run = await completedRunWithoutCredentials({
        makeAgent,
        makeUser,
        reply: "Could not push: GITHUB_TOKEN is empty.",
        unavailableCredentials: [
          { key: "GITHUB_TOKEN", label: "GitHub account" },
        ],
      });

      await watchTaskCompletion(run.notification);

      expect(notifyBindingThread.mock.calls[0][0].text).toContain(
        `[Set up credentials](${config.frontendBaseUrl}/agents/${run.agentId}?setup=credentials&keys=GITHUB_TOKEN), then send your message again.`,
      );
    });

    test("adds nothing to a run whose launch failed", async ({
      makeAgent,
      makeUser,
    }) => {
      const run = await completedRunWithoutCredentials({
        makeAgent,
        makeUser,
        reply: "",
        unavailableCredentials: [
          { key: "GITHUB_TOKEN", label: "GitHub token" },
        ],
        failWith: "The runtime image could not be pulled.",
      });

      await watchTaskCompletion(run.notification);

      expect(notifyBindingThread.mock.calls[0][0].text).toBe(
        "Task failed. The runtime image could not be pulled.",
      );
    });

    test("keeps a silent reply silent", async ({ makeAgent, makeUser }) => {
      const silence = `Not for me. ${CHATOPS_NO_REPLY_SENTINEL}`;
      const run = await completedRunWithoutCredentials({
        makeAgent,
        makeUser,
        reply: silence,
        unavailableCredentials: [
          { key: "GITHUB_TOKEN", label: "GitHub token" },
        ],
      });

      await watchTaskCompletion(run.notification);

      expect(notifyBindingThread.mock.calls[0][0].text).toBe(silence);
    });

    test("adds nothing when the run had every credential", async ({
      makeAgent,
      makeUser,
    }) => {
      const run = await completedRunWithoutCredentials({
        makeAgent,
        makeUser,
        reply: "Done.",
        unavailableCredentials: null,
      });

      await watchTaskCompletion(run.notification);

      expect(notifyBindingThread.mock.calls[0][0].text).toBe("Done.");
    });
  });

  test("delivers silent completion to the provider so it can clear its status", async ({
    makeAgent,
    makeUser,
  }) => {
    const user = await makeUser();
    const agent = await makeAgent();
    const context = await A2AContextModel.create({
      actorKind: "user",
      actorId: user.id,
    });
    const task = await A2ATaskModel.createForRun({
      contextId: context.id,
      agentId: agent.id,
    });
    const target = {
      type: "chatops" as const,
      bindingId: crypto.randomUUID(),
      threadId: "group-thread",
    };
    await AgentRunModel.create({
      organizationId: agent.organizationId,
      taskId: task.id,
      agentId: agent.id,
      actorKind: "user",
      actorId: user.id,
      actorUserId: user.id,
      workloadName: `runner-${task.id}`,
      backend: "kubernetes",
      runtimeScope: "archestra-dev",
      completionTarget: target,
    });
    const silence = `This is addressed to someone else. ${CHATOPS_NO_REPLY_SENTINEL}`;
    await A2ATaskModel.completeRun({
      taskId: task.id,
      agentMessage: {
        id: crypto.randomUUID(),
        contextId: context.id,
        role: "ROLE_AGENT",
        parts: [{ text: silence }],
        content: {
          id: crypto.randomUUID(),
          role: "assistant",
          parts: [{ type: "text", text: silence }],
        },
      },
      artifact: {
        id: crypto.randomUUID(),
        name: "agent-response",
        parts: [{ text: silence }],
      },
      eventPayloads: [],
    });

    await watchTaskCompletion({
      taskId: task.id,
      target,
      agentName: agent.name,
    });

    expect(notifyBindingThread).toHaveBeenCalledExactlyOnceWith({
      taskId: task.id,
      bindingId: target.bindingId,
      threadId: target.threadId,
      agentName: agent.name,
      text: silence,
    });
    expect(
      (await AgentRunModel.findByTaskId(task.id))?.completionNotifiedAt,
    ).toEqual(expect.any(Date));
  });

  test("delivers each durable completion once through its configured interface", async ({
    makeAgent,
    makeOrganization,
    makeUser,
  }) => {
    for (const target of [
      {
        type: "chatops",
        bindingId: crypto.randomUUID(),
        threadId: "thread-1",
      },
      {
        type: "email",
        providerId: "microsoft-graph",
        originalMessageId: "message-1",
        fromAddress: "sender@example.com",
        toAddress: "agent@example.com",
        subject: "Background task",
      },
    ] satisfies AgentRunCompletionTarget[]) {
      const organization = await makeOrganization();
      const user = await makeUser();
      const agent = await makeAgent({
        organizationId: organization.id,
        name: "Background agent",
      });
      const context = await A2AContextModel.create({
        actorKind: "user",
        actorId: user.id,
      });
      const task = await A2ATaskModel.createForRun({
        contextId: context.id,
        agentId: agent.id,
      });
      await AgentRunModel.create({
        organizationId: organization.id,
        taskId: task.id,
        agentId: agent.id,
        actorKind: "user",
        actorId: user.id,
        actorUserId: user.id,
        workloadName: `runner-${task.id}`,
        backend: "kubernetes",
        runtimeScope: "archestra-dev",
        completionTarget: target,
      });

      await A2ATaskModel.completeRun({
        taskId: task.id,
        agentMessage: {
          id: crypto.randomUUID(),
          contextId: context.id,
          role: "ROLE_AGENT",
          parts: [{ text: "The work is complete." }],
          content: {
            id: crypto.randomUUID(),
            role: "assistant",
            parts: [{ type: "text", text: "The work is complete." }],
          },
        },
        artifact: {
          id: crypto.randomUUID(),
          name: "agent-response",
          parts: [{ text: "The work is complete." }],
        },
        eventPayloads: [],
      });

      await watchTaskCompletion({
        taskId: task.id,
        target,
        agentName: agent.name,
      });
      await watchTaskCompletion({
        taskId: task.id,
        target,
        agentName: agent.name,
      });

      if (target.type === "chatops") {
        expect(notifyBindingThread).toHaveBeenCalledTimes(1);
        expect(notifyBindingThread).toHaveBeenCalledWith({
          taskId: task.id,
          bindingId: target.bindingId,
          threadId: target.threadId,
          agentName: agent.name,
          text: "The work is complete.",
        });
      } else {
        expect(sendEmailReply).toHaveBeenCalledTimes(1);
        expect(sendEmailReply).toHaveBeenCalledWith({
          originalEmail: expect.objectContaining({
            messageId: target.originalMessageId,
            fromAddress: target.fromAddress,
            toAddress: target.toAddress,
            subject: target.subject,
          }),
          agentName: agent.name,
          body: "The work is complete.",
        });
      }
      expect(
        (await AgentRunModel.findByTaskId(task.id))?.completionNotifiedAt,
      ).toEqual(expect.any(Date));
    }
  });
});

describe("notifyRunCredentialReconnect", () => {
  test("posts a reconnect link to the chat thread the run reports to", async ({
    makeAgent,
    makeOrganization,
  }) => {
    notifyBindingThread.mockClear();
    const organization = await makeOrganization();
    const agent = await makeAgent({ organizationId: organization.id });
    const bindingId = crypto.randomUUID();

    await notifyRunCredentialReconnect({
      session: {
        taskId: crypto.randomUUID(),
        agentId: agent.id,
        organizationId: organization.id,
        completionTarget: {
          type: "chatops",
          bindingId,
          threadId: "slack-thread",
        },
      },
      credentials: [{ key: "GITHUB_TOKEN", credentialId: "github" }],
    });

    expect(notifyBindingThread).toHaveBeenCalledTimes(1);
    const notice = notifyBindingThread.mock.calls[0][0];
    expect(notice).toMatchObject({
      bindingId,
      threadId: "slack-thread",
      agentName: agent.name,
    });
    expect(notice.text).toContain("stopped working during this run");
    expect(notice.text).toContain(
      `/agents/${agent.id}?setup=credentials&keys=GITHUB_TOKEN`,
    );
  });

  test("posts nothing for a run that reports by email", async ({
    makeAgent,
    makeOrganization,
  }) => {
    notifyBindingThread.mockClear();
    const organization = await makeOrganization();
    const agent = await makeAgent({ organizationId: organization.id });

    await notifyRunCredentialReconnect({
      session: {
        taskId: crypto.randomUUID(),
        agentId: agent.id,
        organizationId: organization.id,
        completionTarget: {
          type: "email",
          providerId: "microsoft-graph",
          originalMessageId: "message-1",
          fromAddress: "agent@example.com",
          toAddress: "person@example.com",
          subject: null,
        },
      },
      credentials: [{ key: "GITHUB_TOKEN", credentialId: "github" }],
    });

    expect(notifyBindingThread).not.toHaveBeenCalled();
  });
});

/** A broken GitHub connection, and an optional key the person never set up. */
const unavailableCredentials: AgentRunUnavailableCredential[] = [
  { key: "GITHUB_TOKEN", label: "GitHub account", reconnect: true },
  { key: "KIMI_API_KEY", label: "Kimi devstack live verification" },
];

describe("withRunUpdateCredentialNotice", () => {
  test("links a credential the first time an update brings it up", async () => {
    const run = {
      taskId: crypto.randomUUID(),
      agentId: crypto.randomUUID(),
      unavailableCredentials,
    };
    const update =
      "Tests pass. This runner has no GitHub credentials, so PR creation will require connecting GitHub.";

    const first = await withRunUpdateCredentialNotice({ text: update, run });
    const second = await withRunUpdateCredentialNotice({ text: update, run });

    expect(first).toBe(
      [
        update,
        "Your `GitHub account` connection no longer works, so this run started without it. Connect it again.",
        `[Reconnect](${config.frontendBaseUrl}/agents/${run.agentId}?setup=credentials&keys=GITHUB_TOKEN), then send your message again.`,
      ].join("\n\n"),
    );
    // The thread already has the link.
    expect(second).toBe(update);
  });

  test("leaves an update that does not bring up a credential as it is", async () => {
    const text = "Running the frontend tests now.";
    expect(
      await withRunUpdateCredentialNotice({
        text,
        run: {
          taskId: crypto.randomUUID(),
          agentId: crypto.randomUUID(),
          unavailableCredentials,
        },
      }),
    ).toBe(text);
  });
});

describe("notifyRunStartedWithoutConnection", () => {
  test("tells the thread at launch that a connection the person set up no longer works", async ({
    makeAgent,
    makeOrganization,
  }) => {
    notifyBindingThread.mockClear();
    const organization = await makeOrganization();
    const agent = await makeAgent({ organizationId: organization.id });
    const run = {
      taskId: crypto.randomUUID(),
      agentId: agent.id,
      organizationId: organization.id,
      completionTarget: {
        type: "chatops" as const,
        bindingId: crypto.randomUUID(),
        threadId: "slack-thread",
      },
      unavailableCredentials,
    };

    await notifyRunStartedWithoutConnection(run);

    expect(notifyBindingThread).toHaveBeenCalledTimes(1);
    expect(notifyBindingThread.mock.calls[0][0].text).toBe(
      [
        "Your `GitHub account` connection no longer works, so this run started without it. Connect it again.",
        `[Reconnect](${config.frontendBaseUrl}/agents/${agent.id}?setup=credentials&keys=GITHUB_TOKEN), then send your message again.`,
      ].join("\n\n"),
    );
    // A later update about it does not repeat the link.
    const update = "No GitHub credentials here, so no PR.";
    expect(await withRunUpdateCredentialNotice({ text: update, run })).toBe(
      update,
    );
  });

  test("says nothing at launch about credentials the person never set up", async ({
    makeAgent,
    makeOrganization,
  }) => {
    notifyBindingThread.mockClear();
    const organization = await makeOrganization();
    const agent = await makeAgent({ organizationId: organization.id });

    await notifyRunStartedWithoutConnection({
      taskId: crypto.randomUUID(),
      agentId: agent.id,
      organizationId: organization.id,
      completionTarget: {
        type: "chatops",
        bindingId: crypto.randomUUID(),
        threadId: "slack-thread",
      },
      unavailableCredentials: [
        { key: "KIMI_API_KEY", label: "Kimi devstack live verification" },
      ],
    });

    expect(notifyBindingThread).not.toHaveBeenCalled();
  });
});

// === Internal helpers ===

async function completedRunWithoutCredentials(params: {
  makeAgent: () => Promise<{
    id: string;
    name: string;
    organizationId: string;
  }>;
  makeUser: () => Promise<{ id: string }>;
  reply: string;
  unavailableCredentials: AgentRunUnavailableCredential[] | null;
  target?: AgentRunCompletionTarget;
  /** Fail the task with this reason instead of completing it. */
  failWith?: string;
}) {
  notifyBindingThread.mockClear();
  sendEmailReply.mockClear();
  const user = await params.makeUser();
  const agent = await params.makeAgent();
  const context = await A2AContextModel.create({
    actorKind: "user",
    actorId: user.id,
  });
  const task = await A2ATaskModel.createForRun({
    contextId: context.id,
    agentId: agent.id,
  });
  const target: AgentRunCompletionTarget = params.target ?? {
    type: "chatops",
    bindingId: crypto.randomUUID(),
    threadId: "slack-thread",
  };
  await AgentRunModel.create({
    organizationId: agent.organizationId,
    taskId: task.id,
    agentId: agent.id,
    actorKind: "user",
    actorId: user.id,
    actorUserId: user.id,
    workloadName: `runner-${task.id}`,
    backend: "kubernetes",
    runtimeScope: "archestra-dev",
    completionTarget: target,
    unavailableCredentials: params.unavailableCredentials,
  });
  if (params.failWith) {
    await A2ATaskModel.transitionStateWithEvent({
      id: task.id,
      to: "TASK_STATE_FAILED",
      allowedFrom: ["TASK_STATE_SUBMITTED"],
      statusReason: params.failWith,
      eventPayload: {
        statusUpdate: {
          taskId: task.id,
          contextId: context.id,
          status: { state: "TASK_STATE_FAILED" },
        },
      },
    });
    return {
      agentId: agent.id,
      notification: { taskId: task.id, target, agentName: agent.name },
    };
  }
  await A2ATaskModel.completeRun({
    taskId: task.id,
    agentMessage: {
      id: crypto.randomUUID(),
      contextId: context.id,
      role: "ROLE_AGENT",
      parts: [{ text: params.reply }],
      content: {
        id: crypto.randomUUID(),
        role: "assistant",
        parts: [{ type: "text", text: params.reply }],
      },
    },
    artifact: {
      id: crypto.randomUUID(),
      name: "agent-response",
      parts: [{ text: params.reply }],
    },
    eventPayloads: [],
  });
  return {
    agentId: agent.id,
    notification: { taskId: task.id, target, agentName: agent.name },
  };
}
